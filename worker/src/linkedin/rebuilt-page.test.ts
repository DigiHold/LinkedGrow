import { test } from "node:test";
import assert from "node:assert/strict";
import { invitationState, landedOn } from "./actions.ts";
import { competesWith } from "./competitor.ts";
import { readTopcard } from "./lead-profile.ts";
import { commentLines } from "./miner.ts";

/**
 * The shapes LinkedIn's rebuilt pages were seen to have on 2026-12-26, with the
 * names changed. Each one had made an agent close a good person or miss them.
 */

test("an invitation key says where the invitation stands", () => {
  assert.equal(invitationState("ConnectButtonstate:invitation:urn:li:member:12345_connect"), "connect");
  assert.equal(invitationState("ConnectButtonstate:invitation:urn:li:member:12345_pending"), "pending");
});

test("a key that is not an invitation, or names a state nobody has seen, decides nothing", () => {
  assert.equal(invitationState("FollowButtonstate:follow:urn:li:member:12345_connect"), null);
  assert.equal(invitationState("ConnectButtonstate:invitation:urn:li:member:12345_other"), null);
  assert.equal(invitationState(null), null);
});

test("the page has to be the profile that was asked for", () => {
  assert.ok(landedOn("https://www.linkedin.com/in/Jane-Doe/?x=1", "jane-doe"));
  assert.ok(landedOn("https://www.linkedin.com/in/ren%C3%A9e-b/", "renée-b"));
  assert.ok(!landedOn("https://www.linkedin.com/feed/", "jane-doe"));
  assert.ok(!landedOn("https://www.linkedin.com/in/john-doe/", "jane-doe"));
});

const HEADLINE = "Founder, Websites for Accountants | Design and Development";

test("pronouns are neither the headline nor the reason the city is lost", () => {
  assert.deepEqual(
    readTopcard(
      ["Jane Doe", "She/Her", "· 2nd", HEADLINE, "Austin, Texas, United States", "·", "Contact info", "500+ connections"],
      "Jane Doe",
      "Contact info"
    ),
    { headline: HEADLINE, location: "Austin, Texas, United States", degree: "2nd" }
  );
});

test("pronouns are recognised when the card prints no degree", () => {
  const read = readTopcard(["Jane Doe", "She/Her", HEADLINE, "Leeds, United Kingdom", "·", "Contact info"], "Jane Doe", "Contact info");
  assert.equal(read.headline, HEADLINE);
  assert.equal(read.location, "Leeds, United Kingdom");
});

test("the company line between the headline and the city is not taken for the city", () => {
  const read = readTopcard(
    ["Jane Doe", "· 3rd", HEADLINE, "Doe Studio · University of Leeds", "Leeds, United Kingdom", "·", "Coordonnées"],
    "Jane Doe",
    "Coordonnées"
  );
  assert.equal(read.location, "Leeds, United Kingdom");
  assert.equal(read.degree, "3rd");
});

test("a card without its contact link is still read from the name down", () => {
  assert.deepEqual(readTopcard(["Jane Doe", "· 2nd", HEADLINE, "Leeds, United Kingdom", "Message"], "Jane Doe"), {
    headline: HEADLINE,
    location: "Leeds, United Kingdom",
    degree: "2nd",
  });
});

test("a name that is not on the card reads as nothing rather than as somebody else", () => {
  assert.deepEqual(readTopcard(["John Roe", "· 2nd", HEADLINE], "Jane Doe"), { headline: null, location: null, degree: null });
});

test("a comment with its dot on a line of its own is read", () => {
  assert.deepEqual(
    commentLines("Jane Doe Premium\nJane Doe\n·\nFollow Jane Doe\nFollow\n4d\n·\nI build sites for small studios\nLooks great.\nWell done."),
    { name: "Jane Doe", headline: "I build sites for small studios", body: "Looks great. Well done.", first: false }
  );
});

test("a comment that carries the degree beside the name is still read", () => {
  assert.deepEqual(commentLines("Jane Doe\nJane Doe  • 3º e +\nDona de estúdio\n2 d\nSeguir\nMuito bom."), {
    name: "Jane Doe",
    headline: "Dona de estúdio",
    body: "Muito bom.",
    first: false,
  });
  assert.equal(commentLines("Jane Doe • 1st\nStudio owner\n2d\nNice.")?.first, true);
});

const PLUGINS = "I build WordPress plugins: page building, a shop, forms, email marketing, security and backups under one license.";
const ROLES = ["WordPress Developer", "Web Designer", "Agency owner"];

test("a word the buyers use for themselves does not make a buyer a rival", () => {
  const buyer = "Web Designer | WordPress | Website Care Plans | Studio Owner Since 2002";
  assert.ok(competesWith(buyer, PLUGINS).competes, "without the roles this is what happened");
  assert.equal(competesWith(buyer, PLUGINS, ROLES).competes, false);
});

test("the roles do not excuse a rival who shares another word", () => {
  const vendor = competesWith("Founder of Blocky | WordPress plugins for studios", PLUGINS, ROLES);
  assert.ok(vendor.competes);
  assert.ok(!vendor.overlap.includes("wordpress"), "the reason names what they share as sellers");
  const cookies = "We provide a cookie consent banner and privacy compliance widget for websites.";
  assert.ok(competesWith("Founder at GDPRChecker | Cookie Consent & Privacy Readiness", cookies, ROLES).competes);
});
