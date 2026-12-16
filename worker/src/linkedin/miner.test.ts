import { test } from "node:test";
import assert from "node:assert/strict";
import { toEngager, toCommenter, matchesIcp, toIntentLead, onTopic, isAsking, worksAtCompany, reactionAllowance, parseCard } from "./miner.ts";

// Fixtures mirror the real reactor-row shape captured from the LinkedIn reactors modal
// (name line, "View <name>'s profile" link, connection-degree noise, then the headline),
// with synthetic people so no real profile data lands in this public repo.

const HREF = "https://www.linkedin.com/in/ACoAAENZabc123DEF456/";

test("extracts name and headline from a reactor row, dropping the degree noise", () => {
  const row = {
    href: HREF,
    aria: "",
    text: "Jane Doe\nView Jane Doe's profile\n \n3rd degree connection\n· 3rd+\nHead of Security at Acme",
  };
  const e = toEngager(row, "reaction:cookiebot");
  assert.ok(e);
  assert.equal(e.fullName, "Jane Doe");
  assert.equal(e.firstName, "Jane");
  assert.equal(e.headline, "Head of Security at Acme");
  assert.equal(e.profileId, "ACoAAENZabc123DEF456");
  assert.equal(e.profileUrl, "https://www.linkedin.com/in/ACoAAENZabc123DEF456/");
  assert.equal(e.source, "reaction:cookiebot");
});

test("derives the name from the anchor aria-label when the text has none", () => {
  const row = {
    href: HREF,
    aria: "View John Smith's profile",
    text: "2nd degree connection\n· 2nd\nGDPR Consultant",
  };
  const e = toEngager(row, "reaction:onetrust");
  assert.ok(e);
  assert.equal(e.fullName, "John Smith");
  assert.equal(e.headline, "GDPR Consultant");
});

test("keeps a parenthetical alias in the name intact", () => {
  const row = {
    href: HREF,
    aria: "",
    text: "A Muthayan (Matt Lawrence)\nView A Muthayan (Matt Lawrence)'s profile\n2nd degree connection\n· 2nd\nDirector of Business Development",
  };
  const e = toEngager(row, "reaction:sucuri");
  assert.ok(e);
  assert.equal(e.fullName, "A Muthayan (Matt Lawrence)");
  assert.equal(e.headline, "Director of Business Development");
});

test("returns null for an anchor that is not a member profile", () => {
  const row = { href: "https://www.linkedin.com/company/calendly/", aria: "", text: "Calendly" };
  assert.equal(toEngager(row, "reaction:calendly"), null);
});

test("returns null when there is no usable name", () => {
  const row = { href: HREF, aria: "", text: "View someone's profile\n3rd degree connection\n· 3rd+" };
  // Every line is degree/link noise, so no name survives and the row is skipped.
  const e = toEngager(row, "reaction:x");
  assert.equal(e, null);
});

test("toCommenter isolates the name and headline from the structured meta", () => {
  const row = { href: HREF, name: "Jane Doe", headline: "Head of Growth at Acme · 3rd+" };
  const e = toCommenter(row, "comment:snyk");
  assert.ok(e);
  assert.equal(e.fullName, "Jane Doe");
  assert.equal(e.firstName, "Jane");
  assert.equal(e.headline, "Head of Growth at Acme · 3rd+");
  assert.equal(e.source, "comment:snyk");
});

test("toCommenter keeps the comment text as context, so a question can be answered later", () => {
  const row = { href: HREF, name: "Jane Doe", headline: "Founder at Acme", body: "How would that work if our consent banner is already custom built?" };
  const e = toCommenter(row, "comment:snyk");
  assert.ok(e);
  assert.match(e.context ?? "", /custom built/);
  assert.equal(isAsking(e.context ?? ""), true, "a question under an expert post is a qualified signal");
});

test("toCommenter returns null for a non-member link", () => {
  const row = { href: "https://www.linkedin.com/company/snyk/", name: "Snyk", headline: "" };
  assert.equal(toCommenter(row, "comment:snyk"), null);
});

test("matchesIcp keeps a headline that hits a keyword and drops one that misses", () => {
  const kw = ["founder", "security", "marketer"];
  assert.equal(matchesIcp(kw, "Founder & CEO at a SaaS startup"), true);
  assert.equal(matchesIcp(kw, "Head of Application Security"), true);
  assert.equal(matchesIcp(kw, "Professional violinist and music teacher"), false);
});

// A competitor's posts are read most of all by their own staff, who sit at the top of the reactions
// list. Pitching a LinkedIn tool to the founder of a LinkedIn tool, because he reacted to his own
// company's post, is how the first version wasted its best-looking leads. The filter existed in the
// single-tenant original and was lost in the port, so the worker queued them for four days.
test("people who work at the mined company are not prospects", () => {
  assert.equal(worksAtCompany("Founder & CEO / Intruder / Stop breaches", "intruder"), true);
  assert.equal(worksAtCompany("Head of Growth at Snyk", "snyk"), true);
  // The LinkedIn slug and the brand people type rarely match, so both directions have to work.
  assert.equal(worksAtCompany("Leading Agency Sales @ Profound", "tryprofound"), true);
  assert.equal(worksAtCompany("Founder at a small SaaS building websites", "intruder"), false);
  assert.equal(worksAtCompany("Head of Marketing at a Swiss law firm", "snyk"), false);
});

