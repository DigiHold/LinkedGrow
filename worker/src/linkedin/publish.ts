import type { Page, Locator } from "patchright";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetch as undiciFetch, ProxyAgent } from "undici";
import { log } from "../logger.ts";
import { localKeyFromUrl, readObject } from "../storage/local.ts";
import { capturePage } from "./diagnose.ts";
import {
  clickHumanLocator,
  dwell,
  randInt,
  scrollHuman,
  sleep,
  typeHumanHere,
} from "../browser/human.ts";
import { byIcon as byIconShared, byView, ICON, svgOf, VIEW } from "./locate.ts";
import { readSocialCounts } from "./summary-dom.ts";

/**
 * Posting to LinkedIn by using LinkedIn, because there is no API any more.
 *
 * Plan section 7c: the Share API goes, and everything the content half of the
 * product does has to keep working through the same browser session the agent
 * uses. From the customer's side nothing changes; from here, a post is a
 * composer, a file input and a button.
 *
 * Four rules shape this file:
 *
 *  - **A scheduled post is scheduled on LinkedIn, not by us.** The composer has
 *    its own Schedule control, and a person planning tomorrow's post uses it in
 *    the evening. So do we. Nothing of ours is awake at 09:00, and LinkedIn
 *    sees exactly what it sees when a human plans ahead. Publishing at the
 *    minute, every time, from a session that opens at that minute, is the
 *    pattern that would give the whole thing away.
 *  - **Publishing is a human action too.** The feed is read before the composer
 *    opens, the body is pasted in after a pause the way a post written
 *    elsewhere goes in, media goes in through the same button a person clicks,
 *    and comments are still typed.
 *  - **Never claim a post went up without reading it back.** A user who is told
 *    they posted and did not is the worst thing this system can produce.
 *  - **Uploads get patience, not a fixed sleep.** The image, the PDF and above
 *    all the video are the fragile step, and they are waited on by state.
 */

/** How long to let an attachment settle before the post button is trusted. */
const UPLOAD_TIMEOUT_MS = { image: 90_000, document: 120_000, video: 600_000 };

export interface PublishInput {
  text: string;
  /**
   * Retries only: look for this exact post on the profile BEFORE composing.
   *
   * The absolute belt against double posting. If a previous attempt clicked
   * Post and died before confirming, the retry finds the post already on the
   * feed and stops right there instead of publishing it a second time.
   */
  checkExisting?: boolean;
  /** A local path, already downloaded. Null for a text-only post. */
  filePath: string | null;
  mimeType: string | null;
  /** The sender's own profile, where the post is read back from. */
  profileUrl: string | null;
  /**
   * When set, LinkedIn is asked to publish it at this moment rather than now.
   *
   * The date and time are typed in the account's own timezone, because that is
   * the clock the browser is running on and the one the composer reads.
   */
  scheduleFor?: { at: Date; timeZone: string };
  /**
   * Hold the finished post and press Post at this moment, never before.
   *
   * The direct path opens its session ahead of the slot (DIRECT_HEAD_START in
   * the store), so the slow part, a browser and a human-paced composer, is
   * already done when the minute arrives. Composing used to start AT the
   * slot, which put every directly published post 5 to 10 minutes late.
   */
  notBefore?: Date;
  /**
   * Walk the whole composer and then throw it away.
   *
   * Everything happens for real: the composer opens, the body goes in the way
   * it does for a real post, the file is attached and the upload is waited out,
   * the text is read back. Only the last click is not made, and the dialog is
   * discarded instead.
   *
   * It exists because there is no other way to find out whether posting still
   * works. LinkedIn renames its controls without notice, and on 2026-07-31 that
   * had already broken the Message link, the like button and three profile
   * fields. Discovering the same thing about the composer by publishing a test
   * post on a customer's real profile is not an acceptable way to find out.
   */
  rehearse?: boolean;
}

export interface PublishResult {
  /** The post's own URL, read back from the account's activity. */
  url: string | null;
  /**
   * Whether the post was found on the account's feed afterwards.
   *
   * False is not a failure and must never be treated as one: the composer
   * closed, so the post very probably went up, and reposting on a doubt is how
   * somebody ends up publishing twice. It is recorded and shown to the user
   * instead, which is the only honest answer when we genuinely do not know.
   */
  verified: boolean;
  /** True when LinkedIn accepted it into its own scheduler rather than posting it. */
  scheduled: boolean;
  /** Rehearsals only: the composer took the whole post and was ready to send it. */
  rehearsed?: boolean;
}

export class PublishError extends Error {
  /** True when retrying could not change the answer (a refused file, for one). */
  readonly permanent: boolean;
  constructor(message: string, options: { permanent?: boolean } = {}) {
    super(message);
    this.name = "PublishError";
    this.permanent = options.permanent === true;
  }
}

/**
 * Raised when the composer is fine but LinkedIn's scheduler could not be
 * driven. It is deliberately separate: the caller must NOT fall back to posting
 * immediately, because the post is not due for hours. It waits for its slot.
 */
export class ScheduleUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleUnavailableError";
  }
}

// Everything below `dialog` is written RELATIVE to it, because these are all
// used as dialog.locator(...). An earlier version put div[role="dialog"] inside
// postButton, which then only matched a dialog nested in a dialog and never
// found the button at all.
const SEL = {
  /**
   * The control that opens the composer, which is no longer a button.
   *
   * Read off the live feed on 2026-07-31: it is a plain <div> whose only text
   * is "Start a post", with no role, no aria-label and no stable class. Every
   * selector here required a <button>, so publishing failed at the first step
   * with "LinkedIn did not offer the post composer".
   *
   * The text is translated, and the interface language follows the account
   * rather than the address it goes out through, so the wording has to cover
   * the languages we sell into. `:text-is` is exact and matches the innermost
   * element, which keeps it off the container wrapping half the page.
   */
  /* The machine name first. The 7 spellings that follow were an attempt to
     cover the languages one at a time, which only ever works for the ones
     somebody thought of; `share-sharebox-focus` is what LinkedIn calls this
     control in every language, and the draft element id is the same
     everywhere too. The wordings stay behind them for the older composer,
     where neither exists, and nothing depends on them being complete. */
  startPost:
    byView(VIEW.composerTrigger) + ", " +
    '[role="button"]:has(#draft-text-replaceable-component), #draft-text-replaceable-component, ' +
    'button.share-box-feed-entry__trigger, button:has-text("Start a post"), ' +
    '[role="button"]:has-text("Commencer un post"), ' +
    '[role="button"]:has-text("Créer un post"), [role="button"]:has-text("Beitrag beginnen"), ' +
    '[role="button"]:has-text("Empezar una publicación"), [role="button"]:has-text("Crea un post"), ' +
    '[role="button"]:has-text("Começar publicação"), [role="button"]:has-text("Bericht schrijven")',
  /**
   * The composer, and why a native `<dialog>` had to go in front.
   *
   * This listed only `div[role="dialog"]` shapes, so on the current composer it
   * matched nothing that held the editor and every lookup fell back to `body`.
   * Scoping to the whole page is what broke the carousel on 2026-08-08: the
   * upload wait treats a visible progress bar ANYWHERE in its scope as an
   * upload still running, and a probe on the live account found one sitting
   * outside the composer, visible, permanently. The loop could never end, and
   * it reported "the attachment did not finish uploading" on a document whose
   * two pages were rendered on screen behind it.
   *
   * It also explains why an image published fine ten minutes earlier and a
   * document did not: the stray bar belongs to the feed, so whether a post goes
   * out depended on what the feed happened to be rendering.
   */
  dialog:
    'dialog[open], div[role="dialog"].share-creation-state, div.share-box, div[role="dialog"]',
  editor: '.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]',
  // ":text-is" is exact: "Post" the button, never "Post to anyone" the audience row.
  postButton: 'button.share-actions__primary-action, button:text-is("Post")',
  /**
   * The clock in the composer footer. A button historically; on the TipTap
   * composer read off the 2026-08-18 capture it is an anchor with
   * aria-label="Scheduled" whose only content is svg#clock-medium, so the
   * anchor and the icon are both anchors for the lookup now.
   */
  scheduleButton:
    'button[aria-label*="Schedule post" i], button[aria-label*="Schedule" i], ' +
    "button.share-actions__scheduled-post-btn, " +
    'a[aria-label*="Schedule" i], a:has(svg#clock-medium), button:has(svg#clock-medium)',
  scheduleDate:
    'input[data-testid="date-picker-input"], input[id*="date" i], input[name*="date" i], input[placeholder*="/" ]',
  scheduleTime:
    'input[data-testid="time-picker-input"], input[id*="time" i], input[name*="time" i]',
  scheduleConfirm: 'button:text-is("Confirm"), button:text-is("Next"), button:text-is("Done"), button:text-is("Schedule")',
  scheduledPrimary: 'button:text-is("Schedule"), button.share-actions__primary-action',
  fileInput: 'input[type="file"]',
  /**
   * The control that reveals the file input.
   *
   * There is no `input[type=file]` on the composer until this is pressed, which
   * is why attaching failed with "LinkedIn would not accept the attachment"
   * while the composer was open and working. Read off the live page on
   * 2026-07-31: the button's entire label is now "Photo", and everything else
   * (document, video) sits behind "Expand content types".
   */
  addMedia:
    byView(VIEW.composerImage, VIEW.composerVideo) + ", " +
    byIcon("image-medium", "video-medium", "images-medium"),
  /** Document and video hide behind this on the new composer. */
  moreMediaTypes: byIcon("add-medium", "plus-medium"),
  /** The document screen's own picker, which is what creates the file input. */
  chooseFile:
    '[aria-label*="Choose file" i], button:has-text("Choose file"), ' +
    '[role="button"]:has-text("Choose file"), button:has-text("Choisir un fichier")',
  // A document post (which is what a carousel is) will not continue without a
  // title. LinkedIn labels it rather than giving it a stable class.
  documentTitle:
    'input[aria-label*="title" i], input[placeholder*="title" i], ' +
    'input[aria-label*="titre" i], input[placeholder*="titre" i], ' +
    'input[id*="document-title" i]',
  nextButton: 'button:text-is("Next"), button:text-is("Done")',
  uploadProgress: '[role="progressbar"], .share-box-footer__upload-progress',
} as const;

/**
 * Fetches the attachment onto disk so the composer's file input can take it.
 *
 * The first version did this inside the page, on the reasoning that a session's
 * traffic should leave one way. It cannot work: the page's origin is
 * linkedin.com and the bucket is not, so every fetch would have died on CORS,
 * and it would have died silently as "the attachment did not upload".
 *
 * So it is fetched from Node, and routed through the account's own address
 * anyway when there is one. The file is ours rather than LinkedIn's, so nothing
 * is disclosed either way; keeping it on the same address simply means one
 * account's traffic still has one shape.
 */
/** The image format the bytes actually carry, by signature; null when not an image. */
export function sniffImage(
  bytes: Buffer
): "jpeg" | "png" | "gif" | "webp" | "avif" | "heic" | "bmp" | "tiff" | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes[0] === 0x89 && bytes.toString("ascii", 1, 4) === "PNG") return "png";
  if (bytes.toString("ascii", 0, 3) === "GIF") return "gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (bytes.toString("ascii", 4, 8) === "ftyp") {
    const brand = bytes.toString("ascii", 8, 12).toLowerCase();
    if (brand.startsWith("avi")) return "avif";
    if (brand.startsWith("hei") || brand.startsWith("mif") || brand.startsWith("msf")) return "heic";
    return null;
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "bmp";
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[3] === 0x2a)) return "tiff";
  return null;
}

const UNREADABLE_ATTACHMENT =
  "The attachment could not be read back from storage, so nothing was posted.";

/**
 * The attachment's bytes. A file on this instance's own disk is read off the
 * shared volume, because the app's public name is not always reachable from
 * inside the worker's container. Everything else is fetched, through the
 * account's own address when it has one. A relative URL is only ever one of
 * the local driver's, so when it is not readable as a file there is nothing
 * to fetch: it never goes to the network.
 */
