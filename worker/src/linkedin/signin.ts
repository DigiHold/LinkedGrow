import type { Page } from "patchright";
import { db } from "../db.ts";
import { log } from "../logger.ts";
import { decryptSecret } from "../crypto.ts";
import { clickHuman, clickHumanLocator, dwell, sleep, typeHuman } from "../browser/human.ts";
import { capturePage } from "./diagnose.ts";

/**
 * Signing an account in for the first time, including the code LinkedIn asks for.
 *
 * **Why this is not solved with a TOTP secret.** The obvious design stores the
 * authenticator setup key and generates codes forever with nobody involved. It
 * is also unusable: LinkedIn shows that key once, when two-factor is switched
 * on, and never again, so anybody who already has 2FA would have to turn it off
 * and back on to find it. Nicolas's words on 2026-07-30, and he is right:
 * nobody will know what it is and everybody will get stuck.
 *
 * So the default is the thing people already know how to do. The browser gets
 * as far as the verification page, stops, and the dashboard asks for the six
 * digits. The customer reads them off their phone exactly as they would signing
 * in themselves, the worker types them, and the session completes.
 *
 * **It only happens once.** The profile keeps LinkedIn's "remember this device"
 * state on disk, so the next hundred sessions open with no code and no human.
 * The stored TOTP secret stays available for anyone who wants a re-login months
 * later to be unattended too, but it is an advanced option rather than the
 * price of entry.
 */

/** How long a browser will sit on the verification page waiting for a human. */
const WAIT_FOR_CODE_MS = 5 * 60 * 1000;
/**
 * Longer for the tap than for the code, because they are different asks.
 *
 * A code is read off a screen already in somebody's hand. The tap needs them to
 * find the LinkedIn app, and the notification may arrive while they are looking
 * at the dashboard rather than at their phone. Ten minutes is still short
 * enough that a browser is never left holding a slot all afternoon.
 */
const WAIT_FOR_APPROVAL_MS = 10 * 60 * 1000;
/**
 * How long the tap is given on its own before a code is asked for instead.
 *
 * Two minutes is long enough for somebody who has their phone in their hand and
 * short enough that somebody who is never going to get the notification is not
 * left staring at a spinner. The customer whose account this exists for waited
 * ten minutes six times between 2026-08-24 and 2026-09-03 and no notification
 * ever reached his phone, so the tap was never coming and nothing else was ever
 * tried.
 */
const APPROVAL_GRACE_MS = 2 * 60 * 1000;
/** Between two attempts at leaving the tap behind, so one click is given time to land. */
const SWITCH_EVERY_MS = 45_000;
/** How many controls this is allowed to press. Enough for a chooser page, not enough for a loop. */
const MAX_SWITCH_CLICKS = 3;
/** How long a code field is waited for after pressing the way out. */
const CODE_APPEARS_MS = 25_000;
/** How long LinkedIn may take to answer a code or a tap. */
const ANSWER_MS = 12_000;

/** A TOTP code lasts 30 seconds, so the poll has to be tight. */
const POLL_MS = 2_000;

/** The button under the code, by name: on the dialog it is no submit. */
export const CODE_SUBMIT =
  /^(submit|verify|confirm|continue|next|done|envoyer|vérifier|confirmer|continuer|suivant|enviar|verificar|confirmar|continuar|siguiente|senden|bestätigen|weiter|verifica|conferma|continua|avanti|seguinte|avançar|verifiëren|bevestigen|doorgaan|volgende|verzenden|verifiera|bekräfta|fortsätt|nästa|skicka|zweryfikuj|potwierdź|kontynuuj|dalej|wyślij|doğrula|onayla|devam et|ileri|gönder|подтвердить|продолжить|далее|отправить|验证|确认|继续|提交|下一步|確認|送信|次へ|続行|확인|계속|제출|다음)$/i;

/**
 * Selectors, ordered from the most specific to the one that still works.
 *
 * LinkedIn's login form no longer carries #username or name="session_key". Verified against the
 * live page on 2026-07-30: every input has a React-generated id like «R3jvukejj35655j6» and no name
 * attribute at all. Matching on the input type is what is left, and it is stable because the form
 * has exactly one email field and one password field.
 *
 * The old selectors are kept first because an account that meets an older layout should still work,
 * and because a selector that matches nothing costs nothing.
 */
const SEL = {
  email: "#username, input[name='session_key'], input[type='email']:visible",
  password: "#password, input[name='session_password'], input[type='password']:visible",
  submit: "button[type='submit'], button[data-litms-control-urn='login-submit']",
  /**
   * The sign-in button, which is none of the above.
   *
   * Read off the live page on 2026-07-30: it is <button type="button">, there is no <form> element
   * anywhere, and every class is a content hash. The only stable handle is the visible text, and
   * that text is translated: the box in Nuremberg was served German. In production each account
   * leaves through its own country's address, so the language follows the customer rather than us
   * and an English-only matcher would fail for most of them.
   */
  submitByName:
    /^(sign in|log in|einloggen|anmelden|se connecter|connexion|iniciar sesión|entrar|accedi|inloggen|logga in|zaloguj|giriş yap|войти|登录|ログイン|로그인)$/i,
  // LinkedIn uses several verification screens and the field is named
  // differently on each, so match the shape rather than one id.
  // The last three are the dialog over /login, whose fields carry no name.
  codeInput:
    "input[name='pin'], input#input__phone_verification_pin, input[name='verification-code'], input[autocomplete='one-time-code'], dialog input[inputmode='numeric']:visible, dialog input[type='text']:visible, dialog input[type='tel']:visible",
  codeSubmit: "button[type='submit'], #two-step-submit-button",
  codeSubmitByName: CODE_SUBMIT,
} as const;