// Existing contacts must never enter a cold campaign: they cannot be invited, and they are the
// account's real relationships, so a stranger's opener damages them and earns spam reports.
test("someone already connected is not mined as a prospect", () => {
  const reactor = { href: HREF, aria: "", text: "Jane Doe\nView Jane Doe's profile\n1st degree connection\n· 1st\nFounder at Acme" };
  assert.equal(toEngager(reactor, "reaction:snyk"), null);

  const commenter = { href: HREF, name: "Jane Doe", headline: "Founder at Acme · 1st", body: "any advice on consent tools?" };
  assert.equal(toCommenter(commenter, "comment:snyk"), null);

  const stillMined = { href: HREF, aria: "", text: "Jane Doe\nView Jane Doe's profile\n3rd degree connection\n· 3rd+\nFounder at Acme" };
  assert.ok(toEngager(stillMined, "reaction:snyk"), "a stranger is still a prospect");
});

test("matchesIcp with no keywords keeps everyone", () => {
  assert.equal(matchesIcp([], "anything at all"), true);
});

// Intent mining: LinkedIn content search is fuzzy, so a card only becomes a lead when the post body
// genuinely discusses the query. Card text mirrors the live search-result shape.
const QUERY = "how do I make my website GDPR compliant";

test("an on-topic asker becomes a lead carrying their question as context", () => {
  const card = {
    href: HREF,
    text: [
      "Feed post",
      "Jane Doe",
      "Founder at Acme, building in public",
      "1w • ",
      "Follow",
      "We are launching in the EU next month and I still have no idea how to make the website GDPR compliant. Any advice on consent banners?",
    ].join("\n"),
  };
  const lead = toIntentLead(card, QUERY);
  assert.ok(lead);
  assert.equal(lead.fullName, "Jane Doe");
  assert.equal(lead.headline, "Founder at Acme, building in public");
  assert.equal(lead.source, `intent:${QUERY}`);
  assert.match(lead.context ?? "", /consent banners/);
});

test("a fuzzy search hit that is not about the query is rejected", () => {
  const card = {
    href: HREF,
    text: ["Feed post", "Tanoj Kumar", "SEO Team Coordinator", "1w • ", "Follow", "Looking for the best investors email list provider in 2026?"].join("\n"),
  };
  assert.equal(toIntentLead(card, QUERY), null);
});

test("onTopic needs real overlap, not a single stopword", () => {
  assert.equal(onTopic(QUERY, "our cookie banner is not gdpr compliant yet"), true);
  assert.equal(onTopic(QUERY, "how do I get more leads for my agency"), false);
});

// The asking gate separates buyers from the consultants who dominate topical search results.
// The rejected samples below are real post openings captured from LinkedIn content search.
test("isAsking keeps people seeking help", () => {
  assert.equal(isAsking("We are launching in the EU and I have no idea which consent banner to use. Any recommendations?"), true);
  assert.equal(isAsking("Our site got flagged for a vulnerability and I am stuck on where to even start"), true);
  assert.equal(isAsking("Has anyone used a scanner that catches leaked keys before deploy?"), true);
});

test("isAsking rejects consultants broadcasting expertise", () => {
  assert.equal(isAsking("A consent banner is not a seatbelt. Cookie audits are having a moment in privacy circles"), false);
  assert.equal(isAsking("Your cookie banner is hiding the most important part of your homepage. The part that sells."), false);
  assert.equal(isAsking("WordPress powers millions of websites, but how many are running without IT even knowing?"), false);
  assert.equal(isAsking("Here's how we help our clients pass a privacy audit. Book a call to learn more."), false);
});

/**
 * The unused comment allowance moves onto the reaction lists.
 *
 * Measured on 2026-08-10: 2 posts, an allowance of 24 each, 3 commenters
 * found in total, and the reaction lists were still cut off at 7 names while
 * carrying hundreds. The unclaimed comment share belongs to the list that
 * actually has people on it.
 */
test("a thin comment section hands its allowance to the reactions", () => {
  // reactionCap floor(24 * 0.3) = 7, commentCap 17. Two lists, 3 commenters:
  // 31 names unclaimed, so each list may take 7 + 16 = 23, capped at 24.
  assert.equal(reactionAllowance(24, 2, 3), 23);
});

test("a busy comment section leaves the reaction share alone", () => {
  assert.equal(reactionAllowance(24, 2, 34), 7, "comments took their whole half");
});

test("the backfill never exceeds the post's own allowance", () => {
  assert.equal(reactionAllowance(24, 1, 0), 24);
});

