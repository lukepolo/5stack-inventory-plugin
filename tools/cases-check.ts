// The cases plugin endpoints without a database: key check, proxy check, the
// catalog's slot mapping, the route guard and the deploy wiring that keeps
// /internal off the public host.
//
// Run: (cd backend && npm ci) && node --experimental-strip-types tools/cases-check.ts
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { cameThroughProxy, caseCatalog, caseContainers, caseSlotFor, pluginKeyMatches, registerCasesRoutes, sentWear } from "../backend/src/cases.ts";
import { getCaseCatalog, getWeaponCases } from "../backend/src/catalog.ts";
import { CASES_ONLY_ERROR, casesEquipRefusal, casesPresetRefusal, splitSwap } from "../backend/src/presets.ts";

const backendRequire = createRequire(new URL("../backend/package.json", import.meta.url));
const Fastify = backendRequire("fastify") as typeof import("fastify").default;

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  if (isDeepStrictEqual(got, want)) {
    console.log(`ok   ${label}`);
    return;
  }
  console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  failures++;
}

const KEY = "a-test-key-not-a-secret";
const HASH = createHash("sha256").update(KEY).digest("hex");

check("key: the right key", pluginKeyMatches(KEY, HASH), true);
check("key: the hash in upper case", pluginKeyMatches(KEY, HASH.toUpperCase()), true);
check("key: a wrong key", pluginKeyMatches("other", HASH), false);
check("key: no key sent", pluginKeyMatches(undefined, HASH), false);
check("key: an empty key", pluginKeyMatches("", HASH), false);
check("key: two headers", pluginKeyMatches([KEY, KEY], HASH), false);
check("key: nothing configured", pluginKeyMatches(KEY, undefined), false);
check("key: junk configured", pluginKeyMatches(KEY, "abc"), false);
check("key: the raw key configured instead of its hash", pluginKeyMatches(KEY, KEY), false);

check("proxy: direct call", cameThroughProxy({ host: "inventory-backend:3000" }), false);
for (const h of ["x-forwarded-for", "x-real-ip", "forwarded", "cf-connecting-ip", "via", "x-forwarded-host"]) {
  check(`proxy: ${h}`, cameThroughProxy({ [h]: "1.2.3.4" }), true);
}

// Slots. Every skin a case may hold has to land somewhere in the loadout.
const rows = getCaseCatalog();
const { list, byId } = caseCatalog();
check("catalog: every row gets a slot", rows.filter((r) => caseSlotFor(r) == null).map((r) => r.name), []);
check("catalog: ids are unique", byId.size, list.length);
check("catalog: not empty", list.length > 1000, true);
check("catalog: every knife goes to knife", list.filter((r) => r.kind === "knife" && r.slot !== "knife").length, 0);
check("catalog: every glove goes to gloves", list.filter((r) => r.kind === "glove" && r.slot !== "gloves").length, 0);
check("catalog: has knives and gloves", [list.some((r) => r.kind === "knife"), list.some((r) => r.kind === "glove")], [true, true]);
check("catalog: Zeus skins go to zeus", list.filter((r) => r.model === "taser").every((r) => r.slot === "zeus"), true);
const SLOT = /^(sp|p[1-4]|m[1-5]|r[1-5]|knife|gloves|zeus)$/;
check("catalog: only real slots", list.filter((r) => !SLOT.test(r.slot)).map((r) => r.slot), []);
check("catalog: every row has a side", list.filter((r) => !r.teams.length).map((r) => r.name), []);
check("catalog: images are paths on this host", list.filter((r) => r.image && !r.image.startsWith("/")).length, 0);
const slotOf = (model: string) => [...new Set(list.filter((r) => r.model === model).map((r) => r.slot))];
check("slot: AK-47", slotOf("ak47"), ["r2"]);
check("slot: M4A1-S shares the M4 position", slotOf("m4a1_silencer").length === 1 && slotOf("m4a1").length === 1 && slotOf("m4a1")[0] === slotOf("m4a1_silencer")[0], true);
check("slot: USP-S is the start pistol", slotOf("usp_silencer"), ["sp"]);
check("slot: Glock-18 is the start pistol", slotOf("glock"), ["sp"]);
check("slot: AWP", slotOf("awp").length, 1);

// A wear the cases plugin sent: inside the skin's range, as a 32-bit float.
const range = { wear_min: 0.06, wear_max: 0.8 };
check("sent wear: none sent", sentWear(undefined, range), undefined);
check("sent wear: inside the range", sentWear(0.25, range), Math.fround(0.25));
check("sent wear: the range's ends", [sentWear(0.06, range), sentWear(0.8, range)], [Math.fround(0.06), Math.fround(0.8)]);
check("sent wear: below the range", sentWear(0.05, range), null);
check("sent wear: above the range", sentWear(0.81, range), null);
check("sent wear: not a number", [sentWear("0.2", range), sentWear(Number.NaN, range)], [null, null]);
check("sent wear: a skin without wear", sentWear(0.2, { wear_min: null, wear_max: null }), null);
check("catalog: most finishes have a wear range", list.filter((r) => r.wear_min != null && r.wear_max != null).length > 1000, true);

