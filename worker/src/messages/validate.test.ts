import { test } from "node:test";
import assert from "node:assert/strict";
import { validateMessage, type ValidateContext } from "./validate.ts";

const ctx: ValidateContext = {
  senderName: "Jane Doe",
  headline: "VP of Marketing at Cloudstack scaling B2B growth",
};

// No sign-off. LinkedIn prints the sender's name beside every message, so one
// at the bottom is a mail-merge artefact and is now refused rather than
// required (2026-07-31).
const clean =
  "Hey Alex,\nyou post a lot about AI search, and I keep wondering whether your own site actually gets cited by those tools yet. I built something that checks exactly that in a few seconds. Happy to show you if you are curious.";

test("clean message passes", () => {
  const r = validateMessage(clean, ctx);
  assert.equal(r.ok, true, r.reasons.join("; "));
});

test("rejects unresolved placeholder", () => {
  const msg = "Hey [firstname], you post a lot about AI search and I built a checker for exactly that today. Best, Jane Doe";
  assert.equal(validateMessage(msg, ctx).ok, false);
});

test("rejects em dash", () => {
  const msg = "Hey Alex, you post about AI search — I built a checker for exactly that and would show you. Best, Jane Doe";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("dash")));
});

test("rejects banned word", () => {
  const msg = "Hey Alex, I think we could leverage your audience and I built a checker for AI search you might like. Best, Jane Doe";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("leverage")));
});

test("rejects generic slop opener", () => {
  const msg = "I saw your comment on that post and wanted to connect because I built a checker for AI search you might like. Best, Jane Doe";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("generic opener")));
});

test("rejects headline dump", () => {
  const msg = "Hey Alex, since you are VP of Marketing at Cloudstack scaling B2B growth, I built a checker for AI search you might like. Best, Jane Doe";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("headline")));
});

test("rejects a sign-off, which is the mail-merge tell", () => {
  // This assertion used to be the opposite: a message WITHOUT the sender's name
  // was refused. That rule is half of why the first messages read as automated,
  // so it was inverted rather than relaxed.
  const signed = `${clean}\nJane`;
  const r = validateMessage(signed, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("signs off")));
});

test("rejects too long", () => {
  const filler = "and I keep thinking about your site and its content and what could be improved here ".repeat(8);
  const msg = `Hey Alex, ${filler} so anyway that is the idea. Best, Jane Doe`;
  assert.equal(validateMessage(msg, ctx).ok, false);
});

/**
 * The chat-assistant fillers and question-dodges that shipped in live DMs on
 * 2026-08-15: "Fair enough, wanted to see...", "I'd rather not give you a
 * generic answer", "I'll spare you for now". A person answers the question;
 * a support bot fills, and a scammer dodges.
 */
test("rejects the fair-enough filler", () => {
  const msg = "Fair enough, wanted to see what you are building and how you split the week between the SaaS and the agents these days.";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("fair enough")));
});

test("rejects the generic-answer dodge", () => {
  const msg = "Hey Alex, I'd rather not give you a generic answer, so tell me first what you are working on these days and how it is going.";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("rather not")));
});

test("rejects the spare-you dodge", () => {
  const msg = "Honestly still figuring out the best way to explain it in a sentence, so I'll spare you for now. How is your own week going?";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("spare you")));
});

/**
 * Colons and semicolons are the same family of tell as the em dash (Nicolas,
 * 2026-08-15). A person typing a DM on a phone uses a comma or a new sentence.
 */
test("rejects a colon, which no human types in a DM", () => {
  const msg = "Hey Alex, quick thought on your rollout: the checker I built catches exactly the AI-search gap you posted about last week.";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("colon")));
});

test("rejects a semicolon for the same reason", () => {
  const msg = "Hey Alex, I keep running into the same AI-search gap you mentioned; the checker I built catches it in a few seconds flat.";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("semicolon") || x.includes("colon")));
});

/**
 * The seminar DM, verbatim from a live thread on 2026-08-15. Grammatical,
 * polite, and unreadable: a 29-word opening sentence and jargon mirrored from
 * the prospect. Clarity is a hard gate (Nicolas, 2026-08-17).
 */
test("rejects the provenance-capture seminar DM on sentence length", () => {
  const msg = "What's tripped me up before is the handoff moment, when one person verifies something but someone else later relies on it without knowing what was actually checked versus assumed.\n\nAre you designing provenance capture to be visible to the end user, or is it mostly internal record keeping for now?";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("too long to follow")));
});

