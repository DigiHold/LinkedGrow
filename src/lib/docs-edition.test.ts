import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { stripEditionBlocks } from "./docs-edition";

const PAGE = [
  "Shared before.",
  "",
  "<!-- edition: self-hosted -->",
  "Only on an instance.",
  "<!-- /edition -->",
  "<!-- edition: cloud -->",
  "Only on linkedgrow.ai.",
  "<!-- /edition -->",
  "",
  "Shared after.",
].join("\n");

test("each edition keeps its own block and loses the other one, markers included", () => {
  assert.equal(stripEditionBlocks(PAGE, "cloud"), "Shared before.\n\nOnly on linkedgrow.ai.\n\nShared after.");
  assert.equal(stripEditionBlocks(PAGE, "self-hosted"), "Shared before.\n\nOnly on an instance.\n\nShared after.");
});

test("a page with no markers comes back untouched", () => {
  const plain = "# Title\n\nA paragraph.\n\n```\ncode\n```\n";
  assert.equal(stripEditionBlocks(plain, "cloud"), plain);
  assert.equal(stripEditionBlocks(plain, "self-hosted"), plain);
});

test("a block may hold a table or a code fence, and its lines join the list around it", () => {
  const page = [
    "- shared item",
    "<!-- edition: cloud -->",
    "- cloud item",
    "<!-- /edition -->",
    "<!-- edition: self-hosted -->",
    "- instance item",
    "<!-- /edition -->",
    "",
    "<!-- edition: cloud -->",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "<!-- /edition -->",
  ].join("\n");
  assert.equal(stripEditionBlocks(page, "cloud"), "- shared item\n- cloud item\n\n| a | b |\n|---|---|\n| 1 | 2 |");
  assert.equal(stripEditionBlocks(page, "self-hosted"), "- shared item\n- instance item\n");
});

test("markers tolerate spacing and Windows line endings", () => {
  const page = "A\r\n  <!--edition:cloud-->  \r\nB\r\n<!--   /edition   -->\r\nC";
  assert.equal(stripEditionBlocks(page, "cloud"), "A\r\nB\r\nC");
  assert.equal(stripEditionBlocks(page, "self-hosted"), "A\r\nC");
});

test("a broken marker fails loudly with the source and the line", () => {
  assert.throws(
    () => stripEditionBlocks("x\n<!-- edition: enterprise -->\ny\n<!-- /edition -->", "cloud", "faq/general-faq.md"),
    /faq\/general-faq\.md:2: unknown edition "enterprise"/
  );
  assert.throws(() => stripEditionBlocks("<!-- edition: cloud -->\nnever closed", "cloud"), /never closed/);
  assert.throws(() => stripEditionBlocks("<!-- /edition -->", "cloud"), /closes without being opened/);
  assert.throws(
    () => stripEditionBlocks("<!-- edition: cloud -->\n<!-- edition: self-hosted -->\n<!-- /edition -->", "cloud"),
    /opens inside another one/
  );
  assert.throws(() => stripEditionBlocks("text <!-- edition: cloud --> inline", "cloud"), /malformed edition marker/);
});

// The article route renders on demand, so the build never opens these pages.
// Parsing every one here is what stops a typo in a marker reaching /docs as a 500.
test("every page under src/content/docs parses in both editions", () => {
  const root = path.join(process.cwd(), "src/content/docs");
  const pages = fs
    .readdirSync(root, { recursive: true, encoding: "utf-8" })
    .filter((file) => file.endsWith(".md"));
  assert.ok(pages.length > 0);
  for (const file of pages) {
    const markdown = fs.readFileSync(path.join(root, file), "utf-8");
    assert.doesNotThrow(() => stripEditionBlocks(markdown, "cloud", file));
    assert.doesNotThrow(() => stripEditionBlocks(markdown, "self-hosted", file));
  }
});