// The real weapon cases.
const boxes = caseContainers();
const rawBoxes = getWeaponCases();
check("containers: the 42 real weapon cases", boxes.length, 42);
check(
  "containers: no packages or terminals",
  boxes.filter((b) => /Package|Terminal/.test(b.name) || [4882, 5176, 5181].includes(b.id)).map((b) => b.name),
  [],
);
check("containers: the newest cases are in", ["Fever Case", "Gallery Case", "Kilowatt Case"].every((n) => boxes.some((b) => b.name === n)), true);
check(
  "containers: contents are Mil-Spec or better",
  boxes.flatMap((b) => b.content_ids).filter((id) => !["#4b69ff", "#8847ff", "#d32ce6", "#eb4b4b"].includes(byId.get(id)!.rarity_color ?? "")).length,
  0,
);
check("containers: ids are unique def indexes", new Set(boxes.map((b) => b.id)).size === boxes.length && boxes.every((b) => Number.isInteger(b.id) && b.id > 0), true);
check("containers: names carry no type prefix", boxes.filter((b) => !b.name || b.name.startsWith("Container")).map((b) => b.name), []);
check("containers: images are paths on this host", boxes.filter((b) => !b.image?.startsWith("/")).map((b) => b.name), []);
check("containers: newest first, the first CS:GO Weapon Case last", boxes[boxes.length - 1].id, 4001);
check("containers: the first one is named", boxes[boxes.length - 1].name, "CS:GO Weapon Case");
check(
  "containers: every id is a catalog row",
  boxes.flatMap((b) => [...b.content_ids, ...b.special_ids]).filter((id) => !byId.has(id)),
  [],
);
check("containers: contents are weapons", boxes.flatMap((b) => b.content_ids).filter((id) => byId.get(id)!.kind !== "weapon").length, 0);
check("containers: specials are knives or gloves", boxes.flatMap((b) => b.special_ids).filter((id) => byId.get(id)!.kind === "weapon").length, 0);
check("containers: no case over the plugin's 100 skins", boxes.filter((b) => b.content_ids.length + b.special_ids.length > 100).map((b) => b.name), []);
check("containers: every case keeps its contents", boxes.filter((b) => b.content_ids.length < 2).map((b) => b.name), []);
check(
  "containers: only ids missing from the catalog are dropped",
  boxes.every((b, i) => b.content_ids.length === new Set(rawBoxes[i].contentIds.filter((id) => byId.has(id))).size),
  true,
);
check("containers: cached", caseContainers() === boxes, true);

// Preset rules that do not need the database.
check("rule: Cases can't be renamed", typeof casesPresetRefusal("cases", "rename"), "string");
check("rule: Cases can't be deleted", typeof casesPresetRefusal("cases", "delete"), "string");
check("rule: a normal preset can be renamed", casesPresetRefusal("normal", "rename"), null);
check("rule: a normal preset can be deleted", casesPresetRefusal("normal", "delete"), null);
check("rule: case item into Cases", casesEquipRefusal(true, "case"), null);
check("rule: crafted item into Cases", casesEquipRefusal(true, "crafted"), CASES_ONLY_ERROR);
check("rule: vanilla default into Cases", casesEquipRefusal(true, null), CASES_ONLY_ERROR);
{
  const caseSide = { slot: "r3", item_instance_id: "12" };
  const defaultSide = { slot: "r2", item_id: 7 };
  check("swap in Cases with an empty position: a move", splitSwap(true, [caseSide, defaultSide]), {
    clear: ["r2"],
    equip: [caseSide],
  });
  check("swap in Cases of two case skins: both written", splitSwap(true, [caseSide, { slot: "r2", item_instance_id: 9 }]).clear, []);
  check("swap in a normal preset: unchanged", splitSwap(false, [caseSide, defaultSide]), { clear: [], equip: [caseSide, defaultSide] });
}
check("rule: anything into a normal preset", [casesEquipRefusal(false, "crafted"), casesEquipRefusal(false, null), casesEquipRefusal(false, "case")], [null, null, null]);

