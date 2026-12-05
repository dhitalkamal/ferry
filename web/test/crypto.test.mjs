import test from "node:test";
import assert from "node:assert/strict";
import {
  b64uDecode,
  confirmCode,
  decrypt,
  decryptBytes,
  decryptMeta,
  encrypt,
  encryptBytes,
  encryptMeta,
  fileAad,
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

test("encryptBytes/decryptBytes round trip for random bytes incl. empty", async () => {
  const key = await generateRoomKey();
  const aad = fileAad(RID);
  for (const n of [0, 1, 15, 16, 1000, 70000]) {
    const plain = new Uint8Array(n);
    // getRandomValues takes at most 65536 bytes per call
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(plain.subarray(i, Math.min(n, i + 65536)));
    const sealed = await encryptBytes(key, aad, plain);
    assert.equal(sealed.length, n + 12 + 16);
    assert.deepEqual(await decryptBytes(key, aad, sealed), plain);
    // a fresh iv per call
    assert.notDeepEqual(await encryptBytes(key, aad, plain), sealed);
  }
});

test("decryptBytes fails with wrong additional data, key, or a flipped byte", async () => {
  const key = await generateRoomKey();
  const sealed = await encryptBytes(key, fileAad(RID), new Uint8Array([1, 2, 3]));
  await assert.rejects(decryptBytes(key, `${RID}:meta`, sealed));
  await assert.rejects(decryptBytes(key, fileAad("BBBBBBBBBBBBBBBBBBBBBB"), sealed));
  await assert.rejects(decryptBytes(await generateRoomKey(), fileAad(RID), sealed));
  const bad = sealed.slice();
  bad[bad.length - 1] ^= 1;
  await assert.rejects(decryptBytes(key, fileAad(RID), bad));
  await assert.rejects(decryptBytes(key, fileAad(RID), new Uint8Array(10)));
});

test("a file body cannot be opened as metadata", async () => {
  const key = await generateRoomKey();
  const meta = { name: "a.txt", type: "text/plain", size: 3 };
  const asFile = await encryptBytes(key, fileAad(RID), new TextEncoder().encode(JSON.stringify(meta)));
  let s = "";
  for (const b of asFile) s += String.fromCharCode(b);
  const b64 = btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await assert.rejects(decryptMeta(key, RID, b64));
});

test("metadata round trip with a unicode file name", async () => {
  const key = await generateRoomKey();
  const meta = { name: "r\u00e9sum\u00e9 \u5831\u544a \ud83d\ude00.pdf", type: "application/pdf", size: 12345 };
  const sealed = await encryptMeta(key, RID, meta);
  assert.match(sealed, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(await decryptMeta(key, RID, sealed), meta);
  await assert.rejects(decryptMeta(key, "BBBBBBBBBBBBBBBBBBBBBB", sealed));
  await assert.rejects(decryptMeta(await generateRoomKey(), RID, sealed));
});
