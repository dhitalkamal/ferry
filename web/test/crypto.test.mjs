import test from "node:test";
import assert from "node:assert/strict";
import {
  acceptText,
  b64uDecode,
  checkCommitment,
  commitment,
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
  newFid,
  makeGrant,
  makeRequest,
  openGrant,
} from "../static/js/crypto.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const FID = "ffffffffffffffffffffff";

test("encrypt/decrypt round trip with unicode", async () => {
  const key = await generateRoomKey();
  const text = "h\u00e9llo \u4e16\u754c \ud83d\ude00\nline two";
  const data = await encrypt(key, RID, text);
  assert.match(data, /^[A-Za-z0-9_-]+$/);
  assert.equal((await decrypt(key, RID, data)).t, text);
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
  assert.equal((await decrypt(copy, RID, await encrypt(key, RID, "same"))).t, "same");
  await assert.rejects(importRoomKey("c2hvcnQ"));
});

// offer/reveal/grant as the two browsers run it
async function exchange(roomKey) {
  const R = await makeRequest();
  const commit = await commitment(R.pub);
  const A = await makeRequest();
  assert.equal(await checkCommitment(R.pub, commit), true);
  const grant = await makeGrant(roomKey, RID, R.pub, A);
  const opened = await openGrant(R, RID, A.pub, grant.data);
  return { R, A, commit, grant, opened };
}

test("commitment matches the right key only", async () => {
  const R = await makeRequest();
  const other = await makeRequest();
  const c = await commitment(R.pub);
  assert.match(c, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await checkCommitment(R.pub, c), true);
  assert.equal(await checkCommitment(other.pub, c), false);
  assert.equal(await checkCommitment(R.pub, "not base64!"), false);
});

test("offer/reveal/grant round trip gives the same room key and code", async () => {
  const roomKey = await generateRoomKey();
  const { R, A, grant, opened } = await exchange(roomKey);
  assert.equal(await exportRoomKey(opened.key), await exportRoomKey(roomKey));
  assert.equal(await decrypt(opened.key, RID, await encrypt(roomKey, RID, "hi")).then((m) => m.t), "hi");
  assert.match(grant.code, /^\d{4}$/);
  assert.equal(opened.code, grant.code);
  assert.equal(await confirmCode(R.pub, A.pub), await confirmCode(A.pub, R.pub));
});

test("a man in the middle that swaps keys shows different codes", async () => {
  // the server must fix the key shown to the approver before it sees pubA,
  // and send R an offer before it sees pubR. It can only guess.
  const roomKey = await generateRoomKey();
  let same = 0;
  for (let i = 0; i < 50; i++) {
    const R = await makeRequest();
    const A = await makeRequest();
    const M1 = await makeRequest(); // shown to the approver in place of pubR
    const M2 = await makeRequest(); // shown to R in place of pubA
    const commit = await commitment(R.pub);
    // the swapped key does not match R's commitment, so A drops it
    assert.equal(await checkCommitment(M1.pub, commit), false);
    // if A were fooled, the screens would still differ
    const codeA = await confirmCode(A.pub, M1.pub);
    const codeR = await confirmCode(M2.pub, R.pub);
    if (codeA === codeR) same++;
    // and the wrapped key is useless to R
    const g = await makeGrant(roomKey, RID, M1.pub, A);
    await assert.rejects(openGrant(R, RID, M2.pub, g.data));
  }
  // 1 in 10000 each; a few matches would still be luck, not a break
  assert.ok(same <= 1, `codes matched ${same} times`);
});

test("a grant opened with another rid, offer or requester fails", async () => {
  const roomKey = await generateRoomKey();
  const { R, A, grant } = await exchange(roomKey);
  await assert.rejects(openGrant(R, "BBBBBBBBBBBBBBBBBBBBBB", A.pub, grant.data));
  await assert.rejects(openGrant(await makeRequest(), RID, A.pub, grant.data));
  await assert.rejects(openGrant(R, RID, (await makeRequest()).pub, grant.data));
  await assert.rejects(openGrant(R, RID, A.pub, "abc"));
});

test("a tampered box fails to open", async () => {
  const { R, A, grant } = await exchange(await generateRoomKey());
  const bytes = b64uDecode(grant.data);
  bytes[bytes.length - 1] ^= 1;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  const bad = btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await assert.rejects(openGrant(R, RID, A.pub, bad));
});

test("text carries a timestamp and an older one is not accepted", async () => {
  const key = await generateRoomKey();
  const m = await decrypt(key, RID, await encrypt(key, RID, "new", 2000));
  assert.deepEqual(m, { t: "new", ts: 2000 });
  assert.equal(acceptText(0, 2000), true);
  assert.equal(acceptText(2000, 1000), false);
  assert.equal(acceptText(2000, 2000), false);
  assert.equal(acceptText(2000, 2001), true);
});

test("encryptBytes/decryptBytes round trip for random bytes incl. empty", async () => {
  const key = await generateRoomKey();
  const aad = fileAad(RID, FID);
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
  const sealed = await encryptBytes(key, fileAad(RID, FID), new Uint8Array([1, 2, 3]));
  await assert.rejects(decryptBytes(key, `${RID}:meta`, sealed));
  await assert.rejects(decryptBytes(key, fileAad("BBBBBBBBBBBBBBBBBBBBBB", FID), sealed));
  await assert.rejects(decryptBytes(await generateRoomKey(), fileAad(RID, FID), sealed));
  const bad = sealed.slice();
  bad[bad.length - 1] ^= 1;
  await assert.rejects(decryptBytes(key, fileAad(RID, FID), bad));
  await assert.rejects(decryptBytes(key, fileAad(RID, FID), new Uint8Array(10)));
});

test("a file body cannot be opened as metadata", async () => {
  const key = await generateRoomKey();
  const meta = { fid: FID, name: "a.txt", type: "text/plain", size: 3 };
  const asFile = await encryptBytes(key, fileAad(RID, FID), new TextEncoder().encode(JSON.stringify(meta)));
  let s = "";
  for (const b of asFile) s += String.fromCharCode(b);
  const b64 = btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await assert.rejects(decryptMeta(key, RID, b64));
});

test("metadata round trip with a unicode file name", async () => {
  const key = await generateRoomKey();
  const meta = { fid: FID, name: "r\u00e9sum\u00e9 \u5831\u544a \ud83d\ude00.pdf", type: "application/pdf", size: 12345 };
  const sealed = await encryptMeta(key, RID, meta);
  assert.match(sealed, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(await decryptMeta(key, RID, sealed), meta);
  await assert.rejects(decryptMeta(key, "BBBBBBBBBBBBBBBBBBBBBB", sealed));
  await assert.rejects(decryptMeta(await generateRoomKey(), RID, sealed));
});

test("a file body does not open with another file's fid", async () => {
  const key = await generateRoomKey();
  const sealed = await encryptBytes(key, fileAad(RID, FID), new Uint8Array([9, 9]));
  await assert.rejects(decryptBytes(key, fileAad(RID, "gggggggggggggggggggggg"), sealed));
  assert.deepEqual(await decryptBytes(key, fileAad(RID, FID), sealed), new Uint8Array([9, 9]));
  assert.notEqual(newFid(), newFid());
  assert.match(newFid(), /^[A-Za-z0-9_-]{22}$/);
});