async function attachmentBytes(
  url: string,
  proxy: { server: string; username: string; password: string } | null
): Promise<Buffer> {
  const localKey = await localKeyFromUrl(url);
  if (localKey) {
    let bytes: Buffer | null;
    try {
      bytes = await readObject(localKey);
    } catch {
      bytes = null;
    }
    if (!bytes) throw new PublishError(UNREADABLE_ATTACHMENT);
    return bytes;
  }
  if (url.startsWith("/")) throw new PublishError(UNREADABLE_ATTACHMENT);

  const dispatcher = proxy
    ? new ProxyAgent({
        uri: proxy.server,
        token: `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`,
      })
    : undefined;
  try {
    const response = await undiciFetch(url, dispatcher ? { dispatcher } : {});
    if (!response.ok) throw new PublishError(UNREADABLE_ATTACHMENT);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    await dispatcher?.close().catch(() => {});
  }
}

export async function downloadAttachment(
  url: string,
  fileName: string,
  proxy: { server: string; username: string; password: string } | null,
  mimeType: string | null = null
): Promise<{ path: string; mimeType: string | null; cleanup: () => void }> {
  const bytes = await attachmentBytes(url, proxy);

  const dir = mkdtempSync(join(tmpdir(), "lg-publish-"));
  const safeName = fileName.replace(/[^\w.-]/g, "_") || "attachment";
  let realMime: string | null = null;

  /**
   * What the bytes are, not what the name says. Greg's "portland.jpeg" was
   * an AVIF file: his browser labelled it from the extension, storage served
   * it as image/jpeg, and LinkedIn, which reads the bytes, answered "This
   * image format is not supported" and kept the composer open. The bytes are
   * checked here against what LinkedIn takes (JPEG, PNG, GIF, and WebP,
   * which it accepts in the composer), and anything else is refused with
   * that list, permanently: retrying the same file cannot change the answer.
   */
  const declaredImage = /^image\//i.test(mimeType ?? "") || /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?)$/i.test(safeName);
  if (declaredImage) {
    const kind = sniffImage(bytes);
    if (kind === "jpeg" || kind === "png" || kind === "gif" || kind === "webp") {
      realMime = `image/${kind}`;
    } else {
      rmSync(dir, { recursive: true, force: true });
      throw new PublishError(
        `LinkedIn rejects this image format${kind ? ` (${kind.toUpperCase()})` : ""}. Accepted formats: JPEG, PNG, GIF, WebP. Please replace the image and publish again.`,
        { permanent: true }
      );
    }
  }

  const path = join(dir, safeName);
  writeFileSync(path, bytes);
  return { path, mimeType: realMime, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The first visible element in a set, because LinkedIn ships hidden duplicates. */
/**
 * Button labels, matched by accessible name rather than by CSS text.
 *
 * Playwright's `:text-is()` only looks at an element's own text nodes, and
 * LinkedIn wraps every button label in a nested span. So `button:text-is("Post")`
 * found nothing while `document.querySelectorAll("button")` filtered by
 * innerText found the button, visible and enabled: the composer worked, the
 * text was typed and verified, and publishing then reported no Post button.
 * Diagnosed on the live page, 2026-07-31.
 *
 * `getByRole` reads the accessible name, which is computed from the
 * descendants, so it sees what a person sees. The names are regexes because
 * the interface language follows the account.
 */
const BUTTON_NAME = {
  post: /^(post|publier|posten|publicar|pubblica|publiceren|publicera|opublikuj|发布|投稿する|опубликовать|опублікувати|publikovat|zveřejnit|publiser|slå op|julkaise|공유|게시)$/i,
  next: /^(next|done|confirm|confirmer|suivant|terminé|termine|weiter|fertig|siguiente|hecho|avanti|fatto|volgende|klaar|далее|готово|далі|avançar|concluído|neste|ferdig|næste|udfør|seuraava|valmis|další|hotovo|다음|완료)$/i,
  schedule: /^(schedule|programmer|planen|programar|pianifica|plannen|schemalägg)/i,
  discard: /^(discard|supprimer|verwerfen|descartar|elimina|weggooien|kasta)/i,
  /**
   * The button that sends a comment, which is not the one that sends a post.
   *
   * The first comment looked for BUTTON_NAME.post inside `main` and reported
   * "the submit button never became available" every time, because on a post
   * page the only thing called Post is the feed's own composer trigger, when it
   * is there at all. LinkedIn calls this one Comment, or Reply under a reply.
   */
  comment: /^(comment|commenter|reply|répondre|repondre|kommentieren|comentar|commenta|reageren|kommentera)$/i,
} as const;

/** The same lookup for a page or a container, by what the button is called. */
/**
 * Presses a button that lives behind a CLOSED shadow root.
 *
 * The redesigned composer's photo Editor is one (2026-08-21): the screen shows
 * the dialog and its blue Next while the serialized DOM contains no "Editor"
 * at all, and the only DOM button named Next is a feed carousel arrow behind
 * the overlay. Locators cannot pierce a closed root, so this borrows the
 * pattern the live-check delete already proved: the browser's AX tree still
 * names every rendered control and carries its DOM backend id, CDP turns that
 * id into a box on screen, and a mouse click on that box needs no DOM access.
 * The search is scoped to buttons INSIDE an open dialog, so the feed's own
 * "Next" carousel arrow can never be the target, and classic composers, which
 * have no such dialog, never trigger it.
 */
type AxButton = { name: string; disabled: boolean; backendDOMNodeId: number; dialogName: string };
type AxDialogView = { hasDialog: boolean; hasProgress: boolean; buttons: AxButton[] };

/**
 * What the dialogs on screen offer right now, read from the AX tree.
 *
 * One CDP pass collects every button inside every open dialog, with its
 * accessible name and disabled state, plus whether any progressbar is running
 * inside a dialog. This is the only honest witness on the fully closed-shadow
 * composer (2026-08-22): the serialized DOM holds nothing but the feed there,
 * so every locator-based check reads the wrong document.
 */
async function scanDialogsAX(page: Page): Promise<AxDialogView> {
  const view: AxDialogView = { hasDialog: false, hasProgress: false, buttons: [] };
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("DOM.enable").catch(() => {});
      await cdp.send("Accessibility.enable").catch(() => {});
      type AxNode = {
        nodeId: string;
        childIds?: string[];
        role?: { value?: string };
        name?: { value?: string };
        backendDOMNodeId?: number;
        properties?: { name?: string; value?: { value?: unknown } }[];
      };
      const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      for (const d of nodes.filter((n) => (n.role?.value ?? "") === "dialog")) {
        view.hasDialog = true;
        const dialogName = (d.name?.value ?? "").trim();
        const stack = [...(d.childIds ?? [])];
        while (stack.length) {
          const n = byId.get(stack.pop()!);
          if (!n) continue;
          const role = n.role?.value ?? "";
          if (role === "progressbar") view.hasProgress = true;
          if (role === "button" && n.backendDOMNodeId) {
            view.buttons.push({
              name: (n.name?.value ?? "").trim(),
              disabled: (n.properties ?? []).some(
                (p) => p.name === "disabled" && p.value?.value === true
              ),
              backendDOMNodeId: n.backendDOMNodeId,
              dialogName,
            });
          }
          stack.push(...(n.childIds ?? []));
        }
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    // An unreadable tree reads as no dialog, and the DOM paths take over.
  }
  return view;
}

/**
 * Presses a button that lives behind a CLOSED shadow root.
 *
 * The redesigned composer's photo Editor is one (2026-08-21): the screen shows
 * the dialog and its blue Next while the serialized DOM contains no "Editor"
 * at all, and the only DOM button named Next is a feed carousel arrow behind
 * the overlay. Locators cannot pierce a closed root, so this borrows the
 * pattern the live-check delete already proved: the browser's AX tree still
 * names every rendered control and carries its DOM backend id, CDP turns that
 * id into a box on screen, and a mouse click on that box needs no DOM access.
 * The search is scoped to buttons INSIDE an open dialog, so the feed's own
 * "Next" carousel arrow can never be the target, and classic composers, which
 * have no such dialog, never trigger it. A disabled button is never pressed.
 */
/**
 * Clicks a CDP-addressed node at its real on-screen position.
 *
 * DOM.getBoxModel answers in absolute page coordinates while the mouse
 * clicks in viewport coordinates. With the page scrolled even slightly, the
 * raw click lands below the button it aimed at, which is how a press could
 * "succeed" while nothing happened (2026-08-24). The scroll offsets are
 * subtracted; if that puts the point outside the viewport the raw point is
 * used, which covers overlays whose quads already read as on-screen.
 */
async function clickBackendNode(
  page: Page,
  cdp: Awaited<ReturnType<ReturnType<Page["context"]>["newCDPSession"]>>,
  backendNodeId: number
): Promise<boolean> {
  const { model } = (await cdp.send("DOM.getBoxModel", { backendNodeId })) as {
    model: { content: number[] };
  };
  const q = model.content;
  if (!q || q.length < 8) return false;
  const cx = (q[0]! + q[2]! + q[4]! + q[6]!) / 4;
  const cy = (q[1]! + q[3]! + q[5]! + q[7]!) / 4;
  const { result } = (await cdp.send("Runtime.evaluate", {
    expression: "JSON.stringify([scrollX, scrollY, innerWidth, innerHeight])",
    returnByValue: true,
  })) as { result: { value: string } };
  const [sx, sy, vw, vh] = JSON.parse(result.value) as [number, number, number, number];
  let x = cx - sx;
  let y = cy - sy;
  if (x < 0 || y < 0 || x > vw || y > vh) {
    x = cx;
    y = cy;
  }
  /**
   * Focus + Enter, not a blind click. A coordinate click hits whatever is
   * topmost at that point: on 2026-08-24 a docked Messaging window sat over
   * the composer's corner and swallowed every press while the button
   * underneath stayed untouched. DOM.focus reaches through closed shadow
   * roots, and Enter on a focused button activates it no matter what
   * overlaps it, exactly like a keyboard user. The mouse still travels to
   * the button first so the motion stays human.
   */
  await page.mouse.move(x, y, { steps: 8 }).catch(() => {});
  try {
    await cdp.send("DOM.focus", { backendNodeId });
    await page.keyboard.press("Enter");
    return true;
  } catch {
    await page.mouse.click(x, y);
    return true;
  }
}

/**
 * The one anchor LinkedIn cannot rename: our own text.
 *
 * Labels are product decisions ("Post" can become "Post now" in every
 * language overnight, 2026-08-24, Nicolas's rule) and even machine classes
 * can be refactored away. The dialog that contains the exact content we just
 * typed IS the composer, in any language, under any wording, after any
 * redesign. Its last enabled button, in reading order, is the primary
 * action: LinkedIn has kept the submit at the end of the composer footer
 * through every variant.
 */
async function findContentDialogAX(
  page: Page,
  contentSnippet: string
): Promise<{ present: boolean; lastEnabled: AxButton | null }> {
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const needle = norm(contentSnippet).slice(0, 30);
  if (needle.length < 8) return { present: false, lastEnabled: null };
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Accessibility.enable").catch(() => {});
      const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
        nodes: {
          nodeId: string;
          childIds?: string[];
          backendDOMNodeId?: number;
          role?: { value?: string };
          name?: { value?: string };
          properties?: { name: string; value?: { value?: unknown } }[];
        }[];
      };
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      for (const d of nodes.filter((n) => (n.role?.value ?? "") === "dialog")) {
        let holdsContent = false;
        const buttons: AxButton[] = [];
        const dialogName = (d.name?.value ?? "").trim();
        const stack = [...(d.childIds ?? [])];
        while (stack.length) {
          const n = byId.get(stack.pop()!);
          if (!n) continue;
          if (norm(n.name?.value ?? "").includes(needle)) holdsContent = true;
          if ((n.role?.value ?? "") === "button" && n.backendDOMNodeId) {
            buttons.push({
              name: (n.name?.value ?? "").trim(),
              disabled: (n.properties ?? []).some(
                (pr) => pr.name === "disabled" && pr.value?.value === true
              ),
              backendDOMNodeId: n.backendDOMNodeId,
              dialogName,
            });
          }
          stack.push(...(n.childIds ?? []));
        }
        if (holdsContent) {
          /* The stack walk is depth-first from the end, so re-derive reading
             order from the child lists: the LAST enabled button collected in
             document order is the primary action. */
          const ordered: AxButton[] = [];
          const walk = (id: string) => {
            const n = byId.get(id);
            if (!n) return;
            if ((n.role?.value ?? "") === "button" && n.backendDOMNodeId) {
              const hit = buttons.find((b) => b.backendDOMNodeId === n.backendDOMNodeId);
              if (hit) ordered.push(hit);
            }
            (n.childIds ?? []).forEach(walk);
          };
          (d.childIds ?? []).forEach(walk);
          const enabled = ordered.filter((b) => !b.disabled);
          return { present: true, lastEnabled: enabled[enabled.length - 1] ?? null };
        }
      }
      return { present: false, lastEnabled: null };
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return { present: false, lastEnabled: null };
  }
}

