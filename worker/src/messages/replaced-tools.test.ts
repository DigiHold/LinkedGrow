import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyNamed, parseReplacedTools, toolsTheyNamed, type ReplacedTool } from "./replaced-tools.ts";
import { lastOfferPrompt, toolPrompt, type Prospect, type Sender } from "./relationship.ts";
import { validateMessage } from "./validate.ts";

const FIELDS: ReplacedTool = {
  names: ["ACF PRO", "ACF", "Advanced Custom Fields"],
  product: "FieldKit",
  facts: "The repeater is in the free version. ACF PRO costs $149 a year for 10 sites.",
  price: "FieldKit Pro costs $99 a year with 5 other plugins.",
};
const CACHE: ReplacedTool = { names: ["WP Rocket"], product: "CacheKit", facts: "The page cache is free.", price: "" };
const LIST = [CACHE, FIELDS];
const them = (body: string) => ({ from: "them" as const, body });
const us = (body: string) => ({ from: "us" as const, body });

test("a tool is found as a word of its own, however it is written", () => {
  const named = (body: string) => toolsTheyNamed(LIST, [them(body)]).map((t) => t.product);
  assert.deepEqual(named("I generally use ACF, ACF extended."), ["FieldKit"]);
  assert.deepEqual(named("mostly advanced custom fields here"), ["FieldKit"]);
  assert.deepEqual(named("wp-rocket and WPRocket, both"), ["CacheKit"]);
  assert.deepEqual(named("Our ACFX license"), []);
  assert.deepEqual(named("I pay for nothing"), []);
});

test("several tools come back in the order they were named", () => {
  const named = toolsTheyNamed(LIST, [them("ACF on every site, then WP Rocket")]);
  assert.deepEqual(named.map((t) => t.product), ["FieldKit", "CacheKit"]);
});

test("a tool that only we named is not something they told us", () => {
  assert.deepEqual(toolsTheyNamed(LIST, [us("Do you use ACF?"), them("No, nothing like it")]), []);
});

test("a product is presented once", () => {
  const thread = [them("I use ACF"), us("I make FieldKit, want the free version?"), them("Hm")];
  assert.equal(alreadyNamed(FIELDS, thread), true);
  assert.equal(alreadyNamed(FIELDS, thread.slice(0, 1)), false);
});

test("an unreadable list is no list, and an incomplete entry is dropped", () => {
  for (const raw of [null, "", "not json", "{}", '["ACF"]', '[{"names":["ACF"],"product":"FieldKit"}]']) {
    assert.deepEqual(parseReplacedTools(raw), []);
  }
  assert.deepEqual(parseReplacedTools(JSON.stringify(LIST)), LIST);
});

const sender: Sender = { firstName: "Jane", companyInfo: "I build WordPress plugins" };
const prospect: Prospect = { firstName: "Tom", fullName: "Tom Meyer" };

test("the message about their tool carries the product and its facts, and no other entry's", () => {
  const prompt = toolPrompt(sender, prospect, [them("I use ACF")], [FIELDS]);
  assert.match(prompt, /You make FieldKit/);
  assert.match(prompt, /ACF PRO costs \$149/);
  assert.doesNotMatch(prompt, /CacheKit/);
});

test("the last offer names the product and carries no fact to repeat", () => {
  const prompt = lastOfferPrompt(sender, prospect, [them("I use ACF")], FIELDS);
  assert.match(prompt, /Offer to send FieldKit one last time/);
  assert.doesNotMatch(prompt, /repeater|\$149|\$99/);
});

test("the message speaks as I or as we, whichever the customer wrote", () => {
  const as = (companyInfo: string) => toolPrompt({ ...sender, companyInfo }, prospect, [them("I use ACF")], [FIELDS]);
  assert.match(as("I build WordPress plugins"), /say "I make"/);
  assert.match(as("We build WordPress plugins"), /say "we make"/);
});

test("the gate refuses a message that skips the product or invents a number", () => {
  const check = (body: string) =>
    validateMessage(body, { senderName: "Jane", step: "intro", product: "FieldKit", price: FIELDS.price, numbersFrom: `${FIELDS.facts} ${FIELDS.price}` }).reasons;
  const good =
    "I make a plugin called FieldKit that does the job of ACF. The repeater is in the free version, on as many sites as you want. FieldKit Pro is $99 a year with 5 other plugins. Want me to send you the free one?";
  assert.deepEqual(check(good), []);
  assert.match(check(good.replaceAll("FieldKit", "mine")).join(), /does not name FieldKit/);
  assert.match(check(`${good} It would save you $300 a year on your sites.`).join(), /not in the facts: 300/);
  assert.match(check(good.replace("$99", "cheap").replace("5 other", "other")).join(), /leaves out the price/);
  assert.match(check(good.replace("called FieldKit that does", "called FieldKit, it does")).join(), /joined by a comma/);
  assert.match(check(good.replace("The repeater is", "The repeater, the gallery, the clone and the blocks are")).join(), /two things at most/);
  assert.deepEqual(check(good.replace("I make a plugin called FieldKit that does the job of ACF.", "Unlike ACF, FieldKit has a free version of that. I make it for the same job.")), []);
  assert.match(check(good.replace("The repeater is in", "The repeater is paid there, FieldKit has it in")).join(), /joined by a comma/);
  const free = validateMessage(good, { senderName: "Jane", step: "intro", product: "FieldKit", price: "Free, with no paid version." });
  assert.deepEqual(free.reasons, [], "a price sentence without a number asks for none");
  assert.match(check(`Makes sense if clients pay. ${good}`).join(), /opens by commenting/);
  assert.deepEqual(check(`${good} ACF PRO is $149 a year for 10 sites.`), []);
});