export type ChallengeKind =
  | "authenticator app"
  | "text message"
  | "email"
  | "app notification"
  | "verification";

/**
 * The checkpoint LinkedIn actually shows a real account signing in somewhere new.
 *
 * Not a code. It pushes a notification to the phones already carrying the
 * LinkedIn app and waits for a tap on Yes, and the page carries no input at
 * all. Nothing here knew that screen existed, so the sign-in typed the
 * password, landed on the checkpoint, found no code field, and reported "did
 * not reach a signed-in page" while LinkedIn sat there waiting for somebody to
 * confirm. It is the first thing a genuine account meets, and it met it on
 * 2026-07-31 with the first real account.
 *
 * Matched on the address rather than the wording, because the page is served in
 * the language of the country the account signs in from: this one arrived in
 * French, and an English matcher would have missed it for most customers.
 */
const CHECKPOINT_URL = /\/checkpoint\/(challenge|challengesV2)/;

/**
 * The wording LinkedIn uses when it has restricted an account outright, in the
 * languages the product is sold in. Read off the real notice on 2026-08-08:
 * "Your account has been temporarily restricted ... it has accessed an
 * unusually high volume of LinkedIn profile data".
 */
const RESTRICTED_NOTICE =
  /(account has been (temporarily )?restricted|temporarily restricted your account|votre compte a (été|ete) (temporairement )?restreint|unusually high volume)/i;

/** Words for "we sent a notification to your app", in the languages we sell into. */
const APP_APPROVAL =
  /(linkedin app|appli linkedin|app linkedin|linkedin-app|aplicación de linkedin|app di linkedin|tap yes|touchez oui|toque en sí|tippen sie auf ja|tocca sì|benachrichtigung|notification|notificación|notifica)/i;

/**
 * The same screen, opened over /login without a change of address.
 *
 * Read off two real accounts on 2026-12-30: "Check your LinkedIn app", on
 * /login/, with neither the form nor a checkpoint address. The sign-in closed
 * the page seconds after the notification left, three times in a row. Every
 * page of that design ends on "0 notifications", so the word alone proves
 * nothing there and only the app itself, or the tap, counts.
 */
const TAP_WANTED =
  /(linkedin[- ]app|app(li|lication|licazione)? (di |de |do )?linkedin|aplicación de linkedin|tap yes|touchez oui|toque en sí|tippen sie auf|tocca sì)/i;

export function isTapDialog(url: string, hasPasswordField: boolean, shown: string): boolean {
  return /\/login\b/.test(url) && !hasPasswordField && TAP_WANTED.test(shown);
}

/** "Wrong email or password", which no second try can fix. German read off the page on 2026-12-30. */
const WRONG_CREDENTIALS =
  /(wrong (email|password)|(email|password) (is |was )?(wrong|incorrect)|not the right password|falsches passwort|mot de passe (est )?incorrect|contraseña (es )?incorrect|password (non corretta|errata)|senha incorreta|onjuist wachtwoord)/i;

export function saysWrongCredentials(shown: string): boolean {
  return WRONG_CREDENTIALS.test(shown);
}

/**
 * The controls that lead to a code, and the one control that must never be pressed.
 *
 * LinkedIn's device check is answered with a tap in the mobile app, and when
 * that notification does not arrive there is nothing on the page to type. Its
 * own help says what to do next: "If you are still unable to see the prompt,
 * select Verify using SMS". So the page carries a way out and the worker has to
 * find it, in whatever language the account is served, which follows the
 * country the account signs in from rather than ours.
 *
 * `NEVER_CLICK` is the important half. The same page carries "No, it's not me",
 * which tells LinkedIn the account is compromised and costs the customer their
 * password. A control matching it is skipped whatever else it says, and word
 * boundaries matter: "another" contains "no".
 */
const ANOTHER_WAY =
  /(sms|correo|e-?mail|another way|different way|another (verification )?method|otra (forma|manera)|otro m(é|e)todo|autre (m(é|e)thode|mani(è|e)re)|verify using|verificar (mediante|con)|v(é|e)rifier (autrement|par)|andere methode|per (e-?mail|sms)|send (a |the )?code|enviar (un |el )?c(ó|o)digo|envoyer (un |le )?code)/i;