/**
 * Every node of the composer, to the journal. Roles, names, and the
 * disabled / focusable / hidden flags of each button: what a press did not
 * do is only explainable by what the button actually is.
 */
async function logComposerSubtree(page: Page, contentSnippet: string): Promise<void> {
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const needle = norm(contentSnippet).slice(0, 30);
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Accessibility.enable").catch(() => {});
      const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
        nodes: {
          nodeId: string;
          childIds?: string[];
          ignored?: boolean;
          role?: { value?: string };
          name?: { value?: string };
          properties?: { name: string; value?: { value?: unknown } }[];
        }[];
      };
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const lines: string[] = [];
      for (const d of nodes.filter((n) => (n.role?.value ?? "") === "dialog")) {
        const collected: string[] = [];
        let holds = false;
        const walk = (id: string, depth: number) => {
          const n = byId.get(id);
          if (!n) return;
          const role = n.role?.value ?? "?";
          const name = (n.name?.value ?? "").trim();
          if (needle.length >= 8 && norm(name).includes(needle)) holds = true;
          const flags = (n.properties ?? [])
            .filter((pr) => ["disabled", "focusable", "hidden", "focused", "expanded", "pressed"].includes(pr.name))
            .map((pr) => `${pr.name}=${String(pr.value?.value)}`)
            .join(",");
          if (role !== "InlineTextBox" && role !== "none" && role !== "generic") {
            collected.push(`${" ".repeat(Math.min(depth, 6))}${role}:${name.slice(0, 50)}${flags ? `[${flags}]` : ""}${n.ignored ? "[ignored]" : ""}`);
          }
          (n.childIds ?? []).forEach((c) => walk(c, depth + 1));
        };
        walk(d.nodeId, 0);
        if (holds) lines.push(...collected);
      }
      log("composer subtree", { nodes: lines.length, tree: lines.join(" | ").slice(0, 6000) });
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    // A diagnostic that fails must never mask the real error.
  }
}

/**
 * What LinkedIn itself says is wrong, read off the composer. An `alert` role
 * is the same in every language; its text is LinkedIn's, quoted as is. Empty
 * when the composer shows no alert.
 */
async function composerAlertText(page: Page, contentSnippet: string): Promise<string> {
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const needle = norm(contentSnippet).slice(0, 30);
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Accessibility.enable").catch(() => {});
      const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
        nodes: {
          nodeId: string;
          childIds?: string[];
          role?: { value?: string };
          name?: { value?: string };
        }[];
      };
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      for (const d of nodes.filter((n) => (n.role?.value ?? "") === "dialog")) {
        let holds = needle.length < 8;
        const alerts: string[] = [];
        const walk = (id: string, insideAlert: boolean) => {
          const n = byId.get(id);
          if (!n) return;
          const role = n.role?.value ?? "";
          const name = (n.name?.value ?? "").trim();
          if (!holds && norm(name).includes(needle)) holds = true;
          const inAlert = insideAlert || role === "alert";
          if (inAlert && role === "StaticText" && name) alerts.push(name);
          (n.childIds ?? []).forEach((c) => walk(c, inAlert));
        };
        walk(d.nodeId, false);
        if (holds && alerts.length) return alerts.join(" ").replace(/\s+/g, " ").trim().slice(0, 300);
      }
      return "";
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return "";
  }
}

async function pressStructuralPrimary(page: Page, contentSnippet: string): Promise<boolean> {
  const found = await findContentDialogAX(page, contentSnippet);
  if (!found.lastEnabled) return false;
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("DOM.enable").catch(() => {});
      await cdp.send("Runtime.enable").catch(() => {});
      return await clickBackendNode(page, cdp, found.lastEnabled.backendDOMNodeId);
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return false;
  }
}

async function pressAcrossClosedShadow(page: Page, name: RegExp): Promise<boolean> {
  try {
    const view = await scanDialogsAX(page);
    const hit = view.buttons.find((b) => name.test(b.name) && !b.disabled);
    if (!hit) return false;
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("DOM.enable").catch(() => {});
      await cdp.send("Runtime.enable").catch(() => {});
      return await clickBackendNode(page, cdp, hit.backendDOMNodeId);
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return false;
  }
}

/**
 * The language-proof layer: LinkedIn's own machine attributes, reached
 * through the pierced DOM. CDP's DOM.getDocument with pierce walks straight
 * through closed shadow roots, and the share composer's primary action has
 * carried the share-actions__primary-action class across every redesign and
 * every interface language. A Russian, Arabic or Korean account never
 * matches a name list; it always matches this.
 */
async function findComposerPrimaryPierced(
  page: Page
): Promise<{ backendNodeId: number; disabled: boolean } | null> {
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("DOM.enable").catch(() => {});
      const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as {
        root: PiercedNode;
      };
      const hits: { backendNodeId: number; disabled: boolean }[] = [];
      const walk = (n: PiercedNode) => {
        const attrs = n.attributes ?? [];
        let isPrimary = false;
        let disabled = false;
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if (
            attrs[i] === "class" &&
            /share-actions__primary-action|share-box_actions__primary/.test(attrs[i + 1] ?? "")
          ) {
            isPrimary = true;
          }
          if (attrs[i] === "disabled" || attrs[i] === "aria-disabled") {
            disabled = disabled || attrs[i + 1] !== "false";
          }
        }
        if (isPrimary && n.backendNodeId) hits.push({ backendNodeId: n.backendNodeId, disabled });
        (n.children ?? []).forEach(walk);
        (n.shadowRoots ?? []).forEach(walk);
        if (n.contentDocument) walk(n.contentDocument);
      };
      walk(root);
      return hits[hits.length - 1] ?? null;
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return null;
  }
}

async function clickComposerPrimaryPierced(page: Page): Promise<boolean> {
  const hit = await findComposerPrimaryPierced(page);
  if (!hit || hit.disabled) return false;
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("DOM.enable").catch(() => {});
      await cdp.send("Runtime.enable").catch(() => {});
      return await clickBackendNode(page, cdp, hit.backendNodeId);
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return false;
  }
}

interface PiercedNode {
  backendNodeId?: number;
  attributes?: string[];
  children?: PiercedNode[];
  shadowRoots?: PiercedNode[];
  contentDocument?: PiercedNode;
}

/**
 * The AX tree, summarized into the journal. Called at every giving-up point,
 * because on the redesigned composer this is the only witness there is: the
 * DOM shows the feed, the screenshots show the truth, and this names it.
 */
async function logAxView(page: Page, why: string): Promise<void> {
  try {
    const view = await scanDialogsAX(page);
    log(`${why}, AX view`, {
      hasDialog: view.hasDialog,
      hasProgress: view.hasProgress,
      buttons: view.buttons.map((b) => `${b.name}${b.disabled ? "(off)" : ""}`).join(" | ").slice(0, 1800),
    });
    /* The accessible name is translated, so it cannot be what a fix is written
       against. The icon name can, so the dump carries it for every control. */
    const icons = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="dialog"] svg[id], [role="dialog"] svg[data-test-icon]'))
        .map((svg) => svg.getAttribute("data-test-icon") || svg.getAttribute("id") || "")
        .filter(Boolean)
        .slice(0, 40)
    );
    log(`${why}, icons`, { icons });
  } catch {
    // A diagnostic that fails must never mask the real error.
  }
}

function namedButton(scope: Page | Locator, name: RegExp): Locator {
  return scope.getByRole("button", { name });
}

/**
 * Every control on the composer that this file has to press is identified by
 * the name of its icon, because that name is the only thing on the element
 * that does not change.
 *
 * The class is hashed per build (`_34d25300`), so it says nothing. The
 * aria-label is served in the account's own language, so keying on it means
 * the product works for English accounts and silently refuses to attach a
 * file for everyone else; a French composer on 2026-09-05 offered "Medias"
 * and matched none of "Media", "Photo" or "Add media". The icon name is the
 * same in every language.
 *
 * LinkedIn carries that name on the svg, and it has moved which attribute
 * holds it: older composers use `data-test-icon`, the one served on
 * 2026-09-05 uses `id`. Both are matched, so a rename of the attribute does
 * not take the product down again, and neither is ever trusted alone.
 */
function byIcon(...icons: string[]): string {
  const svgs = icons.flatMap((icon) => [
    `svg[data-test-icon="${icon}" i]`,
    `svg[id="${icon}" i]`,
  ]);
  return svgs
    .flatMap((svg) => [
      `button:has(${svg})`,
      `[role="menuitem"]:has(${svg})`,
      `[role="button"]:has(${svg})`,
    ])
    .join(", ");
}

async function firstVisible(loc: Locator): Promise<Locator | null> {
  const n = await loc.count();
  for (let i = 0; i < n; i++) {
    if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  }
  return null;
}

/** Anything a person can press. */
const PRESSABLE = 'button, a[href], [role="button"], [role="menuitem"]';

/**
 * The composer itself, found from the box we typed into and widening outwards.
 *
 * `dialog` above falls back to `page.locator("body")` whenever the composer is
 * not a role="dialog" element, and since 2026-07-31 it never is: it lives in a
 * shadow root as `div.share-creation-state`, which no selector in SEL.dialog
 * matches. That fallback is harmless for the editor and the Post button, which
 * the open composer really does own alone. It is not harmless for the media
 * bar, because the feed underneath has its own.
 *
 * Read off Nicolas's live composer on 2026-09-09, page wide, in DOM order:
 *
 *   <div role="button"> icon=image-medium text="Photo"        the feed's
 *   <button> icon=image-medium aria-label="Add media"         the composer's
 *
 * Playwright pierces the shadow root, so a page wide lookup sees both and
 * `firstVisible` returns the first, which belongs to the feed and sits behind
 * the open composer. Clicking it does nothing at all: no picker, no file
 * input, and the attach dies three tries later reporting that LinkedIn would
 * not accept the file. Mohamed Elmelegey lost 3 posts to it, and Nicolas's own
 * account lost one on 2026-09-09 after two fixes aimed at the wrong thing.
 *
 * The editor is the one handle that cannot drift, because we typed into it.
 * Its ancestors are walked from the nearest outwards and every one that holds
 * something pressable becomes a scope, so the lookup starts inside the
 * composer and widens only within it. The page is never a scope.
 */
export async function composerScopes(editor: Locator, maxDepth = 12): Promise<Locator[]> {
  const scopes: Locator[] = [];
  for (let up = 1; up <= maxDepth; up++) {
    const ancestor = editor.locator(`xpath=ancestor::*[${up}]`);
    if ((await ancestor.count()) === 0) break;
    if ((await ancestor.locator(PRESSABLE).count()) > 0) scopes.push(ancestor);
  }
  return scopes;
}

/**
 * The control inside a wrapper, when the wrapper is what matched.
 *
 * `byView` asks for `[data-view-name="x"]`, plus its button and its anchor,
 * because LinkedIn puts that attribute on the control itself on some composers
 * and on a surrounding div on others. A comma separated CSS selector answers in
 * DOM order, and a wrapper always precedes the button inside it, so
 * `firstVisible` handed back the wrapper every time both existed. Clicking a
 * div does nothing: no picker opens, no file input is mounted, and the attach
 * dies at the far end with "LinkedIn would not accept the attachment" on a
 * composer that was working perfectly. Mohamed Elmelegey lost four posts to
 * that between 2026-08-19 and 2026-09-09, on an account whose other posts with
 * images went out normally the same fortnight.
 *
 * Structural only, never by label: an element that is not itself pressable
 * hands back the first pressable thing it contains. A wrapper with nothing
 * inside it stays itself, so the caller still fails and still says so.
 */
export async function actionable(found: Locator): Promise<Locator> {
  const pressable = await found
    .evaluate((el: Element) => {
      const tag = el.tagName.toLowerCase();
      return tag === "button" || tag === "a" || el.getAttribute("role") === "button";
    })
    .catch(() => true);
  if (pressable) return found;
  const inner = await firstVisible(found.locator('button, [role="button"], a'));
  return inner ?? found;
}