test("no reaction lists means the base share, for the caller that logs it", () => {
  assert.equal(reactionAllowance(24, 0, 5), 7);
});

test("a reactor row served in French yields a headline, not the profile link sentence", () => {
  // Read off a live French account on 2026-09-05, where 27 real engagers were
  // mined and every one of them was dropped as off-target, because the line
  // "Voir le profil de X" became the headline and no ICP keyword ever matched.
  const row = {
    href: "https://www.linkedin.com/in/candice-howell-privacy/",
    text: [
      "Candice Howell",
      "Voir le profil de Candice Howell",
      "3e et +",
      "Privacy Program Manager chez Acme",
    ].join("\n"),
    aria: "",
  };
  const e = toEngager(row, "reaction:onetrust");
  assert.ok(e, "the row is a real person");
  assert.equal(e.fullName, "Candice Howell");
  assert.equal(e.headline, "Privacy Program Manager chez Acme");
});

test("the same row in English still reads the same way", () => {
  const row = {
    href: "https://www.linkedin.com/in/sue-maisano/",
    text: ["Sue Maisano", "View Sue Maisano's profile", "· 3rd+", "Trusted Expert in Privacy"].join("\n"),
    aria: "",
  };
  const e = toEngager(row, "reaction:onetrust");
  assert.ok(e);
  assert.equal(e.fullName, "Sue Maisano");
  assert.equal(e.headline, "Trusted Expert in Privacy");
});

test("an out-of-network reactor row still yields the real headline", () => {
  // The exact row shape read off a live French account with no connections on
  // 2026-09-05, where LinkedIn adds a network-status line of its own.
  const row = {
    href: "https://www.linkedin.com/in/ed-kost/",
    text: [
      "Ed Kost",
      "Voir le profil de Ed Kost",
      "Out of network",
      "· 3e et +",
      "Founder CookieInfo & CookieMeister | The Cookiebot Governance Suite",
    ].join("\n"),
    aria: "",
  };
  const e = toEngager(row, "reaction:usercentrics");
  assert.ok(e);
  assert.equal(e.fullName, "Ed Kost");
  assert.ok(e.headline.startsWith("Founder CookieInfo"), `got: ${e.headline}`);
  assert.ok(matchesIcp(["founder", "marketing manager"], e.headline), "the ICP now sees a real title");
});

test("a Portuguese search card yields the author, the headline and the post, not the screen reader heading", () => {
  const card = {
    href: "https://www.linkedin.com/in/joao-exemplo/",
    text: [
      "Publicação no feed", "", "João Exemplo", "", "• 3º e +", "",
      "Ajudo empresas a gerir melhor com software de gestão", "", "2 sem • ", "", "Seguir", "",
      "Qual ferramenta vocês usam para controlar o estoque? Estou perdido com planilhas.",
    ].join("\n"),
  };
  const p = parseCard(card);
  assert.ok(p);
  assert.equal(p.fullName, "João Exemplo");
  assert.ok(p.headline.startsWith("Ajudo empresas"), `got: ${p.headline}`);
  assert.ok(p.body.startsWith("Qual ferramenta"), `got: ${p.body}`);
});

test("a first degree contact is dropped from a Portuguese card", () => {
  const card = {
    href: "https://www.linkedin.com/in/alguem/",
    text: ["Publicação no feed", "Alguém Conhecido", "• 1º", "Diretor", "1 d •", "Seguir", "Texto"].join("\n"),
  };
  assert.equal(parseCard(card), null);
});

test("isAsking reads a Portuguese request for help and rejects a Portuguese broadcast", () => {
  assert.equal(isAsking("Alguém indica um sistema de gestão para pequenas empresas?"), true);
  assert.equal(isAsking("Estou perdido com planilhas e preciso de ajuda para organizar o estoque."), true);
  assert.equal(isAsking("5 dicas para organizar seu estoque. Comente EU QUERO e receba o material."), false);
});

test("a reactor row of the rebuilt list takes the name from its first line, not from the link's sentence", () => {
  const e = toEngager(
    {
      href: "https://www.linkedin.com/in/carlos-exemplo/",
      aria: "Carlos Exemplo reagiu com Gostar, Conexão de 2º grau, Analista de Negócios",
      text: "Carlos Exemplo  • 2º\n\nAnalista de Negócios na Acme\n\nSeguir",
    },
    "reaction:acme"
  );
  assert.ok(e);
  assert.equal(e.fullName, "Carlos Exemplo");
  assert.ok(e.headline.startsWith("Analista de Negócios"), `got: ${e.headline}`);
});

test("a first degree reactor is dropped from the rebuilt list", () => {
  const e = toEngager(
    { href: "https://www.linkedin.com/in/amigo/", aria: "", text: "Amigo Próximo  • 1º\n\nDiretor\n\nSeguir" },
    "reaction:acme"
  );
  assert.equal(e, null);
});
