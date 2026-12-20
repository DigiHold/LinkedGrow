import { test } from "node:test";
import assert from "node:assert/strict";
import { isPrivateAddress, isPublicHost } from "./public-host";

test("private and reserved addresses are refused, in every spelling a URL normalises to", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::1",
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("public addresses pass", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:808:808"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("local names and bare service names are refused without a lookup", async () => {
  for (const host of ["localhost", "app.localhost", "printer.local", "metadata.google.internal", "db", "worker", "[::1]", "[::ffff:7f00:1]", "127.0.0.1", "localhost."]) {
    assert.equal(await isPublicHost(host), false, host);
  }
  assert.equal(await isPublicHost("8.8.8.8"), true);
});