function uploadTimeoutFor(mimeType: string | null): number {
  if (!mimeType) return UPLOAD_TIMEOUT_MS.image;
  if (mimeType.startsWith("video/")) return UPLOAD_TIMEOUT_MS.video;
  if (mimeType === "application/pdf") return UPLOAD_TIMEOUT_MS.document;
  return UPLOAD_TIMEOUT_MS.image;
}

/**
 * Arriving on LinkedIn the way somebody who is about to post arrives.
 *
 * Nobody loads the feed and clicks Start a post in the same second. They land,
 * the feed renders, they scroll past a couple of things, and then they write.
 * It costs twenty seconds and it is the difference between a session that reads
 * like a person opening the app and one that reads like a script with an errand.
 */
async function settleOnFeed(page: Page): Promise<void> {
  await page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("main", { timeout: 25_000 }).catch(() => {});
  await dwell(2500, 5000);
  await scrollHuman(page, randInt(1, 3));
  await dwell(1500, 4000);
  // Back to the top, because the composer lives there and that is where a
  // person scrolls back to.
  await page.mouse.wheel(0, -2000).catch(() => {});
  await dwell(1200, 2600);
}

/**
 * Waits for an attachment to finish, by state rather than by clock.
 *
 * Done means two things at once: no progress bar is left, and the composer's
 * own Post button has come back to life. LinkedIn disables it for the whole
 * upload, which makes it the most honest readiness signal on the page, and it
 * is the one that catches a video still transcoding after its bar has gone.
 */
async function waitForUpload(
  page: Page,
  dialog: Locator,
  mimeType: string | null,
  postText = ""
): Promise<void> {
  const deadline = Date.now() + uploadTimeoutFor(mimeType);
  /**
   * The composer itself, never the page.
   *
   * `dialog` is whatever publishPost resolved, and it is deliberately allowed
   * to be `body` so that an older layout with no dialog at all still works.
   * That is safe for finding a button and unsafe for deciding whether an upload
   * is running, so the progress check below uses the narrowest scope available.
   */
  const composer =
    (await firstVisible(page.locator('div[role="dialog"], dialog[open]'))) ?? dialog;

  /* LinkedIn's own upload error screen, recognized by structure alone: a
     dialog is up, nothing is progressing, and nothing is enabled that could
     advance the flow. The PDF carousel of 2026-08-24 sat on exactly that
     screen ("Something went wrong", a disabled Next) for the full two-minute
     timeout. Twenty consecutive stuck reads (about 30 seconds) end the wait
     with the truth instead; the next attempt re-walks the whole upload, which
     is what the screen's own retry button would have done. */
  let stuckRounds = 0;

  while (Date.now() < deadline) {
    await sleep(1500);

    /**
     * A document will not enable the button until it has a title.
     *
     * This waits for the button to come alive, and for a carousel that never
     * happens on its own: LinkedIn requires a title first, and the code that
     * fills it ran after this. So every carousel timed out here with "the
     * attachment did not finish uploading" while the upload had in fact
     * finished. Filling it inside the loop puts the two in the right order
     * whatever moment the field appears at.
     */
    if (mimeType === "application/pdf") {
      await fillDocumentTitle(page, composer, postText).catch(() => {});
      /**
       * And then leave the document screen.
       *
       * A carousel is composed on a screen of its own with Back and Done, and
       * the Post button does not exist, let alone enable, until Done is taken.
       * The code that presses Next or Done ran after this wait, so the wait
       * could never end: it timed out on a document that had uploaded fine and
       * was sitting there asking to be confirmed.
       */
      // The composer first: a second dialog is mounted on this page and it has
      // a button called Done of its own, which an unscoped lookup can take.
      const done =
        (await firstVisible(namedButton(composer, BUTTON_NAME.next))) ??
        (await firstVisible(namedButton(page, BUTTON_NAME.next)));
      if (done && !(await done.isDisabled().catch(() => true))) {
        await clickHumanLocator(page, done);
        await dwell(1500, 2800);
      }
    }

    /**
     * A video has the same shape and it was missing the same step.
     *
     * Once the upload lands, LinkedIn puts the video on its own editing screen
     * with a thumbnail, captions and a Next. The Post button does not exist
     * until that Next is taken, so this loop waited for a button that could not
     * appear, and the press that would have made it appear sat after the loop
     * in attachMedia. That is exactly how the carousel deadlocked, and the
     * video rehearsal on 2026-07-31 stalled the same way.
     *
     * Nothing is clicked while the upload is still running, because Next stays
     * disabled until the file is in, and a disabled button is skipped.
     */
    /* Images joined this club on the redesigned composer: Greg's photo on
       2026-08-21 uploaded fine and sat on the Editor screen with its Next
       button, while this loop waited two minutes for a Post button that
       cannot exist until Next is taken (screenshot in the debug capture).
       The guard below keeps classic accounts safe: Next is only pressed
       when no Post button is visible anywhere. */
    if (
      mimeType?.startsWith("video/") ||
      mimeType?.startsWith("image/") ||
      mimeType === "application/pdf"
    ) {
      /**
       * The AX tree decides FIRST, on every iteration, whatever the DOM
       * shows. Branching on "is a DOM dialog visible" was the trap of
       * 2026-08-24: the Messaging pane is role=dialog too, so the loop
       * believed it was watching the composer while the real one, named
       * "Create post modal", lived in a closed shadow root and only ever
       * appeared in the accessibility tree. The scan is dialog-scoped, so
       * the feed's own carousel arrows and progressbars can never be read
       * as composer state.
       */
      const ax = await scanDialogsAX(page);
      if (ax.hasDialog) {
        /* Language-free first: the progressbar ROLE and the primary-action
           CLASS read the same on a Russian account as on an English one.
           Button names only serve as the fallback below. */
        if (!ax.hasProgress) {
          const primary = await findComposerPrimaryPierced(page);
          if (primary && !primary.disabled) return;
          const structural = await findContentDialogAX(page, postText);
          if (structural.lastEnabled) return;
        }
        const enabled = (name: RegExp) =>
          ax.buttons.some((b) => name.test(b.name) && !b.disabled);
        if (!ax.hasProgress && enabled(BUTTON_NAME.next) && !enabled(BUTTON_NAME.post)) {
          if (await pressAcrossClosedShadow(page, BUTTON_NAME.next)) {
            await dwell(1500, 3000);
          }
        }
        if (
          !ax.hasProgress &&
          !enabled(BUTTON_NAME.next) &&
          !enabled(BUTTON_NAME.post) &&
          !(await findComposerPrimaryPierced(page).then((h) => h !== null && !h.disabled))
        ) {
          stuckRounds += 1;
          if (stuckRounds >= 20) {
            await logAxView(page, "upload screen stuck");
            await capturePage(page, "composer", "upload screen stuck, nothing can advance").catch(() => "");
            throw new PublishError(
              "LinkedIn's upload screen reported an error and the file never finished uploading, so nothing was posted. It will be retried."
            );
          }
        } else {
          stuckRounds = 0;
        }
      }

      const domComposer = await firstVisible(
        page.locator('div[role="dialog"], dialog[open]')
      );
      if (domComposer && !(await firstVisible(domComposer.locator(SEL.uploadProgress)))) {
        const alreadyPostable = await firstVisible(namedButton(page, BUTTON_NAME.post));
        if (!alreadyPostable) {
          /* The closed-shadow Editor first: on those accounts the DOM-visible
             "Next" is a feed carousel arrow, and clicking it does nothing for
             the dialog on top. The AX-guarded press comes before the locator
             for exactly that reason. */
          if (await pressAcrossClosedShadow(page, BUTTON_NAME.next)) {
            await dwell(1500, 3000);
          } else {
            const onwards = await firstVisible(namedButton(page, BUTTON_NAME.next));
            if (onwards && !(await onwards.isDisabled().catch(() => true))) {
              await clickHumanLocator(page, onwards);
              await dwell(1500, 3000);
            }
          }
        }
      }
    }

    /**
     * Visible, inside the composer, and not merely present anywhere.
     *
     * Requiring visibility was the first half of this fix and it was not
     * enough. The scope was the second half: `dialog` fell back to `body` on
     * the current composer, and a probe on the live account on 2026-08-08 found
     * a progress bar OUTSIDE the composer, visible, that never goes away. Every
     * pass round this loop saw it and continued, for the full two minutes, on a
     * document that had finished uploading and was showing both its pages.
     */
    if (await firstVisible(composer.locator(SEL.uploadProgress))) continue;

    const post =
      (await firstVisible(namedButton(dialog, BUTTON_NAME.post))) ??
      (await firstVisible(namedButton(page, BUTTON_NAME.post)));
    if (!post) continue;
    if (await post.isDisabled().catch(() => true)) continue;

    // Two clean reads in a row: the button flickers back on between the upload
    // finishing and the preview rendering, and clicking in that gap posts a
    // shell with no media in it.
    await sleep(1500);
    if (await firstVisible(dialog.locator(SEL.uploadProgress))) continue;
    if (await post.isDisabled().catch(() => true)) continue;
    return;
  }

  // The screen, at the moment it gave up. Six attempts were spent guessing at
  // the carousel flow on 2026-07-31 before anyone looked at it; the AX dump
  // of 2026-08-24 is what finally named the phantom composer.
  await logAxView(page, "upload stalled");
  const says = await capturePage(page, "composer", `upload stalled (${mimeType ?? "no type"})`);
  throw new PublishError(
    says
      ? `The attachment did not finish uploading to LinkedIn, so nothing was posted. The composer says: ${says}`
      : "The attachment did not finish uploading to LinkedIn, so nothing was posted."
  );
}

/**
 * Attaches the file the way the button is meant to be used.
 *
 * The file input is set directly rather than through the operating system's
 * picker, because there is no picker on a virtual display. Everything around it
 * is a person's sequence though: the media button is clicked with a real mouse
 * move, the preview is looked at once it renders, and the editor is clicked
 * back into before anything else happens, exactly as somebody checking their
 * image before they post.
 */
