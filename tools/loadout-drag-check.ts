// Does a loadout swap preview hold still while the pointer crosses the cell's own
// art, label and badges, and does a drag always start from the cell, never its art?
//
// Run: node --experimental-strip-types tools/loadout-drag-check.ts
//
// dragleave fires on every move onto one of the cell's children. Each one cleared
// the preview, the next dragover set it again, and the preview re-renders those
// children, so the two weapons flickered for as long as the button was held.
// Pressed on the art, the browser dragged the <img> itself, whose picture the
// preview swaps mid-drag, and the drop often never landed.
import { readFileSync } from "node:fs";
import { dragLeftCell, type DragCell } from "../src/loadoutDrag.ts";

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
    failures++;
  } else {
    console.log(`ok   ${label}  ${JSON.stringify(got)}`);
  }
}

const art = { name: "art" };
const label = { name: "label" };
const otherCell = { name: "other cell" };
const cell: DragCell = {
  contains: (n) => n === art || n === label,
  getBoundingClientRect: () => ({ left: 100, top: 200, right: 300, bottom: 296 }),
};

check("onto its own art", dragLeftCell(cell, art, 180, 240), false);
check("onto its own label", dragLeftCell(cell, label, 120, 210), false);
check("onto the next cell", dragLeftCell(cell, otherCell, 180, 300), true);
check("no relatedTarget, pointer still over it", dragLeftCell(cell, null, 180, 240), false);
check("no relatedTarget, pointer gone below it", dragLeftCell(cell, null, 180, 304), true);
check("no relatedTarget, pointer gone right of it", dragLeftCell(cell, null, 300, 240), true);
check("out of the window", dragLeftCell(cell, null, 0, 0), true);

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const app = read("src/App.vue");
const grid = read("src/components/LoadoutGrid.vue");
const cellVue = read("src/components/LoadoutCell.vue");
const fnBody = (src: string, name: string) => {
  const start = src.indexOf(`function ${name}(`);
  return start < 0 ? "" : src.slice(start, src.indexOf("\n}\n", start));
};
check("dragleave ends a hover only when the pointer left the cell", /dragLeftCell\(/.test(fnBody(app, "onCellDragLeave")), true);
check("the grid hands dragleave its event", /@dragleave="onCellDragLeave\(cell\.pos, \$event\)"/.test(grid), true);
check(
  "a cell it can't swap with shows no swap",
  /if \(!canSwap\(dragPos\.value, pos\)\) \{\s*swapOverPos\.value = null;/.test(fnBody(app, "onCellDragOver")),
  true,
);
check("the art is never the drag source", /<ItemArt\b[^>]*\bdraggable="false"/.test(cellVue), true);
// Every other picture in the cell, sticker and charm thumbnails among them: pressed on
// one, the browser dragged it instead of the cell. draggable="false" keeps their titles
// on hover, where pointer-events: none would not.
const imagesInCell: string[] = [];
const seen = new Set<string>();
const walk = (file: string) => {
  if (seen.has(file)) {
    return;
  }
  seen.add(file);
  const src = read(`src/components/${file}`);
  if (file !== "ItemArt.vue") {
    for (const tag of src.match(/<img\b[^>]*>/g) ?? []) {
      imagesInCell.push(`${file}: ${/\bdraggable="false"/.test(tag) ? "held" : "drags"}`);
    }
  }
  for (const [, child] of src.matchAll(/from "\.\/(\w+\.vue)"/g)) {
    walk(child);
  }
};
walk("LoadoutCell.vue");
check(
  "no picture in the cell is a drag source of its own",
  imagesInCell.filter((i) => i.endsWith("drags")),
  [],
);
check("the badges' thumbnails are among those checked", imagesInCell.some((i) => i.startsWith("ItemBadges.vue")), true);

if (failures) {
  console.error(`\n${failures} loadout drag check(s) failed`);
  process.exit(1);
}
console.log("\nloadout drag checks passed");
