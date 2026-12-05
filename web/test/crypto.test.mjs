import test from "node:test";
import assert from "node:assert/strict";
import {
  b64uDecode,
  confirmCode,
  decrypt,
  encrypt,
  exportRoomKey,
  generateRoomKey,
  importRoomKey,
  makeGrant,
  makeRequest,
  openGrant,
} from "../static/js/crypto.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";

test("encrypt/decrypt round trip with unicode", async () => {
  const key = await generateRoomKey();
  const text = "h\u00e9llo \u4e16\u754c \ud83d\ude00\nline two";
  const data = await encrypt(key, RID, text);
  assert.match(data, /^[A-Za-z0-9_-]+$/);
  assert.equal(await decrypt(key, RID, data), text);
  // a fresh iv per message
  assert.notEqual(await encrypt(key, RID, text), data);
});

test("decrypt fails with the wrong rid", async () => {
  const key = await generateRoomKey();
  const data = await encrypt(key, RID, "secret");
  await assert.rejects(decrypt(key, "BBBBBBBBBBBBBBBBBBBBBB", data));
});

test("decrypt fails with the wrong key or garbage", async () => {
  const key = await generateRoomKey();
  const data = await encrypt(key, RID, "secret");
  await assert.rejects(decrypt(await generateRoomKey(), RID, data));
  await assert.rejects(decrypt(key, RID, "abc"));
  await assert.rejects(decrypt(key, RID, "not base64!"));
});

test("room key export/import keeps the key", async () => {
  const key = await generateRoomKey();
  const copy = await importRoomKey(await exportRoomKey(key));
  assert.equal(await decrypt(copy, RID, await encrypt(key, RID, "same")), "same");
  await assert.rejects(importRoomKey("c2hvcnQ"));
});

test("grant round trip gives the same room key", async () => {
  const roomKey = await generateRoomKey();
  const req = await makeRequest();
  const grant = await makeGrant(roomKey, RID, req.pub, await makeRequest());
  const opened = await openGrant(req, RID, grant.data);
  assert.equal(await exportRoomKey(opened.key), await exportRoomKey(roomKey));
  assert.equal(await decrypt(opened.key, RID, await encrypt(roomKey, RID, "hi")), "hi");
});

test("both sides compute the same confirm code", async () => {
  const roomKey = await generateRoomKey();
  const req = await makeRequest();
  const grant = await makeGrant(roomKey, RID, req.pub, await makeRequest());
  const opened = await openGrant(req, RID, grant.data);
  assert.match(grant.code, /^\d{4}$/);
  assert.equal(opened.code, grant.code);
  const { pub } = JSON.parse(grant.data);
  assert.equal(await confirmCode(req.pub, pub), await confirmCode(pub, req.pub));
});

test("a tampered box fails to open", async () => {
  const roomKey = await generateRoomKey();
  const req = await makeRequest();
  const g = JSON.parse((await makeGrant(roomKey, RID, req.pub, await makeRequest())).data);
  const bytes = b64uDecode(g.box);
  bytes[bytes.length - 1] ^= 1;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  g.box = btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await assert.rejects(openGrant(req, RID, JSON.stringify(g)));
});

test("a grant opened with another rid or another requester fails", async () => {
  const roomKey = await generateRoomKey();
  const req = await makeRequest();
  const grant = await makeGrant(roomKey, RID, req.pub, await makeRequest());
  await assert.rejects(openGrant(req, "BBBBBBBBBBBBBBBBBBBBBB", grant.data));
  await assert.rejects(openGrant(await makeRequest(), RID, grant.data));
  await assert.rejects(openGrant(req, RID, "{}"));
});