async function attachMedia(
  page: Page,
  dialog: Locator,
  scopes: Locator[],
  filePath: string,
  mimeType: string | null,
  postText: string
): Promise<void> {
  /**
   * Where the media bar is looked for, and it is never the page.
   *
   * See `composerScopes`. An empty list means the editor had no pressable
   * ancestor, which should not happen on an open composer, and the old
   * behaviour is kept for that case rather than refusing to publish at all.
   */
  const within = scopes.length ? scopes : [dialog];
  /**
   * The right door for the kind of file this is.
   *
   * The composer has one entry per content type and they are not
   * interchangeable: Photo opens an image-only picker, so a PDF pushed into it
   * is taken by the input and then never finishes uploading, which is exactly
   * how a carousel failed on 2026-07-31 with "the attachment did not finish
   * uploading". Document is the one for a carousel, and it only exists after
   * the content types are expanded.
   *
   * The names move. On 2026-07-31 the bar carried Photo, Video, Document, Poll
   * and Event; hours later on the same account it carried Media, Document,
   * Event, Job, Celebration and Aside, with photo and video merged into one
   * entry. So each kind of file has a list of names in preference order rather
   * than one, and the old names stay in it because an account that has not
   * been moved to the new composer still shows them.
   */
  const wantedNames: string[] =
    mimeType === "application/pdf"
      ? ["Document", "Add a document"]
      : mimeType?.startsWith("video/")
        ? ["Media", "Video"]
        : ["Media", "Photo"];
  const wanted = wantedNames[0] ?? "Media";

  // Never by tag. Photo is a <button>, Document is not, and assuming the tag is
  // the single mistake that broke the Message link, the connect control, the
  // composer trigger and this, all on the same day.
  const iconFor: Record<string, string> = {
    Photo: "image-medium",
    "Add media": "image-medium",
    Media: "image-medium",
    Video: "video-medium",
    /* Read off Nicolas's own composer DOM on 2026-08-24: the Document entry
       is aria-label "Add a document" with a sticky-note icon, in the same
       detour carousel once More (the add icon) is open. */
    Document: "sticky-note-medium",
    "Add a document": "sticky-note-medium",
  };
  const entry = async () => {
    for (const name of wantedNames) {
      const icon = iconFor[name];
      if (!icon) continue;
      for (const scope of within) {
        const found = await firstVisible(scope.locator(byIcon(icon)));
        if (found) return found;
      }
    }
    return null;
  };

  let addMedia = await entry();
  if (!addMedia) {
    // Document sits behind the overflow; Photo and Video are on the bar.
    let more: Locator | null = null;
    for (const scope of within) {
      more = await firstVisible(scope.locator(SEL.moreMediaTypes));
      if (more) break;
    }
    if (more) {
      await clickHumanLocator(page, more);
      await dwell(1200, 2400);
      addMedia = await entry();
    }
  }
  // Whatever is offered, rather than nothing at all, for an older layout.
  // Except for a document: the generic fallback IS the photo picker, and a
  // PDF fed to the image Editor dies on "File(s) not supported" with the
  // document flow never reached (2026-08-24). No entry means the truth.
  if (mimeType !== "application/pdf") {
    for (const scope of within) {
      addMedia ??= await firstVisible(scope.locator(SEL.addMedia));
      if (addMedia) break;
    }
  }

  if (!addMedia) {
    await logAxView(page, `no ${wanted.toLowerCase()} entry`);
    throw new PublishError(
      `LinkedIn did not offer a way to attach a ${wanted.toLowerCase()} (looked for ${wantedNames.join(" or ")}), so nothing was posted.`
    );
  }
  // The button, never the div around it. See `actionable`.
  addMedia = await actionable(addMedia);
  /* Listening BEFORE the click: the closed-shadow composer opens the picker
     natively off the entry itself and never mounts a file input in the DOM,
     which is how Mohamed's photo died with "would not accept the attachment"
     on 2026-08-22. On classic composers no chooser fires and this resolves
     null while the input hunt below does its usual job. */
  const nativePicker = page
    .waitForEvent("filechooser", { timeout: 8_000 })
    .catch(() => null);
  await clickHumanLocator(page, addMedia);
  await dwell(900, 2200);

  const picker = await nativePicker;
  if (picker) {
    await picker.setFiles(filePath);
  } else {
    // Mounted by the click above, and not necessarily inside the scoped
    // container, so the page is the fallback here as well.
    await page
      .waitForSelector(SEL.fileInput, { state: "attached", timeout: 10_000 })
      .catch(() => {});
    let input = dialog.locator(SEL.fileInput).first();
    if ((await input.count()) === 0) input = page.locator(SEL.fileInput).first();

    if ((await input.count()) === 0) {
      /**
       * One more press, on a freshly measured box.
       *
       * The first press aims at a point taken before the mouse travels, and the
       * composer's bottom bar moves down as a long post fills the editor, so it
       * can land on nothing at all: the right button resolved, no picker
       * opened, the post failed on its attachment. `clickHumanLocator` reads
       * the box again after the travel now, so the second press follows the
       * button rather than the memory of where it was.
       *
       * Deliberately the same human press as the first, never a library click
       * that teleports the cursor onto the target with no approach: the motion
       * is the signature LinkedIn can sample, and one convenient press is not
       * worth an account (Nicolas, 2026-09-09).
       *
       * It costs nothing on the happy path, because we only reach here when
       * the first press produced neither a chooser nor an input.
       */
      let attached = false;
      const second = page.waitForEvent("filechooser", { timeout: 8_000 }).catch(() => null);
      await dwell(400, 1100);
      await clickHumanLocator(page, addMedia).catch(() => {});
      const retried = await second;
      if (retried) {
        await retried.setFiles(filePath);
        attached = true;
      } else {
        await page
          .waitForSelector(SEL.fileInput, { state: "attached", timeout: 8_000 })
          .catch(() => {});
        const late = page.locator(SEL.fileInput).first();
        if ((await late.count()) > 0) {
          await late.setInputFiles(filePath);
          attached = true;
        }
      }

      if (!attached) {
      /**
       * A document has one more step: LinkedIn shows a "Share a document"
       * screen with a Choose file button, and there is no input in the page at
       * all until that button is pressed. Waiting for one is waiting for
       * something that will never exist, which is how a carousel failed with
       * "LinkedIn would not accept the attachment" on a composer that was
       * working perfectly.
       *
       * The file-chooser event covers both shapes: an input created on click,
       * and a native dialog.
       */
      const chooser = await firstVisible(page.locator(SEL.chooseFile));
      if (!chooser) {
        /* The dump the other dead end already takes, and this one did not.
           Mohamed's photo failed here three times on 2026-09-07 and left one
           sentence in the log, so there was nothing to write a fix against:
           no input mounted, no native chooser fired, no Choose file button,
           and no record of what the composer was actually showing. */
        /* What we actually pressed, so a wrapper that swallowed the click is
           visible in the journal rather than inferred from its silence. */
        const shape = await addMedia
          .evaluate((el: Element) =>
            [
              el.tagName.toLowerCase(),
              el.getAttribute("role") ?? "-",
              el.getAttribute("data-view-name") ?? "-",
              String(el.querySelectorAll('button, [role="button"], a').length),
            ].join(" ")
          )
          .catch(() => "unreadable");
        log("the media entry we pressed", { shape });
        await logAxView(page, "no file input after the media entry was clicked");
        throw new PublishError("LinkedIn would not accept the attachment, so nothing was posted.");
      }
      const [latePicker] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 15_000 }),
        clickHumanLocator(page, chooser),
      ]);
      await latePicker.setFiles(filePath);
      }
    } else {
      await input.setInputFiles(filePath);
    }
  }
  await waitForUpload(page, dialog, mimeType, postText);

  // Looking at what was attached. A person does; and it also gives LinkedIn's
  // preview time to finish rendering before the Next button is pressed.
  await dwell(2000, 4500);

  // A carousel is a LinkedIn document post, and a document post asks for a
  // title before it will let you continue. It is required, so leaving it empty
  // keeps Next disabled for ever and the post never goes out. The title is
  // also what readers see on the card, so it is the post's own opening line
  // rather than a filename.
  await fillDocumentTitle(page, dialog, postText);

  const next =
    (await firstVisible(namedButton(dialog, BUTTON_NAME.next))) ??
    (await firstVisible(namedButton(page, BUTTON_NAME.next)));
  if (next && !(await next.isDisabled().catch(() => true))) {
    await clickHumanLocator(page, next);
    await dwell(1500, 3000);
  }
}

/** The first sentence of the post, short enough for a document card. */
export function documentTitleFrom(text: string): string {
  const firstLine = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const source = (firstLine ?? text).replace(/\s+/g, " ").trim();
  if (source.length <= 60) return source || "Document";
  // Cut at a word rather than mid-word, and never leave trailing punctuation.
  const cut = source.slice(0, 60);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).replace(/[,;:.\-\s]+$/, "");
}

async function fillDocumentTitle(page: Page, dialog: Locator, postText: string): Promise<void> {
  const field = await firstVisible(dialog.locator(SEL.documentTitle));
  if (!field) return;
  const already = (await field.inputValue().catch(() => "")) || "";
  if (already.trim().length > 0) return;

  await clickHumanLocator(page, field).catch(async () => {
    await field.click();
  });
  await sleep(randInt(250, 700));
  await typeHumanHere(page, documentTitleFrom(postText));
  await dwell(600, 1600);
}

/**
 * True once the editor holds focus and keeps it across a beat.
 *
 * The composer is TipTap now, and it mounts in two steps: the contenteditable
 * is on the page before the editor binds to it. A click in that window takes a
 * focus that the binding then throws away, and from there every keystroke
 * falls on the page instead of the box. Eight of the nine attempts in the
 * 2026-08-18 post-check typed a whole post into nothing exactly this way, so
 * focus has to be held, not merely taken, before a single character is sent.
 */
async function holdsFocus(editor: Locator): Promise<boolean> {
  /**
   * Shadow-aware, since 2026-08-20. LinkedIn ships a composer variant (seen
   * on Premium and Sales Navigator accounts) whose editor lives in a shadow
   * root. There, document.activeElement is the shadow HOST, never the inner
   * editor, so the old comparison said "no focus" while the caret sat in the
   * box, and typing never started: two customers' posts failed for two days
   * on a check that was wrong, not a click that missed. The walk below
   * descends through nested shadow roots to the element that really holds
   * the caret.
   */
  const focused = () =>
    editor
      .evaluate((el) => {
        let active: Element | null = document.activeElement;
        while (active?.shadowRoot?.activeElement) {
          active = active.shadowRoot.activeElement;
        }
        return !!active && (el === active || el.contains(active));
      })
      .catch(() => false);
  if (!(await focused())) return false;
  await sleep(randInt(400, 700));
  return focused();
}

/**
 * Rounds that actually write into the editor, whatever the attempt budget.
 *
 * The attempts below are cheap while focus is not held, because nothing is
 * written. A round that writes is not: typed at a human pace it is minutes, and
 * eight of them stacked eight copies of one post on 2026-10-09 and held the
 * publishing loop for 67 minutes. A box that refused the text twice is not
 * going to take it the third time, and the caller's own read back reports it.
 */
const MAX_WRITE_ROUNDS = 2;

/**
 * Writes the body into the editor and leaves it there.
 *
 * Comments are typed through the same keyboard model the agent's messages use:
 * this account's own speed, pauses that cluster at words and sentences, and
 * the occasional typo backspaced out a character or two later.
 *
 * A post's body is pasted instead (`paste`), Nicolas's call on 2026-10-12.
 * Typed at a human pace, 1,200 characters held the session for 9 minutes and
 * the publishing loop with it, and a person posting something they wrote
 * elsewhere pastes it. It does not go through the clipboard: every browser on
 * the worker shares one X display and so one clipboard, and two accounts
 * pasting at the same moment could swap their posts.
 *
 * Enter behaves itself in this editor, unlike the message composer, so a line
 * break is a plain Enter rather than Shift+Enter, in both modes.
 */
async function typeBody(
  page: Page,
  editor: Locator,
  text: string,
  options: { attempts?: number; paste?: boolean } = {}
): Promise<void> {
  const lines = text.replace(/\r/g, "").split("\n");
  let rounds = 0;

  /**
   * Eight patient attempts, not three quick ones. TipTap's binding window is
   * not a fixed beat: on a heavy account (large network, Premium modules) it
   * runs for several seconds, and three sub-second retries all landed inside
   * it on 2026-08-20, on every attempt, on two different posts. The waits
   * grow so the later attempts sit far outside any plausible mount.
   *
   * The comment box asks for fewer, and passes its own number. Eight rounds of
   * retyping a comment that the box keeps dropping held one account for ten
   * minutes on 2026-09-23 and held the publishing loop with it, which is the
   * loop a customer watching a spinner is waiting on. A comment that will not
   * go in now has two more sweeps to go in later.
   */
  const maxAttempts = options.attempts ?? 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    /**
     * The mouse arrives once. Every retry focuses the element itself.
     *
     * This clicked on all 8 attempts, and a click is a coordinate landing on
     * whatever occupies that spot at that instant. The comment box on a post
     * page sits directly under the Like / Comment / Repost / Send bar, and the
     * page moves while the post's own image finishes loading, so a click aimed
     * at the box lands on the bar above it. On 2026-09-09 four of these missed
     * in a row on Nicolas's own post at 17:52, and a repost of that post
     * appeared on his profile that he had to delete by hand.
     *
     * `focus()` needs no coordinates and cannot press anything, which is the
     * rule for this codebase: activate by focus, never by a blind repeat click.
     * A first pass with the mouse is kept because it is what a person does and
     * it is the one that mounts TipTap's binding.
     */
    if (attempt === 1) {
      await clickHumanLocator(page, editor).catch(async () => {
        await editor.click().catch(() => {});
      });
    } else {
      await editor.evaluate((el: HTMLElement) => el.focus()).catch(() => {});
    }
    await sleep(randInt(300, 900));
    if (!(await holdsFocus(editor))) {
      log("editor focus not held", { attempt, of: maxAttempts });
      await sleep(attempt * 800 + randInt(200, 600));
      continue;
    }

    // Whatever is already in the box goes first: a draft LinkedIn restored, or
    // what is left of a round that did not take. Writing over it is how one
    // post became eight copies, so nothing is written until the box is empty,
    // and a box that never empties is left for the caller's read back to refuse.
    const before = flatten(await editor.innerText().catch(() => "unreadable"));
    if (before !== "" && !(await clearEditor(page, editor))) {
      log("the editor would not empty, not writing over it", { attempt, of: maxAttempts });
      await sleep(attempt * 800 + randInt(200, 600));
      continue;
    }

    if (options.paste) {
      // The moment of deciding to post it, then it lands at once.
      await dwell(800, 2400);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (line.length > 0) await page.keyboard.insertText(line);
        if (i < lines.length - 1) {
          // The same beat before Enter as when typed, which posts with a
          // hashtag ending a line have gone through without the tag picker
          // taking the Enter.
          await sleep(randInt(90, 260));
          await page.keyboard.press("Enter");
        }
      }
      // The editor turns links and tags into its own nodes a moment later.
      await sleep(randInt(600, 1200));
    } else {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (line.length > 0) await typeHumanHere(page, line);
        if (i < lines.length - 1) {
          await page.keyboard.press("Enter");
          await sleep(randInt(90, 260));
        }
        // People stop mid-post. Rarely, and never for the same length of time.
        if (i > 0 && i % 4 === 0) await dwell(400, 1600);
      }
    }
    rounds++;

    const landed = flatten(await editor.innerText().catch(() => ""));
    if (landed === flatten(text) || rounds >= MAX_WRITE_ROUNDS) return;
    await sleep(randInt(400, 900));
  }
}

