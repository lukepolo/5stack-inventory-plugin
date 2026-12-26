// Grant, remove and the Cases preset against a real Postgres. Applies
// schema.sql, so point it at a THROWAWAY database.
//
// Run: (cd backend && npm ci)
//      DATABASE_URL=postgres://... node --experimental-strip-types tools/cases-db-check.ts
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import type { Pool as PgPool } from "pg";
import { caseCatalog, grantCaseItem, listCaseItems, removeCaseItem, type Rng } from "../backend/src/cases.ts";
import { activatePreset, countedPresets, listPresets, wearingCasesPreset } from "../backend/src/presets.ts";

const pg = createRequire(new URL("../backend/package.json", import.meta.url))("pg") as typeof import("pg");

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  if (isDeepStrictEqual(got, want)) {
    console.log(`ok   ${label}`);
    return;
  }
  console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  failures++;
}
async function refused(label: string, fn: () => Promise<unknown>, code = "42501") {
  try {
    await fn();
    check(label, "no error", code);
  } catch (e) {
    check(label, (e as { code?: string }).code, code);
  }
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set (use a throwaway database)");
  process.exit(1);
}
const pool: PgPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const schema = readFileSync(new URL("../backend/src/schema.sql", import.meta.url), "utf8");

const A = "76561198000000001";
const B = "76561198000000002";
const C = "76561198000000003";
const D = "76561198000000004";
const fixed: Rng = { wear: (min) => min, seed: (min) => min };

const { list } = caseCatalog();
const ak = list.find((r) => r.model === "ak47" && r.teams.includes("T"))!;
const ak2 = list.find((r) => r.model === "ak47" && r.id !== ak.id)!;
const knife = list.find((r) => r.kind === "knife" && r.wear_min != null)!;
const deagle = list.find((r) => r.model === "deagle")!;

const presetsOf = async (steamId: string) =>
  (
    await pool.query<{ id: string; name: string; active: boolean; kind: string }>(
      `SELECT id, name, active, kind FROM inventory.loadout_presets WHERE steam_id = $1 ORDER BY id`,
      [steamId],
    )
  ).rows;
const casesId = async (steamId: string) => (await presetsOf(steamId)).find((p) => p.kind === "cases")!.id;
const parked = async (presetId: string) =>
  (
    await pool.query<{ team: string; slot: string; item_instance_id: string }>(
      `SELECT team, slot, item_instance_id::text FROM inventory.loadout_preset_slots WHERE preset_id = $1 ORDER BY team, slot`,
      [presetId],
    )
  ).rows;
const live = async (steamId: string) =>
  (
    await pool.query<{ team: string; slot: string; item_instance_id: string }>(
      `SELECT team, slot, item_instance_id::text FROM inventory.loadout WHERE steam_id = $1 ORDER BY team, slot`,
      [steamId],
    )
  ).rows;