const NEVER_CLICK =
  /\b(no|not me|n'est pas moi|no soy yo|n(ã|a)o sou eu|nein|cancel|annuler|cancelar|abbrechen|sign out|d(é|e)connexion|report|denunciar|signaler|resend|reenviar|renvoyer)\b/i;

/**
 * True when this control offers another way of verifying, and is safe to press.
 *
 * Pure so the whole decision can be tested without a browser, which is the only
 * way to be sure the denial control is never the one that matches. The length
 * cap is the second guard: a <div role="button"> wrapping the page has the
 * whole page as its accessible name, every word in it, and pressing that
 * presses whatever sits underneath.
 */
export function isAnotherWayControl(name: string): boolean {
  const clean = name.trim().replace(/\s+/g, " ");
  if (!clean || clean.length > 60) return false;
  if (NEVER_CLICK.test(clean)) return false;
  return ANOTHER_WAY.test(clean);
}

/**
 * The button that moves a chooser page along, once the tap has been left behind.
 *
 * LinkedIn sometimes answers "verify another way" with a list of methods and a
 * button under it rather than with the code field itself. Nothing here is
 * pressed on the checkpoint page: it only applies after another control has
 * already been pressed, so the worst it can do is move a page that is already
 * on its way to a code.
 */
const PROCEED =
  /^(send( a| the)? code|continue|next|submit|enviar( el)? c(ó|o)digo|continuar|siguiente|envoyer( le)? code|continuer|suivant|weiter|code senden)$/i;

export function isProceedControl(name: string): boolean {
  const clean = name.trim().replace(/\s+/g, " ");
  if (!clean || clean.length > 40) return false;
  if (NEVER_CLICK.test(clean)) return false;
  return PROCEED.test(clean);
}

/** The box that stops this happening on every future sign-in. */
const REMEMBER_DEVICE =
  /^(remember|recognize|recognise|reconna(î|i)tre|erkennen|recordar|ricorda|onthouden).*/i;

/**
 * Which login page this is, from the fields it is showing.
 *
 * Pulled out of signIn so the decision can be tested without a browser. The
 * bug it exists to hold: "no email field" was read as "broken page", which is
 * true of a redesign and false of the page LinkedIn shows a browser it
 * remembers, where the email is printed as text and only the password is
 * asked for. Every re-sign-in on a persistent profile meets that page.
 */
export type LoginShape = "full" | "password-only" | "unknown";

export function loginPageShape(fields: {
  hasEmailField: boolean;
  hasPasswordField: boolean;
}): LoginShape {
  if (fields.hasEmailField) return "full";
  if (fields.hasPasswordField) return "password-only";
  return "unknown";
}

export class SignInFailed extends Error {
  /** Same reason as RunStalled in worker.ts: strip-only TypeScript cannot rewrite a parameter property. */
  readonly permanent: boolean;

  constructor(message: string, permanent = false) {
    super(message);
    this.permanent = permanent;
    this.name = "SignInFailed";
  }
}

/**
 * Clicks whatever submits this login form, in whatever language it is being shown.
 *
 * Three attempts, cheapest first: the classic selector for an older layout, the button named after
 * signing in, then Enter in the password field. Enter is last because with no <form> on the page it
 * is the least certain of the three, not the most.
 */
async function submitLogin(page: Page): Promise<void> {
  const classic = page.locator(SEL.submit).first();
  if (await classic.isVisible().catch(() => false)) {
    await clickHuman(page, SEL.submit);
    return;
  }
  const named = page.getByRole("button", { name: SEL.submitByName }).first();
  if (await named.isVisible().catch(() => false)) {
    await clickHumanLocator(page, named);
    return;
  }
  await page.locator(SEL.password).first().press("Enter").catch(() => {});
}

/**
 * True when this session is actually signed in.
 *
 * Positive evidence only: the feed URL, or a piece of chrome that only exists behind the login.
 * Anything inferred from an element being absent is how a selector change turns into a silent
 * false positive.
 */
/**
 * LinkedIn's "we know this browser" page, which signs itself in.
 *
 * Shown instead of the login form when the profile still carries a remembered
 * session: the account's name, a masked email, a countdown and a Cancel link.
 * Read off a real account on 2026-08-06:
 *
 *   Connexion en cours
 *   Si vous restez sur cette page, vous serez connecté(e).
 *   9
 *   Jane DOE / j*****@example.com / Annuler la connexion
 *
 * Doing nothing is the correct action, so this waits rather than typing. The
 * wait is capped: a countdown that never finishes is a page that has stalled,
 * and falling through to the capture beats hanging on the account.
 */
const AUTO_SIGN_IN = /connexion en cours|vous serez connect|signing you in|you.?ll be signed in|you will be signed in/i;
const AUTO_SIGN_IN_WAIT_MS = 45_000;

async function waitOutAutoSignIn(page: Page, accountId: string): Promise<boolean> {
  const text = await page.evaluate(() => document.body.innerText ?? "").catch(() => "");
  if (!AUTO_SIGN_IN.test(text)) return false;

  log("LinkedIn is signing this browser in by itself, waiting it out", { accountId });
  const until = Date.now() + AUTO_SIGN_IN_WAIT_MS;
  while (Date.now() < until) {
    await sleep(2000);
    if (await looksSignedIn(page)) {
      log("the countdown finished and the session is up", { accountId });
      return true;
    }
  }
  log("the countdown never finished", { accountId });
  return false;
}

async function looksSignedIn(page: Page): Promise<boolean> {
  if (/\/feed|\/mynetwork|\/messaging/.test(page.url())) return true;
  for (const sel of ["a[href*='/in/']", ".global-nav", "[data-test-global-nav]", "#global-nav"]) {
    if (await page.locator(sel).first().isVisible().catch(() => false)) return true;
  }
  return false;
}

/** Reads the page to name what is being asked for, so the customer is told. */
async function describeChallenge(page: Page): Promise<ChallengeKind> {
  const text = (await page.locator("main, body").first().innerText().catch(() => "")).toLowerCase();
  if (text.includes("authenticator") || text.includes("authentication app")) {
    return "authenticator app";
  }
  if (text.includes("text message") || text.includes("sms") || text.includes("phone")) {
    return "text message";
  }
  if (text.includes("email")) return "email";
  return "verification";
}

async function askForCode(
  accountId: string,
  workspaceId: string,
  kind: ChallengeKind
): Promise<void> {
  await db().execute({
    sql: `UPDATE linkedin_accounts
             SET challenge_state = 'awaiting_code', challenge_kind = ?,
                 challenge_code_encrypted = NULL, challenge_asked_at = ?, last_challenge_at = ?,
                 status = 'challenged',
                 status_reason = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
    args: [
      kind,
      Math.floor(Date.now() / 1000),
      // last_challenge_at, which unlike challenge_asked_at survives the
      // recovery. It is the only record that LinkedIn ever asked.
      Math.floor(Date.now() / 1000),
      `LinkedIn is asking for the code from your ${kind}. Enter it on the accounts page and the sign-in finishes on its own.`,
      Math.floor(Date.now() / 1000),
      accountId,
      workspaceId,
    ],
  });
  log("waiting for a verification code", { accountId, kind });
}

/**
 * Everything this checkpoint is offering, named the way a screen reader names it.
 *
 * The page that stops an account is the one nobody can see, and until this
 * existed the only record of it was the sentence the worker guessed at. Reading
 * the controls costs nothing, works in every language, and is what tells us
 * whether LinkedIn is offering a way out at all.
 *
 * Anything shaped like an address is masked before it is logged. LinkedIn masks
 * them itself on that page, and the journal is not the place to find out it
 * missed one.
 */
async function offeredControls(page: Page): Promise<string[]> {
  const names = await page
    .evaluate(() => {
      const out: string[] = [];
      const nodes = document.querySelectorAll(
        "button, a, [role='button'], [role='link'], input[type='submit'], input[type='button']"
      );
      for (const node of Array.from(nodes)) {
        const el = node as HTMLElement;
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        const label = (
          el.innerText ||
          el.getAttribute("aria-label") ||
          (el as HTMLInputElement).value ||
          ""
        ).trim();
        if (label) out.push(label.slice(0, 120));
      }
      return out;
    })
    .catch(() => [] as string[]);
  return names;
}

/**
 * The same names, safe for the journal.
 *
 * The label of the way out often carries the masked address or phone number
 * LinkedIn would send the code to, and the journal is not where that belongs.
 * The raw name is what the click needs, so the masking happens here and not in
 * the reader above: masking before the click is what stops the locator from
 * ever matching.
 */
function maskAddresses(names: string[]): string[] {
  return names.map((name) => name.replace(/\S*@\S*/g, "<address>"));
}

/**
 * Says where the code goes, on the page that lists the addresses of the account.
 *
 * Read off a real account on 2026-12-30: 4 emails and a phone number, none of
 * them picked, and a "Send code" that stays grey until one is. The first is the
 * one LinkedIn puts forward.
 */
async function pickAMethod(page: Page): Promise<void> {
  const first = page.getByRole("radio").first();
  if (!(await first.count().catch(() => 0))) return;
  if (await page.locator("input[type='radio']:checked").count().catch(() => 0)) return;
  await clickHumanLocator(page, first).catch(() => {});
  if (!(await first.isChecked().catch(() => false))) {
    await first.check({ force: true }).catch(() => {});
  }
  await dwell(500, 1100);
}

/** Sends the code typed, on the old page and on the dialog, whose button is no submit. */
async function submitCode(page: Page): Promise<void> {
  if (await page.locator(SEL.codeSubmit).first().isVisible().catch(() => false)) {
    await clickHuman(page, SEL.codeSubmit);
    return;
  }
  const named = page.getByRole("button", { name: SEL.codeSubmitByName }).first();
  if (await named.isVisible().catch(() => false)) {
    await clickHumanLocator(page, named);
    return;
  }
  await page.locator(SEL.codeInput).first().press("Enter").catch(() => {});
}

/**
 * Leaves the tap behind and asks LinkedIn for something the customer can type.
 *
 * Pressed only after the grace period, so the accounts where the notification
 * does arrive, which is most of them, are untouched. Each control is pressed at
 * most once: the SMS button sends a text every time it is clicked and three of
 * those is a customer wondering which code is the real one.
 *
 * Returns true when a code field appears, which is the caller's signal to run
 * the ordinary code flow and put the box in front of the customer.
 */
async function switchToACode(
  page: Page,
  accountId: string,
  pressed: Set<string>
): Promise<boolean> {
  const controls = await offeredControls(page);
  log("what the checkpoint is offering", { accountId, controls: maskAddresses(controls) });

  // A chooser page is only ever reached by having pressed something first, so
  // its button is only ever pressable then.
  const left = pressed.size > 0;
  const wanted = controls.find(
    (name) => !pressed.has(name) && (isAnotherWayControl(name) || (left && isProceedControl(name)))
  );
  if (!wanted) return false;
  pressed.add(wanted);
  await pickAMethod(page);

  const byButton = page.getByRole("button", { name: wanted, exact: true }).first();
  const byLink = page.getByRole("link", { name: wanted, exact: true }).first();
  const target = (await byButton.isVisible().catch(() => false)) ? byButton : byLink;
  if (!(await target.isVisible().catch(() => false))) return false;

  log("the notification never came, asking LinkedIn for a code instead", {
    accountId,
    control: maskAddresses([wanted])[0],
  });
  await clickHumanLocator(page, target);
  await page.waitForLoadState("domcontentloaded").catch(() => {});

  const until = Date.now() + CODE_APPEARS_MS;
  while (Date.now() < until) {
    if (await page.locator(SEL.codeInput).first().isVisible().catch(() => false)) {
      await capturePage(page, accountId, "the code page reached from the app checkpoint");
      return true;
    }
    await sleep(POLL_MS);
  }
  // Not a code page. Most likely a list of methods to choose from, which the
  // next pass can press in turn, and the capture is what tells us which.
  await capturePage(page, accountId, "pressed the way out of the app checkpoint");
  return false;
}

/**
 * Waits for the tap on the phone, and asks for a code when it does not come.
 *
 * Nothing is typed and nothing is submitted while the tap is still possible.
 * LinkedIn moves the page itself the moment the notification is answered, so
 * the job for the first two minutes is only to notice, and to tick "remember
 * this device" first so the account is never asked again.
 *
 * After that the wait becomes an action. A notification that has not arrived in
 * two minutes is usually not going to: the phone is signed into another
 * account, notifications are off, or LinkedIn simply did not deliver it. One
 * customer met that from 2026-08-24 to 2026-09-03, six sign-ins, every one of
 * them ten minutes of silence and then a dead end, with disconnecting and
 * reconnecting the account landing straight back on the same page. So the page
 * is read, the control that leads to a code is pressed, and the customer gets
 * something they can actually answer.
 *
 * Returns true when the checkpoint clears or a code field appears.
 */
async function waitForApproval(
  page: Page,
  accountId: string,
  workspaceId: string
): Promise<boolean> {
  // Tick it before asking, because after the tap the page is gone. Best effort:
  // the box is not always there, and its absence is not a failure.
  const remember = page.getByRole("checkbox", { name: REMEMBER_DEVICE }).first();
  if (await remember.isVisible().catch(() => false)) {
    await remember.check().catch(() => {});
  }

  // The page itself, kept. This branch used to be the only one that failed
  // without recording anything, so the exact wording of the checkpoint that
  // blocks an account was the one thing nobody could look up.
  await capturePage(page, accountId, "the checkpoint asking for a tap in the app");

  await db().execute({
    sql: `UPDATE linkedin_accounts
             SET challenge_state = 'awaiting_approval', challenge_kind = 'app notification',
                 challenge_code_encrypted = NULL, challenge_asked_at = ?, last_challenge_at = ?,
                 status = 'challenged', status_reason = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
    args: [
      // challenge_asked_at, then last_challenge_at: the missing second
      // timestamp made this a 5-args-for-6-placeholders crash, which killed
      // every sign-in that hit the phone-tap checkpoint (found live on
      // launch morning, 2026-08-19, on Nicolas's own account).
      Math.floor(Date.now() / 1000),
      Math.floor(Date.now() / 1000),
      "LinkedIn sent a notification to the LinkedIn app on your phone. Open the app and tap Yes, and this finishes on its own. If nothing shows up there within two minutes, a code will be asked for instead and this page will tell you where to find it.",
      Math.floor(Date.now() / 1000),
      accountId,
      workspaceId,
    ],
  });
  log("waiting for the tap on the phone", { accountId });

  const started = Date.now();
  const until = started + WAIT_FOR_APPROVAL_MS;
  const pressed = new Set<string>();
  let nextSwitchAt = started + APPROVAL_GRACE_MS;

  while (Date.now() < until) {
    await sleep(POLL_MS);
    if (!(await atCheckpoint(page))) return true;
    // Some accounts get offered a code after a while instead. Let the caller
    // deal with it rather than waiting out the full window for nothing.
    if (await page.locator(SEL.codeInput).first().isVisible().catch(() => false)) {
      return true;
    }

    if (Date.now() >= nextSwitchAt && pressed.size < MAX_SWITCH_CLICKS) {
      nextSwitchAt = Date.now() + SWITCH_EVERY_MS;
      if (await switchToACode(page, accountId, pressed)) return true;
    }
  }

  await capturePage(page, accountId, "nobody could answer the app checkpoint");
  return false;
}

const bodyText = async (page: Page): Promise<string> =>
  (await page.locator("body").first().innerText().catch(() => "")) || "";

const asksForPassword = (page: Page): Promise<boolean> =>
  page.locator(SEL.password).first().isVisible().catch(() => false);

/**
 * True while LinkedIn still holds the sign-in, on either shape of the screen.
 *
 * The dialog over /login keeps its address through the list of methods and
 * while it closes, so there it lasts until the account is in or the form is back.
 */
async function atCheckpoint(page: Page): Promise<boolean> {
  if (CHECKPOINT_URL.test(page.url())) return true;
  if (!/\/login\b/.test(page.url())) return false;
  return !(await asksForPassword(page)) && !(await looksSignedIn(page));
}

/** Gives the dialog time to close: it answers in place, without loading a page. */
async function letItAnswer(page: Page): Promise<void> {
  const until = Date.now() + ANSWER_MS;
  while (Date.now() < until && (await atCheckpoint(page))) await sleep(POLL_MS);
}

/** Polls for the code the customer typed into the dashboard. */
async function waitForCode(accountId: string): Promise<string | null> {
  const until = Date.now() + WAIT_FOR_CODE_MS;
  while (Date.now() < until) {
    const { rows } = await db().execute({
      sql: `SELECT challenge_code_encrypted FROM linkedin_accounts WHERE id = ?`,
      args: [accountId],
    });
    const stored = rows[0]?.challenge_code_encrypted;
    if (stored) {
      const code = decryptSecret(String(stored));
      // Cleared immediately: a code is single use, and leaving it in the row
      // would let a retry replay something LinkedIn has already rejected.
      await db().execute({
        sql: `UPDATE linkedin_accounts SET challenge_code_encrypted = NULL,
                 challenge_state = 'submitted' WHERE id = ?`,
        args: [accountId],
      });
      return code;
    }
    await sleep(POLL_MS);
  }
  return null;
}

/**
 * Generates a code from a stored setup key, for the accounts that gave us one.
 *
 * Tried first when it exists, because it costs nobody anything. Written out
 * rather than pulled from a package: it is thirty lines of RFC 6238 and the
 * dependency would be a second thing to trust with a secret.
 */
async function totpNow(secret: string): Promise<string> {
  const { createHmac } = await import("node:crypto");
  const clean = secret.replace(/[\s-]/g, "").toUpperCase();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of clean) {
    const index = alphabet.indexOf(ch);
    if (index < 0) continue;
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2))
  );
  const counter = Math.floor(Date.now() / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", bytes).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const value =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(value % 1_000_000).padStart(6, "0");
}

