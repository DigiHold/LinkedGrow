import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WINDOW_IDLE_SECONDS,
  WINDOW_QUIET_SECONDS,
  WINDOW_KEYS,
  WINDOW_TTL_SECONDS,
  framePoint,
  isWindowAnswering,
  loginMethodFor,
  parseWindowInput,
} from "./remote-login";

const frame = { width: 1280, height: 800 };

/**
 * Only an AppSumo workspace on the cloud signs in through the window
 * (Nicolas, 2026-12-04): every other account, existing or new, keeps the form
 * it has today, and a self hosted instance never has a deal at all.
 */
test("the window is for AppSumo workspaces on the cloud only", () => {
  assert.equal(loginMethodFor("cloud", { dealSource: "appsumo" }), "window");
  assert.equal(loginMethodFor("cloud", { dealSource: null }), "password");
  assert.equal(loginMethodFor("cloud", {}), "password");
  assert.equal(loginMethodFor("cloud", { dealSource: "dealify" }), "password");
  assert.equal(loginMethodFor("self-hosted", { dealSource: "appsumo" }), "password");
});

test("a click inside the page is accepted, in whole CSS pixels", () => {
  assert.deepEqual(parseWindowInput({ kind: "click", x: 0, y: 0 }, frame), {
    kind: "click",
    x: 0,
    y: 0,
  });
  assert.deepEqual(parseWindowInput({ kind: "click", x: 1279, y: 799 }, frame), {
    kind: "click",
    x: 1279,
    y: 799,
  });
});

test("a click outside the page, or not a whole number, is refused", () => {
  assert.equal(parseWindowInput({ kind: "click", x: 1280, y: 10 }, frame), null);
  assert.equal(parseWindowInput({ kind: "click", x: 10, y: 800 }, frame), null);
  assert.equal(parseWindowInput({ kind: "click", x: -1, y: 10 }, frame), null);
  assert.equal(parseWindowInput({ kind: "click", x: 10.5, y: 10 }, frame), null);
  assert.equal(parseWindowInput({ kind: "click", x: "10", y: 10 }, frame), null);
  assert.equal(parseWindowInput({ kind: "click" }, frame), null);
});

test("typed text is 1 to 200 characters with no control characters", () => {
  assert.deepEqual(parseWindowInput({ kind: "text", text: "name@example.com" }, frame), {
    kind: "text",
    text: "name@example.com",
  });
  assert.deepEqual(parseWindowInput({ kind: "text", text: "é".repeat(200) }, frame), {
    kind: "text",
    text: "é".repeat(200),
  });
  assert.equal(parseWindowInput({ kind: "text", text: "" }, frame), null);
  assert.equal(parseWindowInput({ kind: "text", text: "a".repeat(201) }, frame), null);
  assert.equal(parseWindowInput({ kind: "text", text: "line\nbreak" }, frame), null);
  assert.equal(parseWindowInput({ kind: "text", text: "\u0000" }, frame), null);
  assert.equal(parseWindowInput({ kind: "text", text: 42 }, frame), null);
});

test("only the keys a login form needs are passed on", () => {
  for (const key of WINDOW_KEYS) {
    assert.deepEqual(parseWindowInput({ kind: "key", key }, frame), { kind: "key", key });
  }
  assert.equal(parseWindowInput({ kind: "key", key: "F12" }, frame), null);
  assert.equal(parseWindowInput({ kind: "key", key: "Control+L" }, frame), null);
  assert.equal(parseWindowInput({ kind: "key", key: "a" }, frame), null);
});

test("a scroll is a whole number of pixels within reach", () => {
  assert.deepEqual(parseWindowInput({ kind: "scroll", dy: -120 }, frame), {
    kind: "scroll",
    dy: -120,
  });
  assert.equal(parseWindowInput({ kind: "scroll", dy: 2001 }, frame), null);
  assert.equal(parseWindowInput({ kind: "scroll", dy: 1.5 }, frame), null);
});

test("anything that is not an input is refused", () => {
  assert.equal(parseWindowInput(null, frame), null);
  assert.equal(parseWindowInput("click", frame), null);
  assert.equal(parseWindowInput({ kind: "navigate", url: "https://example.com" }, frame), null);
});

test("a window is short lived", () => {
  assert.equal(WINDOW_TTL_SECONDS, 15 * 60);
  assert.equal(WINDOW_IDLE_SECONDS, 90);
});

/**
 * A live window whose worker went quiet must refuse input, or a password typed
 * into a picture nobody is replaying waits in a table for nobody. The worker
 * touches the row every 5 seconds while live, so 20 seconds of silence means
 * it is gone, and a beat that is merely late does not.
 */
test("a window answers while its worker touched it in the last 20 seconds", () => {
  const now = new Date("2026-12-04T10:00:30Z");
  assert.equal(WINDOW_QUIET_SECONDS, 20);
  assert.equal(isWindowAnswering(new Date("2026-12-04T10:00:25Z"), now), true);
  assert.equal(isWindowAnswering(new Date("2026-12-04T10:00:10Z"), now), true);
  assert.equal(isWindowAnswering(new Date("2026-12-04T10:00:09Z"), now), false);
  assert.equal(isWindowAnswering(new Date("2026-12-04T09:00:00Z"), now), false);
});

/**
 * A click on the picture lands on the same point of LinkedIn's page whatever
 * size the dialog shows the picture at: the point is scaled to the frame's own
 * size (the page's CSS pixels), never to the picture's pixels. A click on the
 * very edge stays inside the frame, so the input route accepts it.
 */
test("a click on the picture maps to the same point of the page at any display size", () => {
  const frame = { width: 1280, height: 757 };
  // Desktop: the dialog shows the 1280 wide frame 1000 px wide.
  const desktop = { left: 100, top: 50, width: 1000, height: (1000 * 757) / 1280 };
  assert.deepEqual(framePoint({ x: 100 + 501, y: 50 + 201 }, desktop, frame), { x: 641, y: 257 });
  // A phone shows it 343 px wide.
  const phone = { left: 16, top: 120, width: 343, height: (343 * 757) / 1280 };
  assert.deepEqual(framePoint({ x: 16 + 172, y: 120 + 60 }, phone, frame), { x: 641, y: 223 });
  // Outside the picture, clamped to its last pixel and still accepted.
  const edge = framePoint({ x: 5000, y: 5000 }, desktop, frame);
  assert.deepEqual(edge, { x: 1279, y: 756 });
  assert.notEqual(parseWindowInput({ kind: "click", ...edge }, frame), null);
  assert.deepEqual(framePoint({ x: -40, y: -40 }, desktop, frame), { x: 0, y: 0 });
  // A picture not laid out yet has no size to map from.
  assert.equal(framePoint({ x: 10, y: 10 }, { left: 0, top: 0, width: 0, height: 0 }, frame), null);
});