/**
 * Empties the editor, and says whether it is empty.
 *
 * Not with select all on the keyboard. The worker runs on Linux, where
 * ControlOrMeta+a is Ctrl+A, and an account whose fingerprint is a Mac gets
 * TipTap's Mac keymap, where Ctrl+A moves the caret to the start of the line.
 * The Backspace after it merged two lines, the next round wrote the whole post
 * again, and on 2026-10-09 a post went out after three attempts of eight
 * stacked copies each. The selection is set on the element itself instead,
 * which no keymap can reinterpret, and the Backspace that removes it is a real
 * key the editor handles.
 *
 * When that leaves text behind, as it can for the composer variant that lives
 * in a shadow root, select all is sent with the modifier the fingerprint's own
 * platform uses, which TipTap's keymap answers on either platform.
 */
async function clearEditor(page: Page, editor: Locator): Promise<boolean> {
  const isEmpty = async () =>
    flatten(await editor.innerText().catch(() => "unreadable")) === "";

  const selected = await editor
    .evaluate((el: HTMLElement) => {
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      if (!selection) return false;
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    })
    .catch(() => false);
  // A Backspace with no selection in the editor lands on whatever else holds
  // focus, a document title field for one.
  if (!selected) return false;
  // The editor reads the selection off the selectionchange event, which lands
  // a task later.
  await sleep(randInt(150, 400));
  await page.keyboard.press("Backspace").catch(() => {});
  await sleep(randInt(300, 700));
  if (await isEmpty()) return true;

  const mac = await editor
    .evaluate(() => /Mac/.test(navigator.platform))
    .catch(() => false);
  await page.keyboard.press(mac ? "Meta+a" : "Control+a").catch(() => {});
  await sleep(randInt(150, 400));
  await page.keyboard.press("Backspace").catch(() => {});
  await sleep(randInt(300, 700));
  return isEmpty();
}

