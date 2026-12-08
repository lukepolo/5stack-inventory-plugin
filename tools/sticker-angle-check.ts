// Is a sticker turned by its anchor's own turn as well as its own, does it keep its
// angle on the gun when it changes slot, and does a name tag read along its
// attachment's Source QAngle?
//
// Run: node --experimental-strip-types tools/sticker-angle-check.ts
//
// Some anchors are turned on the unwrap (the Glock's fourth about 22.7 degrees), and
// a sticker's rotation is counted from that, so the viewer drew those turned. The
// name tag read along an XYZ Euler of the negated angles, fitted to the AK and the
// Deagle; it agrees with the QAngle on every gun but the Glock, 138 degrees off.
import { readFileSync } from "node:fs";
import { anchorTurn, turnBetween } from "../src/stickerAngle.ts";
import { qangleForward } from "../src/stattrakModule.ts";

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
    failures++;
  } else {
    console.log(`ok   ${label}  ${JSON.stringify(got)}`);
  }
}

const square = { rotation: 0 };
const turned = { rotation: 0.0625 };
check("a square anchor adds nothing", anchorTurn(square), 0);
check("no anchor adds nothing", anchorTurn(undefined), 0);
check("a turned anchor adds its turn, in degrees", anchorTurn(turned), 22.5);
check("onto a square anchor a sticker keeps its angle on the gun", turnBetween(-75, turned, square), -52.5);
check("and back", turnBetween(-52.5, square, turned), -75);
check("wraps past 180", turnBetween(170, turned, square), -167.5);
check("between two square anchors r is untouched", turnBetween(null, square, square), null);
check("an unset r on a turned anchor", turnBetween(null, turned, square), 22.5);

const anchors = JSON.parse(readFileSync(new URL("../src/nametagAnchors.json", import.meta.url), "utf8")) as Record<
  string,
  { knife?: boolean; hd?: { angles: number[] }; legacy?: { angles: number[] } }
>;
const r3 = (v: number[]) => v.map((x) => Math.round(x * 1000) / 1000 + 0);
// A reference built another way: Source composes a QAngle Rz(yaw) * Ry(pitch) * Rx(roll)
// and faces along the +X it turns to; the GLB node maps Source X->Z, Y->X, Z->Y
// (placeAttachedModule). Roll is in, so a formula that let it move the forward fails.
type M3 = number[][];
const mul = (a: M3, b: M3) => a.map((row) => b[0].map((_, j) => row.reduce((sum, v, k) => sum + v * b[k][j], 0)));
const turnAbout = (axis: 0 | 1 | 2, deg: number): M3 => {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  const [i, j] = axis === 0 ? [1, 2] : axis === 1 ? [2, 0] : [0, 1];
  const m = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  m[i][i] = c;
  m[i][j] = -s;
  m[j][i] = s;
  m[j][j] = c;
  return m;
};
const referenceForward = ([p = 0, y = 0, r = 0]: number[]) => {
  const m = mul(mul(turnAbout(2, y), turnAbout(1, p)), turnAbout(0, r));
  return [m[1][0], m[2][0], m[0][0]];
};
for (const [model, a] of Object.entries(anchors)) {
  for (const body of ["hd", "legacy"] as const) {
    const at = a[body];
    if (a.knife || !at || at.angles.length !== 3) {
      continue;
    }
    check(`${model} ${body} reads along its QAngle`, r3(qangleForward(at.angles)), r3(referenceForward(at.angles)));
  }
}
// Worked by hand from the Glock's anchors: pitch -68.8 (hd) and -72.4 (legacy) lift
// the forward 69 and 72 degrees off the barrel, so the tag reads up the grip, leaning
// to the muzzle. The XYZ Euler fit read it 138 degrees over, down and back.
check("the Glock reads up its grip", r3(qangleForward(anchors.glock.hd!.angles)), [0.002, 0.932, 0.361]);
check("the Glock's legacy model too", r3(qangleForward(anchors.glock.legacy!.angles)), [-0.004, 0.953, 0.302]);
check("the AK reads along its barrel", Math.abs(qangleForward(anchors.ak47.hd!.angles)[2]) > 0.99, true);
check("the Deagle reads down its grip", qangleForward(anchors.deagle.hd!.angles)[1] < -0.98, true);

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const viewer = read("src/viewer3d.ts");
const placement = read("src/composables/useStickerCraftPlacement.ts");
const app = read("src/App.vue");
const fnBody = (src: string, name: string) => {
  const start = src.search(new RegExp(`function ${name}\\(`));
  return start < 0 ? "" : src.slice(start, src.indexOf("\n  }\n", start) + 1 || undefined);
};
check("the decal is cut at r plus the anchor's turn", /rot: STICKER_ROT_SIGN \* \(\(\(st\.r \?\? 0\) \+ anchorTurn\(mk\)\)/.test(viewer), true);
check("the name tag reads along qangleForward", /new THREE\.Vector3\(\.\.\.qangleForward\(anchorAngles\)\)/.test(viewer), true);
check("a craft is seated less each anchor's turn", /r: wrapDeg\(m\.r0 \+ turn - anchorTurn\(a\)\)/.test(placement), true);
check("a group read off the gun counts each anchor's turn", /r0: wrapDeg\(\(st\.r \?\? 0\) \+ anchorTurn\(a\)\)/.test(fnBody(placement, "groupFromForm")), true);
check("a sticker shifted to another slot keeps its angle", /r: turnBetween\(st\.r, a, b\)/.test(fnBody(placement, "reanchor")), true);
check("a grouped sticker turned in place turns the group by its angle on the gun", /g\.turn = wrapDeg\(r \+ anchorTurn\(a\) - m\.r0\)/.test(fnBody(placement, "followTurn")), true);
check("the mat shows a gun sticker at its angle on the gun", /anchorTurn\(frame\?\.anchorOf\(s\.slot\)\)/.test(placement), true);
check("a reordered sticker keeps its angle on the gun", /r: turnBetween\(st\.r, fromA, toA\)/.test(app), true);

if (failures) {
  console.error(`\n${failures} sticker angle check(s) failed`);
  process.exit(1);
}
console.log("\nsticker angle checks passed");