test("a plain-words version of the same idea passes", () => {
  const msg = "Hey Alex, the handover always caught me out. Someone checks a document, someone else trusts it later without knowing what was checked. Who gets to see that history in your tool, the team or the client too?";
  const r = validateMessage(msg, ctx);
  assert.equal(r.ok, true, r.reasons.join("; "));
});

/**
 * The Gibran DM, verbatim from the live thread of 2026-08-17: the model
 * narrating its own state ("didn't answer yet, so nothing to reply to there")
 * to the very person it was talking about. The converse guard stops that pass
 * from running at all; this locks the sentence itself out of any draft.
 */
test("rejects the narration DM that describes the thread instead of speaking in it", () => {
  const msg =
    "Gibran didn't answer yet, so nothing to reply to there.\n\nI mostly end up checking sites for stuff that's broken, security holes, missing consent banners.\n\nWhat made you comment on that post in the first place?";
  const r = validateMessage(msg, { ...ctx, prospectFullName: "Gibran Corbin" });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("narrates the conversation")));
  assert.ok(r.reasons.some((x) => x.includes("third person")));
});

test("rejects the prospect's name used as the subject of a saying verb", () => {
  const msg =
    "Alex asked about the checker last week and the short answer is that it reads your site the way the AI search tools do. Want me to run it on yours this week?";
  const r = validateMessage(msg, { ...ctx, prospectFullName: "Alex Morgan" });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("third person")));
});

test("a vocative name in the greeting is not narration", () => {
  const r = validateMessage(clean, { ...ctx, prospectFullName: "Alex Morgan" });
  assert.equal(r.ok, true, r.reasons.join("; "));
});

test("a prospect called Will does not collide with the verb will", () => {
  const msg =
    "Hey Will, the checker reads your site the way AI search tools do. I will reply with the full result once it finishes. Want me to run it on yours?";
  const r = validateMessage(msg, { ...ctx, prospectFullName: "Will Turner" });
  assert.equal(r.ok, true, r.reasons.join("; "));
});

/**
 * An agent set to start conversations never asks for somebody's time. The prompt says so, and a
 * prompt is a suggestion, so the draft is refused before it can be sent.
 */
const asksForTime = [
  "Hey Will, I build plugins for people who look after client sites. Would you be up for a quick call this week to talk about it?",
  "Hey Will, I build plugins for people who look after client sites. Happy to hop on Zoom and walk you through how it works.",
  "Hey Will, I build plugins for people who look after client sites. I can give you a demo if that is useful to you.",
  "Hey Will, I build plugins for people who look after client sites. Do you have 15 minutes on Thursday to talk about yours?",
  "Hey Will, I build plugins for people who look after client sites. Want to book a time and see if it fits your work?",
  "Hey Will, I build plugins for people who look after client sites. Let me know when you are free to chat about your setup.",
  "Hey Will, I build plugins for people who look after client sites. We could set up a meeting and go over your list together.",
  // Written by the real model on 2026-12-29, answering "We should talk about it sometime!".
  "Happy to, anytime. 10 a year adds up fast, especially once a couple of them are premium. What's costing you the most out of those ten?",
  "Hey Will, 10 a year adds up fast once a couple of them are premium. Let's talk about it whenever it suits you.",
];

test("a draft asking for a call, a demo or a meeting is refused when the agent may not ask", () => {
  for (const msg of asksForTime) {
    const r = validateMessage(msg, { ...ctx, prospectFullName: "Will Turner", noMeetings: true });
    assert.ok(r.reasons.some((x) => x.includes("asks for their time")), `should have been refused: ${msg}`);
  }
});

test("the same draft passes that check when the agent books calls", () => {
  for (const msg of asksForTime) {
    const r = validateMessage(msg, { ...ctx, prospectFullName: "Will Turner" });
    assert.ok(!r.reasons.some((x) => x.includes("asks for their time")), msg);
  }
});

test("ordinary words about work and an offer to try the product are not mistaken for a call", () => {
  for (const msg of [
    "Hey Will, clients call me when a renewal breaks their shop, and it is never at a good time. How many plugins do you renew each year?",
    "Hey Will, I build plugins for people who look after client sites. Every one has a free version, so you can try it on a demo site first.",
    "Hey Will, I build an events calendar and forms for client sites. Would it help if I sent you the free version to try?",
    "Hey Will, what do you call the monthly plan you sell to clients for updates? I never found a good name for mine.",
  ]) {
    const r = validateMessage(msg, { ...ctx, prospectFullName: "Will Turner", noMeetings: true });
    assert.ok(!r.reasons.some((x) => x.includes("asks for their time")), `should have passed: ${msg}`);
  }
});
