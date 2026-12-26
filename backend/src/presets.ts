import type { Pool, PoolClient } from "pg";

/**
 * Anything that can run a query: the pool itself, or one pooled client inside
 * a transaction. The helpers take it so the same code can mint a preset
 * standalone or as part of a caller's transaction, where a write that escaped
 * to the pool would be a row that survives the rollback.
 */
export type Queryable = Pool | PoolClient;

/**
 * The id of the preset whose slots are currently in inventory.loadout, minting
 * it if this player has never had one.
 *
 * Every player needs exactly one from the moment they equip anything, and the
 * boot-time backfill in schema.sql can only cover the players who had a loadout
 * when it ran. This is the other half: a player who signs in for the first time
 * after that gets theirs here, on whichever preset route they touch first.
 */
export async function ensureActivePreset(steamId: string, q: Queryable): Promise<string> {
  const read = async () => {
    const { rows } = await q.query<{ id: string }>(
      `SELECT id FROM inventory.loadout_presets WHERE steam_id = $1 AND active`,
      [steamId],
    );
    return rows.length ? String(rows[0].id) : null;
  };
  const existing = await read();
  if (existing) return existing;
  // The conflict target names the partial index's predicate, so this is the
  // unique "one active per player" index and not a full-table one. DO NOTHING
  // rather than an error because two first-ever page loads in two tabs is a
  // real race, and losing it is not a failure: it means somebody else already
  // made the row we were about to.
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO inventory.loadout_presets (steam_id, name, active)
     VALUES ($1, 'Loadout 1', true)
     ON CONFLICT (steam_id) WHERE active DO NOTHING
     RETURNING id`,
    [steamId],
  );
  if (rows.length) return String(rows[0].id);
  // Losing the race means somebody else committed the row, so the re-read finds
  // it. Throw rather than cast a null away: every caller feeds this id straight
  // into `WHERE preset_id = $1`, where a null matches nothing and silently
  // parks nothing and loads nothing.
  const minted = await read();
  if (!minted) throw new Error(`No active preset for ${steamId} after minting one.`);
  return minted;
}

// ---- The Cases preset --------------------------------------------------------
// Made by the first grant from a cases plugin (cases.ts). It sits outside the
// preset limit, keeps its name, can't be deleted and holds only case-won items.

export const CASES_ONLY_ERROR = "Only skins won from cases fit the Cases loadout.";

/** Why a rename or delete of this preset is refused, or null when it is allowed. */
export function casesPresetRefusal(kind: string, action: "rename" | "delete"): string | null {
  if (kind !== "cases") return null;
  return action === "rename" ? "The Cases loadout can't be renamed." : "The Cases loadout can't be deleted.";
}

/** Why an equip is refused while the Cases preset is worn. `origin` null = a vanilla default. */
export function casesEquipRefusal(casesLive: boolean, origin: string | null): string | null {
  return casesLive && origin !== "case" ? CASES_ONLY_ERROR : null;
}

/**
 * Splits the two halves of a loadout swap into slots to clear and equips to
 * write. In Cases a position without a case skin is empty, so the half that
 * would carry a vanilla default clears its target and the swap becomes a move.
 */
export function splitSwap<S extends { slot: string; item_instance_id?: unknown }>(
  casesLive: boolean,
  sides: S[],
): { clear: string[]; equip: S[] } {
  if (!casesLive) return { clear: [], equip: sides };
  const empty = (s: S) => s.item_instance_id == null || s.item_instance_id === "";
  return { clear: sides.filter(empty).map((s) => s.slot), equip: sides.filter((s) => !empty(s)) };
}

/** Is the player wearing their Cases preset right now? */
export async function wearingCasesPreset(steamId: string, q: Queryable): Promise<boolean> {
  const { rows } = await q.query(
    `SELECT 1 FROM inventory.loadout_presets WHERE steam_id = $1 AND active AND kind = 'cases'`,
    [steamId],
  );
  return rows.length > 0;
}

/** Presets that count toward the limit: every one but the Cases preset. */
export async function countedPresets(steamId: string, q: Queryable): Promise<number> {
  const { rows } = await q.query<{ n: string }>(
    `SELECT count(*) AS n FROM inventory.loadout_presets WHERE steam_id = $1 AND kind <> 'cases'`,
    [steamId],
  );
  return Number(rows[0].n);
}

// The filled-slot count is per preset and comes from two different places for
// the same reason the whole feature does: the active one's slots are the live
// loadout, everyone else's are parked.
//
// The Cases preset is listed only while it is worn or the player still holds a
// case-won item, so a player who never won anything never sees it.
const PRESET_LIST_SQL = `
  SELECT p.id, p.name, p.active, (p.kind = 'cases') AS cases,
         (CASE WHEN p.active
               THEN (SELECT count(*) FROM inventory.loadout l WHERE l.steam_id = p.steam_id)
               ELSE (SELECT count(*) FROM inventory.loadout_preset_slots s WHERE s.preset_id = p.id)
          END)::int AS slots
    FROM inventory.loadout_presets p
   WHERE p.steam_id = $1
     AND (p.kind <> 'cases' OR p.active OR EXISTS (
       SELECT 1 FROM inventory.owned_items i WHERE i.steam_id = p.steam_id AND i.origin = 'case'))
   ORDER BY p.created_at, p.id`;

// Deliberately nothing more per preset (no art, no per-side counts): the deck
// reads each parked build's ROWS through /api/loadout/:steamId?preset= and
// derives those itself, the same way it does for the one on screen.
export type PresetRow = { id: string; name: string; active: boolean; cases: boolean; slots: number };
export async function listPresets(steamId: string, q: Queryable): Promise<PresetRow[]> {
  return (await q.query<PresetRow>(PRESET_LIST_SQL, [steamId])).rows.map((r) => ({ ...r, id: String(r.id) }));
}

/**
 * Make `presetId` the live one. MUST be called inside a transaction.
 *
 * Between parking the current rows and loading the new ones the player has NO
 * loadout at all, and a game server polling /api/equipped/v5 in that window
 * would build them a vanilla rack and never re-evaluate it (the plugin skins
 * weapons in a GiveNamedItem detour at creation; nothing revisits a weapon that
 * already exists). Inside a transaction that window is invisible to every other
 * reader; outside one it is a real, if narrow, way to spawn someone skinless.
 *
 * Returns false when the preset was already active, so callers can skip the
 * "switched" notification without a second query.
 */
export async function activatePreset(
  client: PoolClient,
  steamId: string,
  presetId: string,
): Promise<boolean> {
  await ensureActivePreset(steamId, client);
  // Serialises two activations for the same player, and the ORDER here is the
  // whole point: the lock has to come first and the "which one is live" read
  // second. Reading first and then locking the row that read named is no
  // serialisation at all: the loser blocks, wakes holding the id of a preset
  // that is no longer active, and parks the winner's freshly swapped-in build
  // under it while deleting what the winner parked. Two clicks on the SAME
  // preset were the worst of it: the loser emptied inventory.loadout, loaded it
  // back from rows the winner had already deleted, and committed a player with
  // no loadout at all. The final `SET active = true` was a no-op on an
  // already-active row, so the unique index never objected.
  //
  // Every preset the player owns, in id order: `FOR UPDATE` on a predicate that
  // an activation itself changes (`WHERE active`) re-checks the predicate after
  // it unblocks and returns nothing, so the lock is taken on something stable.
  // The consistent order is what keeps two players' worth of rows deadlock-free.
  const { rows: locked } = await client.query<{ id: string; active: boolean; kind: string }>(
    `SELECT id, active, kind FROM inventory.loadout_presets WHERE steam_id = $1 ORDER BY id FOR UPDATE`,
    [steamId],
  );
  const fromRow = locked.find((r) => r.active);
  if (!fromRow) throw new Error(`No active preset for ${steamId} while activating ${presetId}.`);
  const fromId = String(fromRow.id);
  if (fromId === presetId) return false;

  // Park what is live now under the preset that owns it. The DELETE first
  // because a preset that was active carries no parked rows, but one that was
  // half-parked by an interrupted earlier attempt might.
  await client.query(`DELETE FROM inventory.loadout_preset_slots WHERE preset_id = $1`, [fromId]);
  // Leaving the Cases preset parks only case items. An equip that raced the
  // switch into Cases can leave another item live, and parking it would trip
  // guard_cases_slots and fail every later switch away.
  await client.query(
    `INSERT INTO inventory.loadout_preset_slots
       (preset_id, team, slot, item_id, item_instance_id, wear, seed, stattrak, nametag, updated_at)
     SELECT $1, l.team, l.slot, l.item_id, l.item_instance_id, l.wear, l.seed, l.stattrak, l.nametag, l.updated_at
       FROM inventory.loadout l
      WHERE l.steam_id = $2
        AND (NOT $3 OR EXISTS (SELECT 1 FROM inventory.owned_items i
                                WHERE i.id = l.item_instance_id AND i.origin = 'case'))`,
    [fromId, steamId, fromRow.kind === "cases"],
  );
  // Clear the old flag BEFORE setting the new one: loadout_presets_active_idx
  // is a unique partial index, and the other order trips it every single time.
  await client.query(
    `UPDATE inventory.loadout_presets SET active = false, updated_at = now() WHERE id = $1`,
    [fromId],
  );

  await client.query(`DELETE FROM inventory.loadout WHERE steam_id = $1`, [steamId]);
  await client.query(
    `INSERT INTO inventory.loadout
       (steam_id, team, slot, item_id, item_instance_id, wear, seed, stattrak, nametag, updated_at)
     SELECT $1, team, slot, item_id, item_instance_id, wear, seed, stattrak, nametag, updated_at
       FROM inventory.loadout_preset_slots WHERE preset_id = $2`,
    [steamId, presetId],
  );
  // The rows live in exactly ONE of the two tables, never both. A copy left
  // behind here would be a second source of truth that every subsequent equip
  // silently diverges from, and switching away and back would hand the player
  // their loadout as it was at this moment instead of as they left it.
  await client.query(`DELETE FROM inventory.loadout_preset_slots WHERE preset_id = $1`, [presetId]);
  await client.query(
    `UPDATE inventory.loadout_presets SET active = true, updated_at = now() WHERE id = $1`,
    [presetId],
  );
  return true;
}