// The routes, with a pool that must never be touched on these paths.
const untouchable = new Proxy({}, { get: () => { throw new Error("the pool was used"); } }) as unknown as Pool;
async function routes(keySha256: string | undefined) {
  const app = Fastify();
  registerCasesRoutes(app, { pool: untouchable, keySha256: () => keySha256 });
  await app.ready();
  return app;
}
const off = await routes(undefined);
for (const [method, url] of [["GET", "/internal/cases/catalog"], ["GET", "/internal/cases/containers"], ["POST", "/internal/cases/grant"], ["POST", "/internal/cases/remove"], ["GET", "/internal/cases/items/76561198000000001"]] as const) {
  const res = await off.inject({ method, url, headers: { "x-plugin-key": KEY }, payload: method === "POST" ? {} : undefined });
  check(`no key configured: ${method} ${url} is 401`, res.statusCode, 401);
}
await off.close();

const on = await routes(HASH);
check("wrong key: 401", (await on.inject({ method: "GET", url: "/internal/cases/catalog", headers: { "x-plugin-key": "nope" } })).statusCode, 401);
check("no key header: 401", (await on.inject({ method: "GET", url: "/internal/cases/catalog" })).statusCode, 401);
check(
  "through a proxy: 404 even with the key",
  (await on.inject({ method: "GET", url: "/internal/cases/catalog", headers: { "x-plugin-key": KEY, "x-forwarded-for": "1.2.3.4" } })).statusCode,
  404,
);
const cat = await on.inject({ method: "GET", url: "/internal/cases/catalog", headers: { "x-plugin-key": KEY } });
check("catalog: 200", cat.statusCode, 200);
const body = cat.json() as Array<Record<string, unknown>>;
check("catalog: a plain array of every skin", Array.isArray(body) && body.length === list.length, true);
check(
  "catalog: row fields",
  Object.keys(body[0]).sort(),
  ["alt_name", "collection", "def_index", "id", "image", "kind", "name", "paint_index", "rarity_color", "slot", "teams", "wear_max", "wear_min"],
);
const cont = await on.inject({ method: "GET", url: "/internal/cases/containers", headers: { "x-plugin-key": KEY } });
check("containers: 200", cont.statusCode, 200);
const contBody = cont.json() as Array<Record<string, unknown>>;
check("containers: a plain array of every case", Array.isArray(contBody) && contBody.length === boxes.length, true);
check("containers: row fields", Object.keys(contBody[0]).sort(), ["content_ids", "id", "image", "name", "special_ids"]);
check("containers: wrong key is 401", (await on.inject({ method: "GET", url: "/internal/cases/containers", headers: { "x-plugin-key": "nope" } })).statusCode, 401);
check(
  "containers: through a proxy is 404",
  (await on.inject({ method: "GET", url: "/internal/cases/containers", headers: { "x-plugin-key": KEY, via: "1.1 edge" } })).statusCode,
  404,
);
const bad = (url: string, payload: unknown) => on.inject({ method: "POST", url, headers: { "x-plugin-key": KEY }, payload: payload as object });
check("grant: no body fields is 400", (await bad("/internal/cases/grant", {})).statusCode, 400);
check("grant: bad steam id is 400", (await bad("/internal/cases/grant", { steam_id: "1", catalog_id: list[0].id, ref: "r1" })).statusCode, 400);
check("grant: bad ref is 400", (await bad("/internal/cases/grant", { steam_id: "76561198000000001", catalog_id: list[0].id, ref: "a b" })).statusCode, 400);
check("grant: numeric steam id is 400", (await bad("/internal/cases/grant", { steam_id: 76561198000000001, catalog_id: list[0].id, ref: "r1" })).statusCode, 400);
check("remove: numeric steam id is 400", (await bad("/internal/cases/remove", { steam_id: 76561198000000001, instance_id: "1", ref: "r1" })).statusCode, 400);
check("remove: bad instance id is 400", (await bad("/internal/cases/remove", { steam_id: "76561198000000001", instance_id: "x", ref: "r1" })).statusCode, 400);
check(
  "items: bad steam id is 400",
  (await on.inject({ method: "GET", url: "/internal/cases/items/abc", headers: { "x-plugin-key": KEY } })).statusCode,
  400,
);
await on.close();

// Deploy wiring: the public frontend never forwards /internal, and the key is optional.
const repoFile = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const nginx = repoFile("nginx.conf");
const block = nginx.indexOf("location ^~ /internal/");
check("nginx: /internal/ has its own block", block > 0, true);
check("nginx: that block answers 404", /location \^~ \/internal\/ \{\s*return 404;\s*\}/.test(nginx), true);
const backendDeploy = repoFile("k8s/base/deployment.yaml");
check(
  "deployment: the key hash is an optional secret",
  /- name: CASES_PLUGIN_KEY_SHA256\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: inventory-secrets\n\s+key: CASES_PLUGIN_KEY_SHA256\n\s+optional: true/.test(backendDeploy),
  true,
);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall cases checks pass");
