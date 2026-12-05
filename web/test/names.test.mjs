import test from "node:test";
import assert from "node:assert/strict";
import { approveTitle, buildKeyRequest, defaultName, parseKeyRequest, sanitizeName } from "../static/js/names.js";
import { decryptPresence, encryptPresence, generateRoomKey } from "../static/js/crypto.js";

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
  androidPhone: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
  androidTablet: "Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 Chrome/120 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
  win: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
  chromeos: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/120 Safari/537.36",
};

test("default name from user agents", () => {
  assert.equal(defaultName(UA.iphone), "iPhone");
  assert.equal(defaultName(UA.ipad), "iPad");
  assert.equal(defaultName(UA.androidPhone), "Android phone");
  assert.equal(defaultName(UA.androidTablet), "Android tablet");
  assert.equal(defaultName(UA.mac), "Mac");
  assert.equal(defaultName(UA.win), "Windows PC");
  assert.equal(defaultName(UA.linux), "Linux PC");
  assert.equal(defaultName(UA.chromeos), "This device");
  assert.equal(defaultName(""), "This device");
});

test("ipad that reports a Mac user agent is an iPad", () => {
  assert.equal(defaultName(UA.mac, 5), "iPad");
});

test("sanitize trims, strips control characters and caps at 32", () => {
  assert.equal(sanitizeName("  Kamal's Mac  "), "Kamal's Mac");
  assert.equal(sanitizeName("a\u0000b\nc\u0007d"), "abcd");
  assert.equal(sanitizeName("x\u202Ey"), "xy");
  assert.equal(sanitizeName("   "), "");
  assert.equal(sanitizeName(42), "");
  assert.equal(sanitizeName(undefined), "");
  assert.equal(sanitizeName("a".repeat(40)), "a".repeat(32));
  assert.equal(Array.from(sanitizeName("\u{1F600}".repeat(40))).length, 32);
});

test("key request round trip", () => {
  const data = buildKeyRequest("COMMIT", "Pixel");
  assert.deepEqual(JSON.parse(data), { c: "COMMIT", n: "Pixel" });
  assert.deepEqual(parseKeyRequest(data), { commit: "COMMIT", label: "Pixel" });
});

test("key request with a missing label parses with an empty label", () => {
  assert.deepEqual(parseKeyRequest('{"c":"COMMIT"}'), { commit: "COMMIT", label: "" });
  assert.equal(approveTitle(""), "A device wants to join");
  assert.equal(approveTitle("Pixel"), "Pixel wants to join");
  assert.equal(approveTitle("Pixel", true), "Pixel wants to join your devices");
  assert.equal(approveTitle("", true), "A device wants to join your devices");
});

test("key request with a too long label is capped on receive", () => {
  const p = parseKeyRequest(JSON.stringify({ c: "C", n: "z".repeat(500) }));
  assert.equal(p.label, "z".repeat(32));
  const sent = JSON.parse(buildKeyRequest("C", "z".repeat(500)));
  assert.equal(sent.n.length, 32);
});

test("key request that is not valid is refused", () => {
  assert.equal(parseKeyRequest("not json"), null);
  assert.equal(parseKeyRequest("null"), null);
  assert.equal(parseKeyRequest('"text"'), null);
  assert.equal(parseKeyRequest('{"n":"x"}'), null);
  assert.equal(parseKeyRequest('{"c":5}'), null);
  assert.equal(parseKeyRequest("[]"), null);
});

test("presence seals and opens", async () => {
  const key = await generateRoomKey();
  const data = await encryptPresence(key, "room1", "Kamal's Mac");
  assert.equal(await decryptPresence(key, "room1", data), "Kamal's Mac");
  assert.ok(!data.includes("Kamal"));
});

test("presence with the wrong room, key or type fails", async () => {
  const key = await generateRoomKey();
  const data = await encryptPresence(key, "room1", "Pixel");
  await assert.rejects(decryptPresence(key, "room2", data));
  await assert.rejects(decryptPresence(await generateRoomKey(), "room1", data));
});