/** Whitespace-insensitive comparison, because the editor renders breaks its own way. */
function flatten(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The day, month, year and 24-hour clock of a moment, in a given timezone. */
export function partsInZone(
  at: Date,
  timeZone: string
): { day: number; month: number; year: number; hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  return {
    day: Number(parts.day),
    month: Number(parts.month),
    year: Number(parts.year),
    // Midnight comes back as 24 in some ICU versions.
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

/**
 * Works out whether this composer wants the day or the month first.
 *
 * LinkedIn prefills the field with a date, so the format can be read off it
 * rather than guessed from a locale that may not match the account's LinkedIn
 * language. A prefilled 31/07 settles it; 07/07 does not, and then the locale
 * is the tiebreak. Whatever this returns, the result is read back and checked
 * before anything is scheduled, so a wrong guess costs a fallback rather than a
 * post on the wrong day.
 */
export function dateOrder(prefilled: string, locale: string): "dmy" | "mdy" {
  const bits = prefilled.trim().split(/[^0-9]+/).filter(Boolean);
  const first = Number(bits[0]);
  const second = Number(bits[1]);
  if (Number.isFinite(first) && first > 12) return "dmy";
  if (Number.isFinite(second) && second > 12) return "mdy";
  return locale.toLowerCase().startsWith("en-us") ? "mdy" : "dmy";
}

export function formatDateFor(
  order: "dmy" | "mdy",
  p: { day: number; month: number; year: number }
): string {
  const dd = String(p.day).padStart(2, "0");
  const mm = String(p.month).padStart(2, "0");
  return order === "dmy" ? `${dd}/${mm}/${p.year}` : `${mm}/${dd}/${p.year}`;
}

/** LinkedIn's time field takes a 12-hour clock in English, a 24-hour one elsewhere. */
export function formatTimeFor(
  clock: "h12" | "h24",
  p: { hour: number; minute: number }
): string {
  const mm = String(p.minute).padStart(2, "0");
  if (clock === "h24") return `${String(p.hour).padStart(2, "0")}:${mm}`;
  const suffix = p.hour < 12 ? "AM" : "PM";
  const hour = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${hour}:${mm} ${suffix}`;
}

async function setField(page: Page, field: Locator, value: string): Promise<void> {
  await field.click();
  await sleep(randInt(200, 500));
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await sleep(randInt(150, 400));
  await field.pressSequentially(value, { delay: randInt(45, 130) });
  await sleep(randInt(300, 800));
}

/**
 * Hands the composed post to LinkedIn's own scheduler.
 *
 * Throws ScheduleUnavailableError rather than falling through to posting: the
 * post is not due for hours, and publishing it now because a button moved would
 * be far worse than waiting and publishing it at the minute instead.
 *
 * The date is always read back before the schedule is confirmed. Two things can
 * go wrong silently, a date field that wanted the month first and a time field
 * that wanted a 24-hour clock, and both of them put somebody's post on the
 * wrong day rather than failing.
 */
async function useScheduler(
  page: Page,
  dialog: Locator,
  at: Date,
  timeZone: string
): Promise<void> {
  const opener = await firstVisible(dialog.locator(SEL.scheduleButton));
  if (!opener) {
    throw new ScheduleUnavailableError("The composer has no Schedule control on this account.");
  }
  await clickHumanLocator(page, opener);
  await dwell(900, 2000);

  // The scheduler opens its own layer above the composer.
  const panel = (await firstVisible(page.locator('div[role="dialog"]:has(input)'))) ?? dialog;
  const dateField = await firstVisible(panel.locator(SEL.scheduleDate));
  const timeField = await firstVisible(panel.locator(SEL.scheduleTime));
  if (!dateField || !timeField) {
    // Evidence first: the 2026-08-18 rebuild opened this far and stopped here,
    // and no capture meant no way to see what the scheduler looks like now.
    await capturePage(page, "scheduler", "no date and time fields").catch(() => "");
    throw new ScheduleUnavailableError("The scheduler opened without a date and time to fill in.");
  }

  const wanted = partsInZone(at, timeZone);
  const prefilledDate = (await dateField.inputValue().catch(() => "")) || "";
  const prefilledTime = (await timeField.inputValue().catch(() => "")) || "";
  const locale = await page.evaluate(() => navigator.language).catch(() => "en-US");
  const order = dateOrder(prefilledDate, locale);
  const clock = /am|pm/i.test(prefilledTime) ? "h12" : "h24";

  await setField(page, dateField, formatDateFor(order, wanted));

  /* Typing in the date leaves the calendar dropdown open, and it sits exactly
     on top of the time field: the click below then never lands (84 blocked
     retries on Ahmed's post, 2026-08-22, until the whole attempt timed out).
     Escape closes the dropdown and only the dropdown; if it took the panel
     with it, the read-back below reports empty fields and the post falls
     back to going out at its slot, which is the safe direction. */
  for (let i = 0; i < 2; i++) {
    if (!(await firstVisible(page.locator(".artdeco-calendar__wrapper")))) break;
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(randInt(400, 900));
  }

  await setField(page, timeField, formatTimeFor(clock, wanted));

  // Read it back. A field that reformats what was typed, or silently rejects
  // it, is the failure that would otherwise put the post on the wrong day.
  const dateNow = (await dateField.inputValue().catch(() => "")) || "";
  const timeNow = (await timeField.inputValue().catch(() => "")) || "";
  // Compared as numbers, not as zero-padded strings: the redesigned picker
  // echoes "08/21/2026 11:00 AM" back as "8/21/2026 11:00AM" (2026-08-18),
  // which is the same date failing a substring check.
  const numsIn = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const dateNums = numsIn(dateNow);
  const timeNums = numsIn(timeNow);
  const dayIn = dateNums.includes(wanted.day);
  const monthIn = dateNums.includes(wanted.month);
  const yearIn = dateNums.includes(wanted.year);
  const minuteIn = timeNums.includes(wanted.minute);
  if (!dayIn || !monthIn || !yearIn || !minuteIn) {
    throw new ScheduleUnavailableError(
      `The scheduler would not take the date: asked for ${formatDateFor(order, wanted)} ${formatTimeFor(clock, wanted)}, the fields read ${dateNow} ${timeNow}.`
    );
  }

  const confirm =
    (await firstVisible(namedButton(panel, BUTTON_NAME.next))) ??
    (await firstVisible(namedButton(panel, BUTTON_NAME.schedule))) ??
    (await firstVisible(panel.locator(SEL.scheduleConfirm)));
  if (!confirm) {
    throw new ScheduleUnavailableError("The scheduler had no way to confirm the date.");
  }
  await clickHumanLocator(page, confirm);
  await dwell(1200, 2600);

  // The primary button now says Schedule instead of Post. If it still says
  // Post, the date never took and pressing it would publish immediately.
  const primary =
    (await firstVisible(namedButton(dialog, BUTTON_NAME.schedule))) ??
    (await firstVisible(namedButton(page, BUTTON_NAME.schedule))) ??
    (await firstVisible(dialog.locator(SEL.scheduledPrimary)));
  const label = ((await primary?.innerText().catch(() => "")) ?? "").trim().toLowerCase();
  if (!primary || !label.startsWith("schedule")) {
    throw new ScheduleUnavailableError(
      `The composer did not switch to scheduling: its button still reads "${label || "nothing"}".`
    );
  }
  await clickHumanLocator(page, primary);
  await dialog.waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
  await dwell(2000, 4000);
}

/**
 * The URL of the post this account published most recently.
 *
 * Read from the account's own activity feed rather than from the toast that
 * appears after posting: the toast is gone in seconds and its markup has
 * changed twice. The newest card is checked against the opening of the text we
 * typed, so a stale card from yesterday can never be mistaken for this one.
 */
export async function findPublishedUrl(
  page: Page,
  profileUrl: string,
  text: string
): Promise<string | null> {
  const activity = `${profileUrl.replace(/\/?$/, "/")}recent-activity/all/`;
  await page.goto(activity, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("main", { timeout: 20_000 }).catch(() => {});
  // `main` is there long before the activity cards are, and this page renders
  // them late. Reading the DOM at that moment finds no card at all and reports
  // the post missing, which costs the post its URL and its first comment with
  // it (Mohamed, 2026-09-23 08:11). Wait for the thing being read.
  await page
    .waitForSelector('div[data-urn], div[data-id], main [role="listitem"]', { timeout: 10_000 })
    .catch(() => {});
  await dwell(1800, 3200);

  const needle = flatten(text).slice(0, 60).toLowerCase();
  /**
   * Two layouts of this page, and the post's id sits in a different place on each.
   *
   * The older one puts it on the card itself, as `data-urn` or `data-id`. The newer one has
   * neither: its cards are `role="listitem"` blocks and the id appears only inside their markup.
   * Read off Enrique's account on 2026-09-25, his post from two days earlier was the first card on
   * the page and this found no card at all, every time, so the post never got its address: no
   * first comment could be left under it and its numbers could never be read, which is how his
   * analytics ended up with one post carrying every view.
   *
   * The match is still on the post's own opening words, card by card, which is what makes this
   * safe to use as the guard against posting the same thing twice.
   */
  const found = await page.evaluate((probe) => {
    const flat = (el: Element) =>
      ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const cards = Array.from(
      document.querySelectorAll('div[data-urn], div[data-id], main [role="listitem"]')
    ) as HTMLElement[];
    for (const card of cards) {
      if (probe.length > 0 && !flat(card).includes(probe)) continue;
      const own = card.getAttribute("data-urn") ?? card.getAttribute("data-id") ?? "";
      if (own.includes("activity")) return { urn: own, commentaryKey: "" };
      const inside = card.outerHTML.match(/urn:li:activity:\d{10,}/);
      if (inside) return { urn: inside[0], commentaryKey: "" };
      // The commentary holding our own words, never a reshared post's underneath it. The cards
      // run newest first, so this one wins over an older post that opens the same way.
      const commentary = Array.from(
        card.querySelectorAll('[componentkey^="translatable-commentary-"]')
      ).find((el) => probe.length > 0 && flat(el).includes(probe));
      const key = commentary?.getAttribute("componentkey") ?? "";
      if (key) return { urn: "", commentaryKey: key };
    }
    return { urn: "", commentaryKey: "" };
  }, needle);

  const id = found.urn ? found.urn.split(":").pop() : "";
  if (id) return `https://www.linkedin.com/feed/update/urn:li:activity:${id}/`;
  return postUrlFromCommentaryKey(found.commentaryKey);
}

/**
 * The post's address from the key LinkedIn puts on its commentary, when the card names nothing else.
 *
 * On the activity layout of 2026-10, a card can carry no activity urn at all. Enrique's post of
 * 2026-10-21 was the third card on his page, its words matched, and its only id sat in this key as
 * a share id, so this returned nothing on all five tries and the post never got its address. A
 * share or ugcPost address opens the post just the same, and the statistics reader learns the
 * activity from that page and stores it: on his post, the one activity the share page named was
 * made 336 ms after the share.
 */
export function postUrlFromCommentaryKey(key: string): string | null {
  const share = /shareId=(\d{10,})/.exec(key)?.[1];
  if (share) return `https://www.linkedin.com/feed/update/urn:li:share:${share}/`;
  const ugcPost = /userGeneratedContentId=(\d{10,})/.exec(key)?.[1];
  if (ugcPost) return `https://www.linkedin.com/feed/update/urn:li:ugcPost:${ugcPost}/`;
  return null;
}

/**
 * Writes one post, and either publishes it or hands it to LinkedIn's scheduler.
 *
 * Everything that can fail throws with a sentence the customer can read,
 * because the caller writes whatever this says onto the post itself.
 */
export async function publishPost(page: Page, input: PublishInput): Promise<PublishResult> {
  const body = input.text.trim();
  if (!body) throw new PublishError("This post has no text, so nothing was published.");

  /* A retry that composes without looking first is how a post goes out
     twice: attempt one may have clicked Post and died before confirming.
     Finding the exact post already on the profile ends the job right here. */
  if (input.checkExisting && input.profileUrl && !input.rehearse) {
    const already = await findPublishedUrl(page, input.profileUrl, body);
    if (already) return { url: already, verified: true, scheduled: false };
  }

  await settleOnFeed(page);

  /**
   * Any docked chat window goes first. LinkedIn keeps conversation bubbles
   * open across sessions, they sit above everything at the bottom of the
   * viewport, and one of them cost the whole afternoon of 2026-08-24 by
   * covering the composer. Machine classes only, the header's last control
   * is the close cross in every language, and nothing is ever typed or sent.
   */
  try {
    const bubbles = page.locator("div.msg-overlay-conversation-bubble");
    const total = Math.min(await bubbles.count(), 4);
    for (let i = total - 1; i >= 0; i--) {
      const bubble = bubbles.nth(i);
      if (!(await bubble.isVisible().catch(() => false))) continue;
      const controls = bubble.locator("header button, .msg-overlay-bubble-header__controls button");
      const n = await controls.count();
      if (n > 0) {
        await controls.nth(n - 1).click({ timeout: 3000 }).catch(() => {});
        await sleep(600);
      }
    }
    if (total > 0) log("closed docked chat windows", { count: total });
  } catch {
    // The composer flow decides success, never this tidy-up.
  }

  const trigger = await firstVisible(page.locator(SEL.startPost));
  if (!trigger) {
    throw new PublishError("LinkedIn did not offer the post composer, so nothing was published.");
  }
  await clickHumanLocator(page, trigger);

  /**
   * Wait for the editor, and take the composer to be wherever the editor is.
   *
   * The composer used to be a `role="dialog"` and is not one any more. Read off
   * the live feed on 2026-07-31: clicking the trigger produces no dialog at
   * all, only a `div[role="textbox"][contenteditable="true"]` and a Post
   * button, and the only elements still carrying `role="dialog"` on that page
   * belong to a video player's caption settings. Requiring a dialog meant
   * publishing stopped one step after opening, every time, reporting "the post
   * composer did not open" while the composer was plainly open.
   *
   * Quill is gone too, so `.ql-editor` matches nothing and the role selector
   * behind it is what now does the work.
   */
  await page.waitForSelector(SEL.editor, { state: "visible", timeout: 20_000 }).catch(() => {});
  const editor = await firstVisible(page.locator(SEL.editor));
  if (!editor) {
    throw new PublishError("The post composer did not open, so nothing was published.");
  }

  // Everything below scopes its lookups to this. A real dialog when there is
  // one, which keeps the older layout working and keeps hidden mounted dialogs
  // out; the page itself when there is not, where the open composer owns the
  // only editor and the only Post button anyway.
  const realDialog = await firstVisible(page.locator(SEL.dialog));
  const dialog =
    realDialog && (await realDialog.locator(SEL.editor).count()) > 0
      ? realDialog
      : page.locator("body");

  await typeBody(page, editor, body, { paste: true });
  await dwell(700, 1600);

  // What is in the box must be what we meant to say. An autocomplete, a stray
  // keystroke or a half-typed line is caught here rather than on the feed.
  const typed = await editor.innerText().catch(() => "");
  if (flatten(typed) !== flatten(body)) {
    // Deterministic mismatches mean the editor TRANSFORMS something in this
    // text, and guessing which character from the outside wasted a morning on
    // 2026-08-20. Log both sides and keep the page, so the next failure says
    // exactly what the box held.
    log("read-back mismatch", {
      wantLen: flatten(body).length,
      gotLen: flatten(typed).length,
      want: flatten(body).slice(0, 200),
      got: flatten(typed).slice(0, 200),
    });
    await capturePage(page, "composer", "read-back mismatch").catch(() => "");
    throw new PublishError(
      "The composer did not hold the post as written, so nothing was published."
    );
  }

  if (input.filePath) {
    await attachMedia(page, dialog, await composerScopes(editor), input.filePath, input.mimeType, body);
  }

  // Reading it once more before sending. Everybody does this, and on a long
  // post it is the most natural pause in the whole sequence.
  await dwell(3000, 9000);

  if (input.scheduleFor && !input.rehearse) {
    await useScheduler(page, dialog, input.scheduleFor.at, input.scheduleFor.timeZone);
    log("post handed to LinkedIn's scheduler", { at: input.scheduleFor.at.toISOString() });
    return { url: null, verified: false, scheduled: true };
  }

  /**
   * Everything slow is behind us; if the slot has not arrived, hold here and
   * press Post at the customer's hour. Somebody proofreading their post until
   * the minute they meant to publish it is the most natural pause there is.
   * Capped so a wrong clock can never hold a browser hostage for an hour.
   */
  if (input.notBefore && !input.rehearse) {
    const wait = Math.min(input.notBefore.getTime() - Date.now(), 15 * 60 * 1000);
    if (wait > 0) {
      log("post is ready early, holding the click for its slot", {
        forSeconds: Math.round(wait / 1000),
      });
      await sleep(wait);
    }
  }

  // Scoped first, then the whole page. The composer is a page of its own now
  // (clicking the trigger navigates to /sharing/compose), and its Post button
  // sits outside whatever container holds the editor, so a scoped lookup found
  // the text, typed it, verified it, and then reported no Post button.
  const postButton =
    (await firstVisible(namedButton(dialog, BUTTON_NAME.post))) ??
    (await firstVisible(namedButton(page, BUTTON_NAME.post))) ??
    (await firstVisible(page.locator(SEL.postButton)));

  /* On the fully closed-shadow composer no locator can see the Post button;
     the AX tree can, disabled state included, and the geometry click needs no
     DOM access. The feed read-back below stays the only proof either way. */
  let axPost: AxButton | null = null;
  if (!postButton) {
    const ax = await scanDialogsAX(page);
    axPost = ax.buttons.find((b) => BUTTON_NAME.post.test(b.name)) ?? null;
    if (!axPost) {
      await logAxView(page, "post button missing");
      throw new PublishError("The Post button was not there, so nothing was published.");
    }
  }
  const disabled = postButton
    ? await postButton.isDisabled().catch(() => true)
    : axPost === null || axPost.disabled;

  // Everything above happened. Nothing below does.
  if (input.rehearse) {
    log("rehearsal: the composer accepted this post", {
      characters: body.length,
      attachment: input.filePath ? input.mimeType : "none",
      postButton: disabled ? "present but disabled" : "ready",
    });
    await page.keyboard.press("Escape").catch(() => {});
    await dwell(600, 1400);
    // LinkedIn asks whether to keep the draft. Discarding leaves nothing behind.
    const discard = await firstVisible(
      namedButton(page, BUTTON_NAME.discard)
    );
    if (discard) await clickHumanLocator(page, discard);
    return { url: null, verified: false, scheduled: false, rehearsed: !disabled };
  }

  if (disabled) {
    throw new PublishError("LinkedIn kept the Post button disabled, so nothing was published.");
  }
  /**
   * The AX geometry press goes FIRST, on every variant. On the redesigned
   * composer a DOM element named Post can be an inert ghost while the real
   * button is only named in the accessibility tree: attempt 1 on 2026-08-24
   * clicked such a ghost, the composer never moved, and only the open-composer
   * guard saved it from a false "published". The AX press is a real mouse
   * click at the rendered button's own box, which is also what a person does,
   * and on the classic composer it lands on the same button the locator would
   * have clicked. The DOM locator stays as the fallback for a tree that
   * failed to scan.
   */
  let pressPath = "pierced-class";
  if (!(await clickComposerPrimaryPierced(page))) {
    pressPath = "structural-last-enabled";
    if (!(await pressStructuralPrimary(page, body))) {
      pressPath = "ax-name";
      if (!(await pressAcrossClosedShadow(page, BUTTON_NAME.post))) {
        if (!postButton) {
          // Nothing was pressed, so throwing cannot double-post.
          throw new PublishError("The Post button was not there, so nothing was published.");
        }
        pressPath = "dom-locator";
        await clickHumanLocator(page, postButton);
      }
    }
  }
  log("post press", { path: pressPath });
  // The dialog closing is the first sign it went, and it is not proof.
  await dialog.waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
  await dwell(2500, 4500);

  /* One step short: when the press above landed on a sub-step's primary
     action (the media editor's Next carries the same class in every
     language), the real Post is now in front and still unpressed. One more
     press, only while a primary action is present AND enabled: after a real
     Post the class is gone with the composer, and during submission LinkedIn
     disables it, so this cannot fire twice on the same Post button. */
  const leftover = await findComposerPrimaryPierced(page);
  if (leftover && !leftover.disabled) {
    await clickComposerPrimaryPierced(page);
    await dwell(2500, 4500);
  }

  /**
   * The composer still being on screen means the click almost certainly did
   * not take: Greg's post on 2026-08-24 was marked published with a
   * check-your-profile note while nothing had ever left the composer. But a
   * dialog with a Post or Next in it is not, on its own, enough to condemn:
   * an unrelated LinkedIn overlay after a SUCCESSFUL post would then cause a
   * retry, and a retry after success is a double post, the one outcome worse
   * than every other. So the scan only takes the decision together with the
   * feed: post found on the feed wins over everything; composer open AND
   * feed empty is a failed click, retried safely.
   *
   * Scanned BEFORE the read-back navigates away from this page.
   */
  const after = await scanDialogsAX(page);
  const guardMatches = after.buttons.filter(
    (b) => BUTTON_NAME.post.test(b.name) || BUTTON_NAME.next.test(b.name)
  );
  const guardPierced = await findComposerPrimaryPierced(page);
  const guardStructural = await findContentDialogAX(page, body);
  /* Names never decide: they are wording, and wording is LinkedIn's to
     change. What condemns is structure - the dialog still holding our own
     typed text, or the composer's primary-action class still on screen. */
  const composerStillOpen = guardPierced !== null || guardStructural.present;
  let refusal = "";
  if (composerStillOpen) {
    log("open-composer guard tripped", {
      matches: guardMatches.map((b) => `${b.dialogName}::${b.name}${b.disabled ? "(off)" : ""}`).join(" | ").slice(0, 600),
      pierced: guardPierced ? (guardPierced.disabled ? "disabled" : "enabled") : "none",
      structural: guardStructural.present
        ? `present, last enabled: ${guardStructural.lastEnabled?.name ?? "none"}`
        : "absent",
    });
    refusal = await composerAlertText(page, body);
    await logComposerSubtree(page, body);
    await capturePage(page, "post-guard", "composer still open after the Post press").catch(
      () => ""
    );
  }

  if (!input.profileUrl) {
    if (composerStillOpen) {
      throw new PublishError(
        refusal
          ? `LinkedIn refused the post: ${refusal}`
          : "The composer stayed open after the Post click, so nothing was published."
      );
    }
    return { url: null, verified: false, scheduled: false };
  }

  // Read it back. Twice, because the feed lags the post by a few seconds and a
  // single miss would mark every post unconfirmed.
  let url = await findPublishedUrl(page, input.profileUrl, body);
  if (!url) {
    await sleep(8000);
    url = await findPublishedUrl(page, input.profileUrl, body);
  }
  if (url) return { url, verified: true, scheduled: false };
  if (composerStillOpen) {
    await logAxView(page, "composer still open after Post");
    throw new PublishError(
      refusal
        ? `LinkedIn refused the post: ${refusal}`
        : "The composer stayed open after the Post click and the post is not on the feed, so nothing was published."
    );
  }
  return { url: null, verified: false, scheduled: false };
}

/**
 * Reacts to the account's own post.
 *
 * There is a switch for this in settings, on by default, and until now nothing
 * read it: v1 did the like through the API and v2 dropped the API without
 * replacing this one. A switch that does nothing is worse than no switch.
 *
 * It happens on the way back to the post rather than in the same second it was
 * published, because that is when a person does it, and it is skipped silently
 * when the post is already liked.
 */
export async function likePost(page: Page, postUrl: string): Promise<boolean> {
  await page.goto(postUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("main", { timeout: 20_000 }).catch(() => {});
  await dwell(1800, 3600);

  // Only an unreacted post carries "React Like"; once liked it becomes
  // "Unreact Like", which is also how the click is confirmed.
  /* The outline thumb is the un-reacted state on every layout, in any language; the English
     label stays behind it for the pages that never got the icon. */
  const unliked = page
    .locator("main")
    .locator(`button[aria-label^="React Like"], ${byIconShared(...ICON.like)}`);
  const before = await unliked.count();
  const button = await firstVisible(unliked);
  if (!button) return false;

  await button.scrollIntoViewIfNeeded().catch(() => {});
  await clickHumanLocator(page, button).catch(() => {});
  await dwell(1200, 2400);
  return (await unliked.count()) < before;
}

/**
 * Leaves the first comment under a post that has just gone up.
 *
 * Deliberately its own function called after the post is already marked
 * published: a comment that fails must never cost the post, and a post that
 * succeeded must never be retried because its comment did not.
 *
 * It arrives at the post the way a person does, by opening it and reading it,
 * rather than by firing a comment at a URL the instant the post lands.
 */
/** Rounds of retyping a comment before the visit is given up on. */
const COMMENT_TYPE_ATTEMPTS = 3;

/**
 * Text reduced to what survives being typed again by hand or rendered by
 * LinkedIn: typographic quotes and dashes made plain, case and every space
 * gone. Spaces go entirely because the page splits a comment across elements
 * and line breaks, and how those join is the page's business, not the words'.
 */
function squash(value: string): string {
  return value
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/**
 * Whether this comment is already under the post.
 *
 * Read off the comments, never the post body: a first comment often repeats a
 * line of the post, and matching against the post would skip a comment that
 * was never written. The probe is the opening of the comment, because LinkedIn
 * folds a long one behind "see more", and quotes are compared plain, because
 * the copy under Mohamed's post on 2026-09-23 had been typed again by hand.
 */
export function hasOurComment(commentsText: string, comment: string): boolean {
  const probe = squash(comment).slice(0, 60);
  if (probe.length < 20) return false;
  return squash(commentsText).includes(probe);
}

/** What the post page showed before anything was written under it. */
export interface CommentsSeen {
  /** The text under the post's own action bar, editors left out. Null when the bar was not found. */
  commentsText: string | null;
  /** Rendered comments recognised by markup, on either of the two layouts. */
  markers: number;
  /** The post's own comment count. Null means it could not be read, never zero. */
  commentCount: number | null;
}

/**
 * Whether to write the first comment, decided before the box is touched.
 *
 * Doubt means no. The reader that ran until 2026-10-12 knew one layout's
 * comment markup, read nothing on the other, took nothing for "not there yet",
 * and wrote a second copy under a post that already carried one. A comment
 * that is not written leaves a note the customer can act on; a duplicate is on
 * their profile for everyone to see.
 */
export function firstCommentDecision(
  seen: CommentsSeen,
  comment: string
): "post" | "already-there" | "unverifiable" {
  if (seen.commentsText === null || seen.commentCount === null) return "unverifiable";
  if (hasOurComment(seen.commentsText, comment)) return "already-there";
  if (seen.commentCount > 0 && seen.markers === 0) return "unverifiable";
  return "post";
}

/**
 * How a visit to write the first comment ended.
 *
 * `posted` and `already-there` are done. `unconfirmed` means the comment may
 * have left and must not be written again. `not-sent` and `unverifiable` left
 * nothing behind and can be tried on a later visit.
 */
export type FirstCommentOutcome =
  | "posted"
  | "already-there"
  | "unconfirmed"
  | "not-sent"
  | "unverifiable";

/**
 * `markSent` records the comment as written, and is called before the submit
 * click rather than after the box clears. Recorded after, a kill or a failed
 * read between the click and the write left a comment on LinkedIn that the
 * database did not know about, and the next visit wrote it again. Recorded
 * before, the worst case is one comment we cannot confirm, which the caller
 * says on the post. If it cannot be recorded, nothing is clicked.
 */
export async function postFirstComment(
  page: Page,
  postUrl: string,
  comment: string,
  markSent: () => Promise<void>
): Promise<FirstCommentOutcome> {
  const body = comment.trim();
  if (!body) return "not-sent";

  await page.goto(postUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("main", { timeout: 20_000 }).catch(() => {});
  await dwell(2500, 5000);
  // Looking at your own post before adding to it.
  await scrollHuman(page, 1);
  await dwell(1500, 3500);

  /**
   * Already there means done, and this is what makes a retry safe.
   *
   * Success is read off the composer clearing, and a comment that lands while
   * that read fails would otherwise be written a second time by the sweep. A
   * comment nobody can see is worth retrying; two of the same comment under one
   * post is not.
   *
   * The thread is opened out first, twice at most, because a comment folded
   * behind "load more" reads exactly like a comment that was never written.
   * Same selectors as the miner uses, which are markup rather than wording and
   * so hold on an account in any language.
   */
  for (let round = 0; round < 2; round++) {
    const loadMore = page
      .locator(
        '[id*="loadmorecomments" i] [role="button"], ' +
          '[componentkey*="loadmorecomments" i] [role="button"], ' +
          byView(VIEW.moreComments)
      )
      .first();
    if (!(await loadMore.isVisible().catch(() => false))) break;
    try {
      await clickHumanLocator(page, loadMore);
    } catch {
      break;
    }
    await dwell(1200, 2600);
  }

  /**
   * Everything after the post's own Comment control, which is where the
   * comments are on both layouts, read as text so no class name decides it.
   * Editors are left out, so a comment sitting unsent in a box never counts
   * as one already posted. The icon id is the same anchor the counts use.
   */
  const onPage = await page
    .evaluate((anchorSelector: string) => {
      const anchor = document.querySelector(anchorSelector);
      if (!anchor) return null;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      walker.currentNode = anchor;
      const texts: string[] = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.parentElement?.closest('[contenteditable="true"]')) continue;
        texts.push(node.nodeValue ?? "");
      }
      const markers = document.querySelectorAll(
        'article.comments-comment-entity, .comments-comment-item, ' +
          '[id^="replaceableComment_urn"], ' +
          '[data-view-name="comment-actor-description"], [data-view-name="comment-reply"]'
      ).length;
      return { text: texts.join(""), markers };
    }, svgOf(...ICON.comment))
    .catch(() => null);
  const counts = await readSocialCounts(page).catch(() => null);
  const seen: CommentsSeen = {
    commentsText: onPage?.text ?? null,
    markers: onPage?.markers ?? 0,
    commentCount: counts?.comments ?? null,
  };
  const decision = firstCommentDecision(seen, body);
  if (decision === "already-there") {
    log("first comment: already under the post, leaving it alone");
    await markSent();
    return "already-there";
  }
  if (decision === "unverifiable") {
    log("first comment: the comments under the post could not be read, not writing it", {
      anchor: seen.commentsText !== null,
      markers: seen.markers,
      count: seen.commentCount,
    });
    return "unverifiable";
  }

  const box = await firstVisible(
    page.locator(
      '.comments-comment-box .ql-editor[contenteditable="true"], ' +
        'main div[role="textbox"][contenteditable="true"]'
    )
  );
  if (!box) {
    log("first comment: no comment box on the post");
    return "not-sent";
  }

  // Focus-checked and read back, same as the post body: the comment box is the
  // same two-step TipTap mount, and a comment typed into nothing used to reach
  // the submit click anyway.
  await typeBody(page, box, body, { attempts: COMMENT_TYPE_ATTEMPTS });
  if (flatten(await box.innerText().catch(() => "")) !== flatten(body)) {
    log("first comment: the box did not take the comment, leaving it");
    return "not-sent";
  }
  await dwell(1200, 3000);

  /**
   * The send control for this comment box, looked for beside the box itself.
   *
   * Scoped to the form the editor sits in first, because a post page can hold
   * several comment boxes once replies are open and the one that matters is the
   * one just typed into. `main` is the fallback for a layout with no form.
   */
  const container = page
    .locator("form, .comments-comment-box")
    .filter({ has: box })
    .first();
  /**
   * The send button sits BELOW the editor; the post's own action bar has a
   * button with the same name ABOVE it. On the redesigned post page there is
   * no form and no .comments-comment-box, so the main fallback used to grab
   * the action-bar Comment (first in DOM order), click it, and report "the
   * box did not clear" while the real blue button sat untouched under the
   * text (2026-08-18 capture). Geometry settles what the DOM renamed: take
   * the first matching button whose top edge is under the editor's.
   */
  const boxTop = (await box.boundingBox().catch(() => null))?.y ?? 0;
  let below: Locator | null = null;
  const named = namedButton(page.locator("main"), BUTTON_NAME.comment);
  const count = await named.count();
  for (let i = 0; i < count; i++) {
    const candidate = named.nth(i);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const at = await candidate.boundingBox().catch(() => null);
    if (at && at.y > boxTop) {
      below = candidate;
      break;
    }
  }
  const submit =
    below ??
    (await firstVisible(namedButton(container, BUTTON_NAME.comment))) ??
    (await firstVisible(namedButton(container, BUTTON_NAME.post)));
  if (!submit || (await submit.isDisabled().catch(() => true))) {
    log("first comment: the submit button never became available");
    return "not-sent";
  }

  // From the click on, the comment may be on LinkedIn, so it is recorded first.
  await markSent();
  try {
    await clickHumanLocator(page, submit).catch(() => {});
    await dwell(1500, 2800);

    // Cleared box means it left, and a box that detached entirely cleared too:
    // LinkedIn collapses the composer once the comment is up.
    let left = (await box.innerText().catch(() => "")).trim().length === 0;
    if (!left) {
      // The named button did nothing on the redesigned comment box (2026-08-18:
      // comment typed and held, submit clicked, box untouched, nothing on the
      // post). Enter posts a comment on LinkedIn, and the keyboard survives DOM
      // renames that break every button lookup.
      await box.click().catch(() => {});
      await sleep(randInt(300, 700));
      await page.keyboard.press("Enter").catch(() => {});
      await dwell(1500, 2800);
      left = (await box.innerText().catch(() => "x")).trim().length === 0;
    }
    if (!left) {
      log("first comment: typed but the box did not clear");
      await capturePage(page, "comment-box", "first comment would not submit").catch(() => "");
      return "unconfirmed";
    }
    return "posted";
  } catch {
    return "unconfirmed";
  }
}