export interface SignInInput {
  page: Page;
  accountId: string;
  workspaceId: string;
  email: string;
  password: string;
  /** Present only for the accounts that chose the advanced path. */
  totpSecret: string | null;
}

/**
 * Signs the account in, dealing with a verification challenge if one appears.
 *
 * Everything typed goes through the human layer, so the credentials are entered
 * at this account's own pace with its own mistakes rather than pasted in one
 * instant, which is what a form fill looks like from the other side.
 */
export async function signIn(input: SignInInput): Promise<void> {
  const { page, accountId, workspaceId } = input;

  await page.goto("https://www.linkedin.com/login", { waitUntil: "domcontentloaded" });
  await dwell(1200, 2600);

  // Being signed in has to be established, never inferred from a missing field.
  //
  // This used to read "no email box, therefore already signed in", which is the same conclusion a
  // changed selector produces. LinkedIn dropped #username at some point before 2026-07-30, so the
  // old code would have declared every account signed in, skipped the credentials entirely, and
  // let the rest of the run fail somewhere further along with a stranger error.
  if (await looksSignedIn(page)) {
    log("already signed in, nothing to do", { accountId });
    return;
  }

  const emailField = page.locator(SEL.email).first();
  const hasEmailField = await emailField.isVisible().catch(() => false);

  /**
   * Which fields this page is actually asking for.
   *
   * Two shapes reach the typing below. The full form wants an email and a
   * password. The "Welcome back" page wants only a password, and it is the one
   * a returning profile meets, so it is not an edge case here: it is the normal
   * case for every re-sign-in this product ever does.
   */
  let fields: ReadonlyArray<readonly [string, string]>;

  if (!hasEmailField) {
    // LinkedIn already knows this browser and is signing it in by itself.
    //
    // The page carries the account's name, a masked email and a countdown:
    // "Connexion en cours, si vous restez sur cette page vous serez
    // connecté(e)". There is no email field because none is being asked for.
    // The old code read the missing field as a broken page and gave up three
    // times in a row, nine seconds short of a session, and left the account
    // red for two days telling the customer to check their password.
    if (await waitOutAutoSignIn(page, accountId)) return markSignedIn(accountId);

    /**
     * "Welcome back": the page for a browser LinkedIn remembers.
     *
     * It carries the account's name and a masked email as text, one password
     * field, and a "Sign in using another account" link. There is no email
     * input because none is being asked for, so the check above reads it as a
     * broken page.
     *
     * This is the page a persistent Chrome profile lands on every time its
     * session expires, which is to say it is the page EVERY re-sign-in in this
     * product meets. It was never handled, so no session was ever renewed: the
     * sign-in threw "the login form did not appear" three times and the account
     * went red asking the customer to reconnect it by hand. Disconnecting and
     * reconnecting worked only because that clears the profile and brings back
     * the full form. Found on Mohamed Elmelegey's account, 2026-09-02, from the
     * capture the failure had been writing to /opt/linkedgrow/debug all along.
     *
     * The password alone is the right answer: LinkedIn is not asking who this
     * is, only for proof. Everything after the submit, the checkpoint and the
     * code and the approval, is shared with the full form below.
     */
    const hasPasswordField = await page
      .locator(SEL.password)
      .first()
      .isVisible()
      .catch(() => false);
    if (loginPageShape({ hasEmailField, hasPasswordField }) === "password-only") {
      log("LinkedIn remembers this profile and is asking only for the password", { accountId });
      await typeHuman(page, SEL.password, input.password);
      await dwell(600, 1600);
      fields = [[SEL.password, input.password]] as const;
    } else {
      // Anything else it might be showing, on disk. A restriction notice, a
      // checkpoint and a redesigned form all reach this line and each needs a
      // different answer.
      const says = await capturePage(page, accountId, "signin-no-form").catch(() => null);

      /**
       * Three different pages used to arrive here and get the same answer.
       *
       * A redesigned form deserves another try in ten minutes. A security
       * checkpoint and a restriction notice deserve the opposite: LinkedIn is
       * already unhappy with this account, and knocking on the door every two
       * minutes with the same credentials is the single worst thing the worker
       * can do to it. On 2026-08-08 that is exactly what happened to a restricted
       * account, for as long as the attempts lasted.
       *
       * Both are permanent as far as the worker is concerned. Only a person can
       * clear them, and the account says so until they do.
       */
      const url = page.url();
      const text = says ?? "";
      if (CHECKPOINT_URL.test(url) || RESTRICTED_NOTICE.test(text)) {
        const restricted = RESTRICTED_NOTICE.test(text);
        await db().execute({
          sql: `UPDATE linkedin_accounts
                   SET status = 'challenged', challenge_state = 'failed',
                       status_reason = ?, last_challenge_at = ?, updated_at = ?
                 WHERE id = ?`,
          args: [
            restricted
              ? "LinkedIn has restricted this account. Nothing will run on it until you sign in on linkedin.com yourself and the restriction is lifted."
              : "LinkedIn is asking this account to verify itself. Nothing will be retried until you finish that on linkedin.com.",
            Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000),
            accountId,
          ],
        });
        log(restricted ? "account restricted by LinkedIn, everything stopped" : "checkpoint, everything stopped", {
          accountId,
          url,
        });
        throw new SignInFailed(
          restricted
            ? "LinkedIn has restricted this account. Nothing was retried."
            : "LinkedIn is asking this account to verify itself. Nothing was retried.",
          true
        );
      }

      throw new SignInFailed(
        `The login form did not appear and the session is not signed in.${
          says ? ` The page says: "${says}".` : ""
        } The capture is in /opt/linkedgrow/debug.`
      );
    }
  } else {
    await typeHuman(page, SEL.email, input.email);
    await dwell(400, 1100);
    await typeHuman(page, SEL.password, input.password);
    await dwell(600, 1600);
    fields = [
      [SEL.email, input.email],
      [SEL.password, input.password],
    ] as const;
  }

  // Read both fields back before submitting. The login page can finish
  // hydrating after the typing starts and reset what was already typed:
  // that exact race submitted an empty email with a filled password on
  // launch morning (2026-08-19) and burned a sign-in attempt on a real
  // account. Same defence as the composer's typeBody.
  for (const [selector, wanted] of fields) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const field = page.locator(selector).first();
      const current = await field.inputValue().catch(() => "");
      if (current === wanted) break;
      if (attempt === 2) {
        throw new SignInFailed(
          "The login form kept dropping what was typed into it. Trying again from the top."
        );
      }
      await field.click().catch(() => {});
      await field.fill("").catch(() => {});
      await typeHuman(page, selector, wanted);
      await dwell(300, 800);
    }
  }
  await submitLogin(page);

  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await dwell(2500, 4500);

  // The device-approval checkpoint comes first, because it is the one a real
  // account actually meets and it carries no input at all. Left undetected, the
  // sign-in walks straight past it into "did not reach a signed-in page" while
  // LinkedIn waits for a tap nobody has been told about.
  const shown = await bodyText(page);
  if (CHECKPOINT_URL.test(page.url()) || isTapDialog(page.url(), await asksForPassword(page), shown)) {
    const hasCodeField = await page
      .locator(SEL.codeInput)
      .first()
      .isVisible()
      .catch(() => false);

    if (!hasCodeField && APP_APPROVAL.test(shown)) {
      const approved = await waitForApproval(page, accountId, workspaceId);
      if (!approved) {
        await db().execute({
          sql: `UPDATE linkedin_accounts
                   SET challenge_state = 'failed', status_reason = ?, updated_at = ?
                 WHERE id = ?`,
          args: [
            "Nothing confirmed this sign-in. LinkedIn asked for a tap in its mobile app, the notification never arrived, and the page offered no other way to verify. Open the LinkedIn app on the phone that is signed in to this account and look for the prompt inside the app itself, then press Try again. If the app shows nothing at all, turn on two step verification in your LinkedIn settings, under Sign in and security, and LinkedIn will ask for a code here instead.",
            Math.floor(Date.now() / 1000),
            accountId,
          ],
        });
        throw new SignInFailed("The sign-in was not confirmed on the phone in time");
      }
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await dwell(1500, 3000);
    } else if (!hasCodeField) {
      // A checkpoint we cannot drive: a puzzle, a captcha, something new. Say so
      // rather than blaming the password, and keep the page for whoever fixes it.
      const says = await capturePage(page, accountId, "checkpoint with nothing to fill in");
      throw new SignInFailed(
        says
          ? `LinkedIn is showing a security check that has to be done by hand. It says: ${says}`
          : "LinkedIn is showing a security check that has to be done by hand."
      );
    }
  }

  const codeField = page.locator(SEL.codeInput).first();
  const needsCode = await codeField.isVisible().catch(() => false);

  if (needsCode) {
    let code: string | null = null;

    if (input.totpSecret) {
      code = await totpNow(input.totpSecret);
      log("answering the challenge from the stored setup key", { accountId });
    } else {
      const kind = await describeChallenge(page);
      await askForCode(accountId, workspaceId, kind);
      code = await waitForCode(accountId);
      if (!code) {
        await db().execute({
          sql: `UPDATE linkedin_accounts
                   SET challenge_state = 'failed',
                       status_reason = ?, updated_at = ?
                 WHERE id = ?`,
          args: [
            "Nobody entered the verification code in time, so the sign-in stopped. Start it again from the accounts page whenever you are ready.",
            Math.floor(Date.now() / 1000),
            accountId,
          ],
        });
        throw new SignInFailed("No verification code was entered in time");
      }
    }

    await typeHuman(page, SEL.codeInput, code);
    await dwell(500, 1200);
    await submitCode(page);
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await dwell(2500, 4500);
    // Only a field that stays is a refusal.
    await letItAnswer(page);

    if (await page.locator(SEL.codeInput).first().isVisible().catch(() => false)) {
      await db().execute({
        sql: `UPDATE linkedin_accounts SET challenge_state = 'awaiting_code',
                 status_reason = ?, updated_at = ? WHERE id = ?`,
        args: [
          // The app's ChallengePrompt matches on the "LinkedIn did not accept"
          // prefix to tell a refusal from the instructional first ask. Change
          // this sentence and change the prompt with it.
          "LinkedIn did not accept that code. Enter a fresh one and it will try again.",
          Math.floor(Date.now() / 1000),
          accountId,
        ],
      });
      await capturePage(page, accountId, "verification code refused");
      throw new SignInFailed("LinkedIn rejected the verification code");
    }
  }

  await letItAnswer(page);
  if (!(await looksSignedIn(page))) {
    // The page itself is the diagnosis, and there is no second chance to read
    // it: the next attempt is another login on a real account. A captcha, a
    // refused password, a "verify it's you" screen and a renamed class all
    // reach this line, and only the capture tells them apart.
    const says = await capturePage(page, accountId, "did not reach a signed-in page");
    if (saysWrongCredentials(await bodyText(page))) {
      await db().execute({
        sql: `UPDATE linkedin_accounts
                 SET status = 'challenged', challenge_state = 'failed', status_reason = ?, updated_at = ?
               WHERE id = ?`,
        args: [
          "LinkedIn says the email or the password is wrong. Disconnect this account and connect it again with the ones you use on linkedin.com.",
          Math.floor(Date.now() / 1000),
          accountId,
        ],
      });
      throw new SignInFailed("LinkedIn refused the email or the password", true);
    }
    throw new SignInFailed(
      says
        ? `Sign-in did not reach a signed-in page. LinkedIn said: ${says}`
        : "Sign-in did not reach a signed-in page"
    );
  }

  await markSignedIn(accountId);
}

/**
 * The account is up: green, no reason, no challenge held over from last time.
 *
 * Its own function because two paths reach it now, the one that types the
 * credentials and the one that waits out LinkedIn's own countdown, and a
 * second copy of this update is a second place for the two to disagree.
 */
async function markSignedIn(accountId: string): Promise<void> {
  await db().execute({
    sql: `UPDATE linkedin_accounts
             SET status = 'active', status_reason = NULL, challenge_state = 'none',
                 challenge_kind = NULL, challenge_asked_at = NULL,
                 challenge_notified_at = NULL, updated_at = ?
           WHERE id = ?`,
    args: [Math.floor(Date.now() / 1000), accountId],
  });
  log("signed in", { accountId });
}
