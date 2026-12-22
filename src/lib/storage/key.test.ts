import { test } from "node:test";
import assert from "node:assert/strict";
import { generateStorageKey, isStorageKeySegment } from "./key";

test("a storage key nests a nanoid or UUID post id under the user", () => {
  const nano = generateStorageKey("u1", "a b.png", "V1StGXR8_Z5jdHi6B-myT");
  assert.match(nano, /^users\/u1\/posts\/V1StGXR8_Z5jdHi6B-myT\/\d+-[a-z0-9]+-a_b\.png$/);
  const uuid = generateStorageKey("u1", "x.png", "3f9a1c2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b");
  assert.ok(uuid.startsWith("users/u1/posts/3f9a1c2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b/"));
  assert.match(generateStorageKey("u1", "x.png"), /^users\/u1\/uploads\//);
  assert.match(generateStorageKey("u1", "x.png", ""), /^users\/u1\/uploads\//);
});

test("a storage key refuses a post id that is not a plain id", () => {
  for (const bad of [
    "../../u2/uploads",
    "%2e%2e/%2e%2e/probe",
    "..%2f..%2fprobe",
    "..\\..\\probe",
    "a/b",
    "a.b",
    "x".repeat(65),
  ]) {
    assert.equal(isStorageKeySegment(bad), false, bad);
    assert.throws(() => generateStorageKey("u1", "x.png", bad), /Invalid post id/, bad);
  }
});
