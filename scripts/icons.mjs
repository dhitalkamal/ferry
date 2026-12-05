// renders the committed PNG icons from the hand-written SVGs
import { readFileSync, writeFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";

const dir = new URL("../web/static/icons/", import.meta.url);
const jobs = [
  ["icon.svg", "apple-touch-icon.png", 180],
  ["icon.svg", "icon-192.png", 192],
  ["icon.svg", "icon-512.png", 512],
  ["icon.svg", "favicon-32.png", 32],
  ["icon-maskable.svg", "icon-maskable-512.png", 512],
];
for (const [src, out, size] of jobs) {
  const svg = readFileSync(new URL(src, dir));
  const png = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
  writeFileSync(new URL(out, dir), png);
  console.log(`${out} ${size}px`);
}
