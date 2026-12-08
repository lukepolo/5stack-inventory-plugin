// Is the game's own sticker art drawn whole over the sticker's square, its margin
// included, and does the backing card still hug only the ink?
//
// Run: node --experimental-strip-types tools/sticker-square-check.ts
//
// The game draws g_tSticker0 across the whole square, as it does g_tPatch0. Cropping
// it to its ink and stretching that over the square drew every sticker with a
// margin too big: Quick Peek's eye covers about a fifth of its square. The inventory
// icon's padding is arbitrary, so the icon is still cut to its ink.
import { readFileSync } from "node:fs";
import { backingCard, stickerSquare } from "../src/stickerSquare.ts";

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
    failures++;
  } else {
    console.log(`ok   ${label}  ${JSON.stringify(got)}`);
  }
}
const pick = (s: ReturnType<typeof stickerSquare>) => ({ sx: s.sx, sy: s.sy, side: s.side, inkW: s.inkW, inkH: s.inkH });

check(
  "real art with a wide margin keeps its whole square",
  pick(stickerSquare(512, 512, { minX: 205, minY: 205, maxX: 306, maxY: 306 }, true)),
  { sx: 0, sy: 0, side: 512, inkW: 0.19921875, inkH: 0.19921875 },
);
check(
  "real art inked off its centre: the centred card reaches the far edge",
  pick(stickerSquare(512, 512, { minX: 256, minY: 128, maxX: 383, maxY: 383 }, true)),
  { sx: 0, sy: 0, side: 512, inkW: 0.5, inkH: 0.5 },
);
check(
  "real art inked to its edges",
  pick(stickerSquare(1024, 1024, { minX: 0, minY: 0, maxX: 1023, maxY: 1023 }, true)),
  { sx: 0, sy: 0, side: 1024, inkW: 1, inkH: 1 },
);
check(
  "the icon is cut to its ink, as before",
  pick(stickerSquare(512, 384, { minX: 59, minY: 0, maxX: 452, maxY: 340 }, false)),
  { sx: 59, sy: -26, side: 394, inkW: 1, inkH: 0.8654822335025381 },
);
check(
  "a tall icon is cut to its ink, as before",
  pick(stickerSquare(512, 384, { minX: 200, minY: 10, maxX: 299, maxY: 309 }, false)),
  { sx: 100, sy: 10, side: 300, inkW: 0.3333333333333333, inkH: 1 },
);
const icon = stickerSquare(512, 384, { minX: 59, minY: 0, maxX: 452, maxY: 340 }, false);
check("the icon's source box is its ink", [icon.x, icon.y, icon.w, icon.h], [59, 0, 394, 341]);
const art = stickerSquare(512, 512, { minX: 205, minY: 205, maxX: 306, maxY: 306 }, true);
check("real art's source box is the whole texture", [art.x, art.y, art.w, art.h], [0, 0, 512, 512]);

check("the backing card is the ink's size, cut from the middle of its print", backingCard(0.5, 0.25), {
  w: 0.5,
  h: 0.25,
  offsetX: 0.25,
  offsetY: 0.375,
});
check("a sliver of ink still gets a card", backingCard(0, 1), { w: 0.01, h: 1, offsetX: 0.495, offsetY: 0 });

// The single-sticker view sizes its card and cuts the print from the loader's ink in
// one place: a card built from names of its own once read two that no longer existed.
const viewer = readFileSync(new URL("../src/viewer3d.ts", import.meta.url), "utf8");
const from = viewer.indexOf("const loaded = await loadStickerTexture(image);");
const to = viewer.indexOf("await applyStickerSfx(", from);
const single = from >= 0 && to > from ? viewer.slice(from, to) : "";
check(
  "the single-sticker view takes its card from backingCard",
  [
    single.includes("const card = backingCard(loaded.inkW, loaded.inkH);"),
    single.includes("backing.scale.set(card.w, card.h, 1);"),
    single.includes("tex.repeat.set(card.w, card.h);"),
    single.includes("tex.offset.set(card.offsetX, card.offsetY);"),
  ],
  [true, true, true, true],
);

if (failures) {
  console.error(`\n${failures} sticker square check(s) failed`);
  process.exit(1);
}
console.log("\nsticker square checks passed");
