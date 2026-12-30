import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CODE_SUBMIT,
  isAnotherWayControl,
  isProceedControl,
  isTapDialog,
  loginPageShape,
  saysWrongCredentials,
} from "./signin.ts";

/**
 * The page shape that stopped every re-sign-in this product ever attempted.
 *
 * signIn read "no email field" as "the login form did not appear" and gave up
 * three times. That is right for a redesign and wrong for the page LinkedIn
 * shows a browser it remembers, which prints the name and a masked email as
 * text and asks only for the password. A persistent Chrome profile whose
 * session expired lands on exactly that page, so no session was ever renewed:
 * the account went red and the customer had to disconnect and reconnect, which
 * worked only because it threw the profile away and brought back the full form.
 */

test("the full form is the full form", () => {
  assert.equal(
    loginPageShape({ hasEmailField: true, hasPasswordField: true }),
    "full"
  );
});

test("a password with no email is the page LinkedIn shows a browser it remembers", () => {
  assert.equal(
    loginPageShape({ hasEmailField: false, hasPasswordField: true }),
    "password-only"
  );
});

test("neither field is a page we do not know, and it must not be guessed at", () => {
  // A checkpoint, a restriction notice or a redesign. Typing a password into
  // one of those is worse than capturing the page and saying so.
  assert.equal(
    loginPageShape({ hasEmailField: false, hasPasswordField: false }),
    "unknown"
  );
});

test("an email field wins, so a stale password box never suppresses the email", () => {
  // Both visible means the ordinary form. Reading it as password-only would
  // submit a password with an empty email, which is the 2026-08-19 failure.
  assert.equal(
    loginPageShape({ hasEmailField: true, hasPasswordField: false }),
    "full"
  );
});

/**
 * The way out of the checkpoint nobody can answer.
 *
 * LinkedIn's device check pushes a notification to the phones already carrying
 * the LinkedIn app and waits for a tap. When that notification never arrives,
 * and it never arrived once for a customer between 2026-08-24 and 2026-09-03,
 * six sign-ins in a row sat on that page for ten minutes and died there.
 * Disconnecting and reconnecting the account lands on the same page, so the
 * account can never be connected at all.
 *
 * LinkedIn's own help says what to do: "If you are still unable to see the
 * prompt, select Verify using SMS". So the page carries a way out, and the
 * worker has to be able to find it in whatever language the account is served.
 *
 * The one thing it must never touch is the control that denies the sign-in.
 * Clicking "No, it's not me" tells LinkedIn the account is compromised and
 * costs the customer their password, which is far worse than a timeout.
 */

test("the SMS way out is recognised, in the languages accounts are served in", () => {
  for (const name of [
    "Verify using SMS",
    "Verificar mediante SMS",
    "Vérifier par SMS",
    "Send a code by SMS",
  ]) {
    assert.equal(isAnotherWayControl(name), true, name);
  }
});

test("so is any other route to a code", () => {
  for (const name of [
    "Try another way",
    "Verify a different way",
    "Use another verification method",
    "Usar otro método de verificación",
    "Utiliser une autre méthode",
    "Enviar un código a mi correo electrónico",
  ]) {
    assert.equal(isAnotherWayControl(name), true, name);
  }
});

test("nothing that ends the sign-in is ever clickable", () => {
  for (const name of [
    "No, it's not me",
    "No soy yo",
    "Ce n'est pas moi",
    "Cancel",
    "Cancelar",
    "Sign out",
  ]) {
    assert.equal(isAnotherWayControl(name), false, name);
  }
});

test("neither is the tap itself, which only the phone can answer", () => {
  for (const name of ["Yes, it's me", "Sí, soy yo", "Resend", "Reenviar"]) {
    assert.equal(isAnotherWayControl(name), false, name);
  }
});

test("a whole paragraph is not a control, however many of the words match", () => {
  // innerText of a <div role="button"> wrapper can be the entire page. Clicking
  // that clicks whatever is underneath it.
  assert.equal(
    isAnotherWayControl(
      "We sent a notification to the LinkedIn app on your phone. Open it and tap Yes. If you cannot see it, verify using SMS instead."
    ),
    false
  );
});

/**
 * The button that only exists after the tap has been left behind.
 *
 * LinkedIn can answer "verify another way" with a list of methods and a button
 * under it. Pressing that button on the checkpoint page itself would be a blind
 * click on a page nobody has read, so it is only ever pressed once another
 * control has already moved the page along.
 */

test("a chooser page's own button is recognised, and only exact labels count", () => {
  for (const name of ["Continue", "Send code", "Enviar código", "Envoyer le code"]) {
    assert.equal(isProceedControl(name), true, name);
  }
  // A sentence containing the word is not the button.
  assert.equal(isProceedControl("Continue on your phone to finish signing in"), false);
  assert.equal(isProceedControl("No, cancel"), false);
});

test("the way out is found even when its label carries the masked address", () => {
  // The label is what the click matches on, so masking it before the click is
  // what stops the locator from ever finding it.
  assert.equal(isAnotherWayControl("Send a code to e***@thedigitalangels.com"), true);
  assert.equal(isAnotherWayControl("Verify using SMS ending in 42"), true);
});

/** Both pages below were read off real sign-ins on 2026-12-30. */
const TAP_DIALOG =
  "Check your LinkedIn app\nWe sent a notification to the devices where you’re signed in to LinkedIn. Open the app and tap Yes to confirm your sign-in attempt.\nResend\nCan’t access the app? Confirm another way\n0 notifications";
const REFUSED =
  "0 Benachrichtigungen\nEinloggen\nE-Mail-Adresse/Telefon\nPasswort\nFalsche E-Mail-Adresse oder falsches Passwort.\nPasswort vergessen?";

test("the tap in the app is recognised when it opens over the login page", () => {
  assert.ok(isTapDialog("https://www.linkedin.com/login/", false, TAP_DIALOG));
  assert.equal(isTapDialog("https://www.linkedin.com/login/", true, REFUSED), false);
  assert.equal(isTapDialog("https://www.linkedin.com/login/", false, "0 notifications"), false, "a page still loading");
  assert.equal(isTapDialog("https://www.linkedin.com/feed/", false, TAP_DIALOG), false);
});

test("a refused password is told apart from everything else", () => {
  assert.ok(saysWrongCredentials(REFUSED));
  assert.ok(saysWrongCredentials("Wrong email or password. Try again or create an account."));
  assert.equal(saysWrongCredentials(TAP_DIALOG), false);
  assert.equal(saysWrongCredentials("Email or phone\nPassword\nForgot password?\nSign in"), false);
});

test("the button under the code is pressed, never the ones beside it", () => {
  for (const name of ["Submit", "Verify", "Continue", "Envoyer", "Confirmar", "Verifiëren", "確認"]) {
    assert.ok(CODE_SUBMIT.test(name), name);
  }
  for (const name of ["Resend code", "Verify your identity", "Confirm another way", "Cancel"]) {
    assert.ok(!CODE_SUBMIT.test(name), name);
  }
});