async function craft(steamId: string, itemId: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO inventory.owned_items (steam_id, item_id, stattrak) VALUES ($1, $2, true) RETURNING id::text`,
    [steamId, itemId],
  );
  return rows[0].id;
}
async function wear(steamId: string, presetId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await activatePreset(client, steamId, presetId);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

try {
  await pool.query(schema);
  await pool.query(schema);
  console.log("ok   schema.sql applies twice");
  await pool.query(
    `TRUNCATE inventory.owned_items, inventory.loadout, inventory.loadout_presets, inventory.loadout_preset_slots, inventory.case_ops CASCADE`,
  );

  // No grant yet: inventory as before.
  const crafted = await craft(A, ak.id);
  await pool.query(
    `INSERT INTO inventory.loadout (steam_id, team, slot, item_instance_id, updated_at) VALUES ($1, 'T', 'r2', $2, now())`,
    [A, crafted],
  );
  check("no grant: no Cases preset", (await presetsOf(A)).filter((p) => p.kind === "cases").length, 0);

  // First grant: makes the Cases preset, parked, and fills the slot there.
  const g1 = await grantCaseItem(pool, { steam_id: A, catalog_id: ak.id, ref: "grant:1" }, fixed);
  check("grant: 200", g1.status, 200);
  check("grant: not a replay", g1.body.replay, false);
  check("grant: the slot", g1.body.slot, "r2");
  check("grant: wear from the skin's range", g1.body.wear, Math.fround(ak.wear_min));
  const inst1 = String(g1.body.instance_id);
  const presetsA = await presetsOf(A);
  check("grant: an ordinary preset was minted first", presetsA.map((p) => [p.name, p.active, p.kind]), [
    ["Loadout 1", true, "normal"],
    ["Cases", false, "cases"],
  ]);
  check(
    "grant: into the parked Cases preset on each of the skin's sides",
    await parked(await casesId(A)),
    ak.teams.map((t) => ({ team: t, slot: "r2", item_instance_id: inst1 })),
  );
  check("grant: the live loadout is untouched", await live(A), [{ team: "T", slot: "r2", item_instance_id: crafted }]);
  check(
    "grant: the item is case-won and plain",
    (await pool.query(`SELECT origin, stattrak, nametag, stickers FROM inventory.owned_items WHERE id = $1`, [inst1])).rows[0],
    { origin: "case", stattrak: false, nametag: null, stickers: null },
  );

  // Where it was won, when the cases plugin says so.
  const sourceOf = async (id: unknown) =>
    (await pool.query(`SELECT case_source FROM inventory.owned_items WHERE id = $1`, [id])).rows[0].case_source;
  check("grant: no source sent, none stored", await sourceOf(inst1), null);
  const SRC = "76561198000000009";
  for (const source of ["open", "battle", "upgrade", "daily", "reward"]) {
    const g = await grantCaseItem(pool, { steam_id: SRC, catalog_id: ak.id, ref: `grant:src:${source}`, source }, fixed);
    check(`grant: source ${source} is stored`, await sourceOf(g.body.instance_id), source);
  }
  const odd = await grantCaseItem(pool, { steam_id: SRC, catalog_id: ak.id, ref: "grant:src:odd", source: "lottery" }, fixed);
  check("grant: an unknown source still grants, unnamed", [odd.status, await sourceOf(odd.body.instance_id)], [200, null]);
  await refused("guard: a stored source cannot be changed", () =>
    pool.query(`UPDATE inventory.owned_items SET case_source = 'open' WHERE steam_id = $1 AND case_source = 'upgrade'`, [SRC]),
  );

  // Idempotency.
  const again = await grantCaseItem(pool, { steam_id: A, catalog_id: ak.id, ref: "grant:1" }, fixed);
  check("grant replay: same instance, replay true", again.body, { instance_id: Number(inst1), replay: true });
  check(
    "grant replay: nothing new minted",
    Number((await pool.query(`SELECT count(*) FROM inventory.owned_items WHERE steam_id = $1 AND origin = 'case'`, [A])).rows[0].count),
    1,
  );
  check("grant replay: other player is a ref conflict", (await grantCaseItem(pool, { steam_id: B, catalog_id: ak.id, ref: "grant:1" })).status, 409);
  check("grant replay: other skin is a ref conflict", (await grantCaseItem(pool, { steam_id: A, catalog_id: knife.id, ref: "grant:1" })).body.error, "ref_conflict");
  const sent = await grantCaseItem(pool, { steam_id: D, catalog_id: ak.id, ref: "grant:wear", wear: ak.wear_max }, fixed);
  check("grant: the wear the cases plugin sent", sent.body.wear, Math.fround(ak.wear_max!));
  check(
    "grant: that wear is stored",
    Math.fround(Number((await pool.query(`SELECT wear FROM inventory.owned_items WHERE id = $1`, [sent.body.instance_id])).rows[0].wear)),
    Math.fround(ak.wear_max!),
  );
  check(
    "grant: a wear outside the range is refused",
    (await grantCaseItem(pool, { steam_id: D, catalog_id: ak.id, ref: "grant:wear2", wear: 1.5 })).body.error,
    "bad_wear",
  );
  check("grant: unknown catalog id", (await grantCaseItem(pool, { steam_id: A, catalog_id: -5, ref: "grant:x" })).body.error, "unknown_catalog_id");

  const parallel = await Promise.all(
    [1, 2, 3, 4].map(() => grantCaseItem(pool, { steam_id: C, catalog_id: deagle.id, ref: "grant:par" })),
  );
  check("grant in parallel: all 200", parallel.map((r) => r.status), [200, 200, 200, 200]);
  check("grant in parallel: one instance", new Set(parallel.map((r) => r.body.instance_id)).size, 1);
  check("grant in parallel: one replay false", parallel.filter((r) => r.body.replay === false).length, 1);
  check("grant in parallel: one Cases preset", (await presetsOf(C)).filter((p) => p.kind === "cases").length, 1);
  const twoFirst = await Promise.all([
    grantCaseItem(pool, { steam_id: B, catalog_id: deagle.id, ref: "grant:b1" }),
    grantCaseItem(pool, { steam_id: B, catalog_id: knife.id, ref: "grant:b2" }),
  ]);
  check("two first grants at once: both land", twoFirst.map((r) => r.status), [200, 200]);
  check("two first grants at once: one Cases preset", (await presetsOf(B)).filter((p) => p.kind === "cases").length, 1);

  // A second AK replaces the first in the Cases slot; the first stays owned.
  const g2 = await grantCaseItem(pool, { steam_id: A, catalog_id: ak2.id, ref: "grant:2" }, fixed);
  const inst2 = String(g2.body.instance_id);
  check(
    "second grant: replaces what sat in that slot",
    (await parked(await casesId(A))).filter((r) => r.slot === "r2").map((r) => r.item_instance_id),
    ak2.teams.map(() => inst2),
  );

  // Wearing Cases: a grant goes straight into the live loadout.
  await wear(A, await casesId(A));
  check("wearing Cases: detected", await wearingCasesPreset(A, pool), true);
  const g3 = await grantCaseItem(pool, { steam_id: A, catalog_id: knife.id, ref: "grant:3" }, fixed);
  const inst3 = String(g3.body.instance_id);
  check(
    "grant while wearing Cases: into the live loadout",
    (await live(A)).filter((r) => r.slot === "knife").map((r) => [r.team, r.item_instance_id]),
    knife.teams.map((t) => [t, inst3]).sort(),
  );

  // The Cases loadout takes only case-won items, live and parked.
  await refused("Cases live: a crafted item is refused", () =>
    pool.query(`UPDATE inventory.loadout SET item_instance_id = $2 WHERE steam_id = $1 AND team = 'T' AND slot = 'r2'`, [A, crafted]),
  );
  await refused("Cases live: a vanilla default is refused", () =>
    pool.query(`INSERT INTO inventory.loadout (steam_id, team, slot, item_id, updated_at) VALUES ($1, 'CT', 'p1', 1, now())`, [A]),
  );
  const foreign = String((await grantCaseItem(pool, { steam_id: B, catalog_id: ak.id, ref: "grant:b3" })).body.instance_id);
  await refused("Cases live: another player's case item is refused", () =>
    pool.query(`UPDATE inventory.loadout SET item_instance_id = $2 WHERE steam_id = $1 AND team = 'T' AND slot = 'r2'`, [A, foreign]),
  );
  const firstA = (await presetsOf(A)).find((p) => p.kind === "normal")!.id;
  const casesA = await casesId(A);
  // A stray row, as an equip racing the switch into Cases could leave.
  const raw = await pool.connect();
  try {
    await raw.query("SET session_replication_role = replica");
    await raw.query(
      `INSERT INTO inventory.loadout (steam_id, team, slot, item_instance_id, updated_at) VALUES ($1, 'CT', 'p3', $2, now())`,
      [A, crafted],
    );
  } finally {
    await raw.query("RESET session_replication_role");
    raw.release();
  }
  await wear(A, firstA);
  check("switching away from Cases parks its slots", (await parked(await casesId(A))).length > 0, true);
  check("a stray non-case row is dropped, not parked", (await parked(casesA)).some((r) => r.slot === "p3"), false);
  await refused("Cases parked: a crafted item is refused", () =>
    pool.query(
      `INSERT INTO inventory.loadout_preset_slots (preset_id, team, slot, item_instance_id, updated_at) VALUES ($1, 'CT', 'p2', $2, now())`,
      [casesA, crafted],
    ),
  );
  await pool.query(
    `INSERT INTO inventory.loadout (steam_id, team, slot, item_instance_id, updated_at) VALUES ($1, 'CT', 'r2', $2, now())
     ON CONFLICT (steam_id, team, slot) DO UPDATE SET item_instance_id = EXCLUDED.item_instance_id`,
    [A, inst2],
  );
  console.log("ok   a case item still fits an ordinary preset");

  // Case items are read-only.
  await refused("guard: no case item without the grant", () =>
    pool.query(`INSERT INTO inventory.owned_items (steam_id, item_id, origin) VALUES ($1, $2, 'case')`, [A, ak.id]),
  );
  await refused("guard: no StatTrak", () => pool.query(`UPDATE inventory.owned_items SET stattrak = true WHERE id = $1`, [inst1]));
  await refused("guard: no nametag", () => pool.query(`UPDATE inventory.owned_items SET nametag = 'x' WHERE id = $1`, [inst1]));
  await refused("guard: no stickers", () => pool.query(`UPDATE inventory.owned_items SET stickers = '[1]'::jsonb WHERE id = $1`, [inst1]));
  await refused("guard: no new wear", () => pool.query(`UPDATE inventory.owned_items SET wear = 0.99 WHERE id = $1`, [inst1]));
  await refused("guard: no relabel as crafted", () => pool.query(`UPDATE inventory.owned_items SET origin = 'crafted' WHERE id = $1`, [inst1]));
  await refused("guard: a crafted item can't become a case item", () =>
    pool.query(`UPDATE inventory.owned_items SET origin = 'case' WHERE id = $1`, [crafted]),
  );
  await pool.query(`UPDATE inventory.owned_items SET stattrak_count = stattrak_count + 1 WHERE id = $1`, [inst1]);
  await pool.query(`UPDATE inventory.owned_items SET seed = NULL WHERE id = $1`, [inst1]);
  console.log("ok   guard: the kill counter and the boot repair still pass");

  // Listing.
  const items = await listCaseItems(pool, A);
  check("items: every held case item", (items.body.items as Array<{ instance_id: number }>).map((i) => String(i.instance_id)), [inst1, inst2, inst3]);

  // Remove.
  check("remove: a crafted item is 404", (await removeCaseItem(pool, { steam_id: A, instance_id: crafted, ref: "rm:x" })).status, 404);
  check("remove: someone else's case item is 404", (await removeCaseItem(pool, { steam_id: A, instance_id: foreign, ref: "rm:y" })).status, 404);
  check("remove: an id that does not exist is 404", (await removeCaseItem(pool, { steam_id: A, instance_id: "999999999", ref: "rm:z" })).status, 404);
  check("remove: a 404 leaves no op behind", (await pool.query(`SELECT 1 FROM inventory.case_ops WHERE op = 'remove' AND ref = 'rm:x'`)).rows.length, 0);
  const r1 = await removeCaseItem(pool, { steam_id: A, instance_id: inst2, ref: "rm:1" });
  check("remove: 200", r1.body, { ok: true, instance_id: Number(inst2), replay: false });
  check("remove: gone", (await pool.query(`SELECT 1 FROM inventory.owned_items WHERE id = $1`, [inst2])).rows.length, 0);
  check("remove: the Cases slot is left empty", (await parked(await casesId(A))).filter((r) => r.item_instance_id === inst2), []);
  check("remove: and the ordinary preset slot too", (await live(A)).filter((r) => r.item_instance_id === inst2), []);
  check("remove replay: same answer", (await removeCaseItem(pool, { steam_id: A, instance_id: inst2, ref: "rm:1" })).body.replay, true);
  check("remove replay: a zero-padded id is the same id", (await removeCaseItem(pool, { steam_id: A, instance_id: `00${inst2}`, ref: "rm:1" })).body, {
    ok: true,
    instance_id: Number(inst2),
    replay: true,
  });
  check("remove replay: a numeric id too", (await removeCaseItem(pool, { steam_id: A, instance_id: Number(inst2), ref: "rm:1" })).body.replay, true);
  check("remove replay: another item under the same ref is a conflict", (await removeCaseItem(pool, { steam_id: A, instance_id: inst1, ref: "rm:1" })).status, 409);
  check("remove: the same item under a new ref is 404", (await removeCaseItem(pool, { steam_id: A, instance_id: inst2, ref: "rm:2" })).status, 404);

  // The preset list and the limit.
  check("list: Cases shows while the player holds case items", (await listPresets(A, pool)).map((p) => [p.name, p.cases]), [
    ["Loadout 1", false],
    ["Cases", true],
  ]);
  check("limit: Cases is not counted", await countedPresets(A, pool), 1);
  await removeCaseItem(pool, { steam_id: A, instance_id: inst1, ref: "rm:3" });
  await removeCaseItem(pool, { steam_id: A, instance_id: inst3, ref: "rm:4" });
  check("list: Cases hidden once nothing case-won is held", (await listPresets(A, pool)).map((p) => p.name), ["Loadout 1"]);
  check("list: but kept while it is worn", await (async () => {
    await wear(C, await casesId(C));
    await removeCaseItem(pool, { steam_id: C, instance_id: String(parallel[0].body.instance_id), ref: "rm:c" });
    return (await listPresets(C, pool)).map((p) => [p.name, p.active]);
  })(), [
    ["Loadout 1", false],
    ["Cases", true],
  ]);
  await refused("one Cases preset per player", () =>
    pool.query(`INSERT INTO inventory.loadout_presets (steam_id, name, active, kind) VALUES ($1, 'x', false, 'cases')`, [A]),
  "23505");
} finally {
  await pool.end();
}

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall cases database checks pass");
