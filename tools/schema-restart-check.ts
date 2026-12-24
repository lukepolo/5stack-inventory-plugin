// Applies schema.sql the way every backend start does, against a real Postgres
// (DATABASE_URL, an EMPTY database), and checks that another start gives nobody
// new items: neither for a souvenir crafted here, nor for one crafted in the
// panel's built-in inventory before going back to this plugin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pg = createRequire(new URL("../backend/package.json", import.meta.url))("pg");
const schema = readFileSync(new URL("../backend/src/schema.sql", import.meta.url), "utf8");
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const db = new pg.Client({ connectionString: url });

await db.connect();
const { rows: existing } = await db.query(`SELECT to_regclass('inventory.owned_items') AS t`);
assert.equal(existing[0].t, null, "refusing to run: this database already has an inventory");
await db.query(schema);

const add = async (stickers: unknown, souvenir: boolean) =>
  (
    await db.query(
      `INSERT INTO inventory.owned_items (steam_id, item_id, stickers, souvenir) VALUES (76561190000000001, 7, $1, $2) RETURNING id`,
      [JSON.stringify(stickers), souvenir],
    )
  ).rows[0].id as string;
const stickersOf = async (id: string) =>
  (await db.query(`SELECT stickers FROM inventory.owned_items WHERE id = $1`, [id])).rows[0].stickers;
const count = async () => Number((await db.query(`SELECT count(*) AS n FROM inventory.owned_items`)).rows[0].n);

// What linkAttachments stores for a souvenir: the event's stickers, owned by nobody.
const eventStickers = [100, 101, 102, 103].map((id) => ({ id, inst: null }));
const souvenir = await add(eventStickers, true);
const unlinked = await add([{ id: 200, w: 0.25 }, null], false);

for (const start of ["the next start", "the one after"]) {
  await db.query(schema);
  assert.equal(await count(), 3, `${start}: only the unlinked sticker became an item, not the souvenir's four`);
  assert.deepEqual(await stickersOf(souvenir), eventStickers, `${start}: the souvenir keeps its event stickers`);
  assert.equal(typeof (await stickersOf(unlinked))[0].inst, "number", `${start}: an unlinked sticker is an owned one`);
}

await db.end();
console.log("schema restart: a souvenir's stickers stay on it, and nobody gets copies");
