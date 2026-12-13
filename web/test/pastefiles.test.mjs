import test from "node:test";
import assert from "node:assert/strict";
import { pastedFiles, pasteName } from "../static/js/pastefiles.js";

const NOW = new Date(2026, 11, 13, 9, 5, 7);
const dt = (files, text = "") => ({
  files,
  getData: (t) => (t === "text/plain" ? text : ""),
  types: text ? ["text/plain", "Files"] : ["Files"],
});

test("image only is shared, renamed, same bytes and type", async () => {
  const f = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png", lastModified: 42 });
  const out = pastedFiles(dt([f]), NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, "Pasted image 2026-12-13 at 09.05.07.png");
  assert.equal(out[0].type, "image/png");
  assert.equal(out[0].lastModified, 42);
  assert.deepEqual(new Uint8Array(await out[0].arrayBuffer()), new Uint8Array([1, 2, 3]));
});

test("image plus text stays a text paste", () => {
  const f = new File(["x"], "image.png", { type: "image/png" });
  assert.deepEqual(pastedFiles(dt([f], "hello"), NOW), []);
});

test("whitespace-only text does not block files", () => {
  const f = new File(["x"], "image.png", { type: "image/png" });
  assert.equal(pastedFiles(dt([f], " \n "), NOW).length, 1);
});

test("text only and nothing give []", () => {
  assert.deepEqual(pastedFiles(dt([], "hello"), NOW), []);
  assert.deepEqual(pastedFiles(dt([]), NOW), []);
  assert.deepEqual(pastedFiles(null, NOW), []);
});

test("a real file name is kept", () => {
  const f = new File(["x"], "report.pdf", { type: "application/pdf" });
  const out = pastedFiles(dt([f]), NOW);
  assert.equal(out[0], f);
  assert.equal(out[0].name, "report.pdf");
});

test("image.png and image.jpg take the extension from the type", () => {
  const a = new File(["x"], "image.png", { type: "image/jpeg" });
  const b = new File(["x"], "IMAGE.PNG", { type: "image/png" });
  assert.match(pasteName(a, NOW), /\.jpg$/);
  assert.match(pasteName(b, NOW), /^Pasted image .*\.png$/);
});

test("two images in the same second get numbered", () => {
  const a = new File(["a"], "image.png", { type: "image/png" });
  const b = new File(["b"], "image.png", { type: "image/png" });
  const c = new File(["c"], "image.png", { type: "image/png" });
  const names = pastedFiles(dt([a, b, c]), NOW).map((f) => f.name);
  assert.deepEqual(names, [
    "Pasted image 2026-12-13 at 09.05.07.png",
    "Pasted image 2026-12-13 at 09.05.07 2.png",
    "Pasted image 2026-12-13 at 09.05.07 3.png",
  ]);
});

test("empty name is renamed", () => {
  const f = new File(["x"], "", { type: "image/webp" });
  assert.equal(pasteName(f, NOW), "Pasted image 2026-12-13 at 09.05.07.webp");
});

test("non-image blob becomes Pasted file", () => {
  const f = new File(["x"], "blob", { type: "" });
  assert.equal(pasteName(f, NOW), "Pasted file 2026-12-13 at 09.05.07.bin");
  const g = new File(["x"], "blob", { type: "application/pdf" });
  assert.match(pasteName(g, NOW), /^Pasted file .*\.bin$/);
});

test("generic name with unknown image type falls back to its own extension", () => {
  const f = new File(["x"], "image.jpeg", { type: "image/x-odd" });
  assert.match(pasteName(f, NOW), /\.jpeg$/);
});
