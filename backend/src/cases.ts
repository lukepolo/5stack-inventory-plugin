import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { getCaseCatalog, getItem, getWeaponCases, type CaseCatalogRow } from "./catalog.ts";
import { GRID_DEFAULTS, type GridTeam } from "./loadoutGrid.ts";
import { ensureActivePreset } from "./presets.ts";

// Internal endpoints for an optional cases plugin: it grants and removes
// case-won skins (origin 'case') and reads the skins a case may hold. Nothing
// here runs unless CASES_PLUGIN_KEY_SHA256 is set and the caller presents the
// matching key, and the public ingress only routes /api, so these are reached
// from inside the cluster only.

export const CASES_PRESET_NAME = "Cases";

/** Constant-time check of the caller's key against the sha256 hex from env. */
export function pluginKeyMatches(given: unknown, expectedSha256Hex: string | undefined): boolean {
  const hex = expectedSha256Hex?.trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(hex) || typeof given !== "string" || !given) {
    return false;
  }
  return timingSafeEqual(createHash("sha256").update(given).digest(), Buffer.from(hex, "hex"));
}

/** A request that went through a reverse proxy came from outside the cluster. */
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded", "cf-connecting-ip", "via"];
export function cameThroughProxy(headers: Record<string, unknown>): boolean {
  return PROXY_HEADERS.some((h) => headers[h] != null);
}

// Guns whose model is not one of Valve's default loadout picks go into the
// position of the default they replace in game.
const ALTERNATE_SLOT: Record<string, string> = {
  usp_silencer: "sp",
  cz75a: "p3",
  revolver: "p4",
  negev: "m1",
  m249: "m1",
  mag7: "m2",
  sawedoff: "m2",
  mp7: "m3",
  ump45: "m4",
  bizon: "m4",
  m4a1: "r2",
  scar20: "r4",
  g3sg1: "r4",
};

/** The loadout slot a catalog skin goes into, or null when it has none. */
export function caseSlotFor(row: Pick<CaseCatalogRow, "kind" | "model" | "teams">): string | null {
  if (row.kind === "knife") return "knife";
  if (row.kind === "glove") return "gloves";
  if (!row.model) return null;
  if (row.model === "taser") return "zeus";
  for (const team of row.teams) {
    const home = Object.entries(GRID_DEFAULTS[team as GridTeam] ?? {}).find(([, m]) => m === row.model);
    if (home) return home[0];
  }
  return ALTERNATE_SLOT[row.model] ?? null;
}

export interface CaseSkin extends CaseCatalogRow {
  slot: string;
}

let catalogCache: { list: CaseSkin[]; byId: Map<number, CaseSkin> } | null = null;
export function caseCatalog() {
  if (!catalogCache) {
    const list = getCaseCatalog()
      .map((row) => ({ ...row, slot: caseSlotFor(row) }))
      .filter((row): row is CaseSkin => row.slot != null);
    catalogCache = { list, byId: new Map(list.map((row) => [row.id, row])) };
  }
  return catalogCache;
}

/** The catalog as the cases plugin reads it. `image` is a path on the public inventory host. */
export function publicCatalogRow(row: CaseSkin) {
  return {
    id: row.id,
    def_index: row.def_index,
    paint_index: row.paint_index,
    name: row.name,
    alt_name: row.alt_name,
    image: row.image,
    rarity_color: row.rarity_color,
    kind: row.kind,
    slot: row.slot,
    teams: row.teams,
    collection: row.collection,
    wear_min: row.wear_min,
    wear_max: row.wear_max,
  };
}

export interface CaseContainer {
  id: number;
  name: string;
  image: string | null;
  content_ids: number[];
  special_ids: number[];
}

let containersCache: CaseContainer[] | null = null;
/** The real weapon cases, holding only skins the catalog endpoint serves. */
export function caseContainers(): CaseContainer[] {
  if (!containersCache) {
    const { byId } = caseCatalog();
    const known = (ids: number[]) => [...new Set(ids)].filter((id) => byId.has(id));
    containersCache = getWeaponCases().map((c) => ({
      id: c.id,
      name: c.name,
      image: c.image,
      content_ids: known(c.contentIds),
      special_ids: known(c.specialIds),
    }));
  }
  return containersCache;
}

const STEAM_ID = /^\d{17}$/;
const REF = /^[A-Za-z0-9:_-]{1,64}$/;
const POSITIONAL = /^(sp|p[1-4]|m[1-5]|r[1-5])$/;

type Result = { status: number; body: Record<string, unknown> };
const bad = (status: number, error: string): Result => ({ status, body: { error } });

export interface Rng {
  wear(min: number, max: number): number;
  seed(min: number, max: number): number;
}
/**
 * The wear the cases plugin rolled, when it sent one: a number inside the
 * skin's range, compared as the 32-bit float it is stored as. `undefined`
 * when none was sent, `null` when the one sent does not fit.
 */
export function sentWear(value: unknown, skin: Pick<CaseSkin, "wear_min" | "wear_max">): number | null | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || skin.wear_min == null || skin.wear_max == null) return null;
  const w = Math.fround(value);
  return w >= Math.fround(skin.wear_min) && w <= Math.fround(skin.wear_max) ? w : null;
}

/** Where the cases plugin says a skin was won. */
const CASE_SOURCES = new Set(["open", "battle", "upgrade", "daily", "reward"]);

export const cryptoRng: Rng = {
  wear: (min, max) => min + (randomInt(0, 2 ** 32) / 2 ** 32) * (max - min),
  seed: (min, max) => randomInt(min, max + 1),
};

async function inTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/** Thrown inside a transaction to roll it back and answer with `result`. */
class Abort {
  readonly result: Result;
  constructor(result: Result) {
    this.result = result;
  }
}

async function replayGrant(q: Pool | PoolClient, ref: string, steamId: string, catalogId: number) {
  const { rows } = await q.query<{ steam_id: string; catalog_id: number; instance_id: string }>(
    `SELECT steam_id, catalog_id, instance_id FROM inventory.case_ops WHERE op = 'grant' AND ref = $1`,
    [ref],
  );
  if (!rows.length) return null;
  const op = rows[0];
  if (String(op.steam_id) !== steamId || Number(op.catalog_id) !== catalogId) {
    return bad(409, "ref_conflict");
  }
  return { status: 200, body: { instance_id: Number(op.instance_id), replay: true } };
}

/**
 * Mint one case-won skin and put it into the player's Cases preset, making
 * that preset on the first grant. One transaction, idempotent on `ref`. The
 * wear is the one the cases plugin sent, else rolled here.
 */
export async function grantCaseItem(
  pool: Pool,
  body: { steam_id?: unknown; catalog_id?: unknown; ref?: unknown; wear?: unknown; source?: unknown },
  rng: Rng = cryptoRng,
): Promise<Result> {
  // A string only: a SteamID64 sent as a JSON number has already lost digits.
  const steamId = typeof body?.steam_id === "string" ? body.steam_id : "";
  const catalogId = Number(body?.catalog_id);
  const ref = body?.ref;
  if (!STEAM_ID.test(steamId) || !Number.isInteger(catalogId) || typeof ref !== "string" || !REF.test(ref)) {
    return bad(400, "bad_request");
  }
  const replay = await replayGrant(pool, ref, steamId, catalogId);
  if (replay) return replay;
  const skin = caseCatalog().byId.get(catalogId);
  if (!skin) return bad(400, "unknown_catalog_id");
  const sent = sentWear(body.wear, skin);
  if (sent === null) return bad(400, "bad_wear");
  // Only a label: one this version does not know never stops a grant.
  const source = typeof body.source === "string" && CASE_SOURCES.has(body.source) ? body.source : null;

  try {
    return await inTx(pool, async (client) => {
      await ensureActivePreset(steamId, client);
      // Same lock, same order as a preset switch, so a grant never writes into
      // a preset that is being swapped in or out.
      const { rows: presets } = await client.query<{ id: string; active: boolean; kind: string }>(
        `SELECT id, active, kind FROM inventory.loadout_presets WHERE steam_id = $1 ORDER BY id FOR UPDATE`,
        [steamId],
      );
      let cases = presets.find((p) => p.kind === "cases");
      if (!cases) {
        const { rows } = await client.query<{ id: string; active: boolean; kind: string }>(
          `INSERT INTO inventory.loadout_presets (steam_id, name, active, kind)
           VALUES ($1, $2, false, 'cases')
           ON CONFLICT (steam_id) WHERE kind = 'cases' DO NOTHING
           RETURNING id, active, kind`,
          [steamId, CASES_PRESET_NAME],
        );
        // DO NOTHING means a parallel grant just made it; read and lock that one.
        cases =
          rows[0] ??
          (
            await client.query<{ id: string; active: boolean; kind: string }>(
              `SELECT id, active, kind FROM inventory.loadout_presets
                WHERE steam_id = $1 AND kind = 'cases' FOR UPDATE`,
              [steamId],
            )
          ).rows[0];
        if (!cases) throw new Abort(bad(409, "busy"));
      }

      const wear =
        sent ?? (skin.wear_min != null && skin.wear_max != null ? Math.fround(rng.wear(skin.wear_min, skin.wear_max)) : null);
      const seed = skin.seed_min != null && skin.seed_max != null ? rng.seed(skin.seed_min, skin.seed_max) : null;
      await client.query(`SELECT set_config('inventory.case_mint', 'on', true)`);
      const { rows: minted } = await client.query<{ id: string }>(
        `INSERT INTO inventory.owned_items (steam_id, item_id, wear, seed, origin, case_source)
         VALUES ($1, $2, $3, $4, 'case', $5) RETURNING id`,
        [steamId, skin.id, wear, seed, source],
      );
      await client.query(`SELECT set_config('inventory.case_mint', 'off', true)`);
      const instanceId = String(minted[0].id);

      const live = cases.active;
      const table = live ? "inventory.loadout" : "inventory.loadout_preset_slots";
      const owner = live ? "steam_id" : "preset_id";
      const ownerId = live ? steamId : String(cases.id);
      for (const team of skin.teams) {
        if (POSITIONAL.test(skin.slot)) {
          // One gun model per side: drop the same model from another position.
          const { rows: others } = await client.query<{ slot: string; item_id: number }>(
            `SELECT l.slot, i.item_id FROM ${table} l
               JOIN inventory.owned_items i ON i.id = l.item_instance_id
              WHERE l.${owner} = $1 AND l.team = $2 AND l.slot <> $3`,
            [ownerId, team, skin.slot],
          );
          const clash = others
            .filter((o) => POSITIONAL.test(o.slot) && getItem(o.item_id)?.model === skin.model)
            .map((o) => o.slot);
          if (clash.length) {
            await client.query(
              `DELETE FROM ${table} WHERE ${owner} = $1 AND team = $2 AND slot = ANY($3::text[])`,
              [ownerId, team, clash],
            );
          }
        }
        await client.query(
          `INSERT INTO ${table} (${owner}, team, slot, item_instance_id, item_id, wear, seed, stattrak, nametag, updated_at)
           VALUES ($1, $2, $3, $4, NULL, NULL, NULL, false, NULL, now())
           ON CONFLICT (${owner}, team, slot) DO UPDATE SET
             item_instance_id = EXCLUDED.item_instance_id, item_id = NULL, wear = NULL, seed = NULL,
             stattrak = false, nametag = NULL, updated_at = now()`,
          [ownerId, team, skin.slot, instanceId],
        );
      }

      const { rowCount } = await client.query(
        `INSERT INTO inventory.case_ops (op, ref, steam_id, catalog_id, instance_id)
         VALUES ('grant', $1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [ref, steamId, catalogId, instanceId],
      );
      if (!rowCount) throw new Abort(bad(409, "busy"));
      return {
        status: 200,
        body: {
          instance_id: Number(instanceId),
          replay: false,
          catalog_id: skin.id,
          slot: skin.slot,
          teams: skin.teams,
          wear,
          seed,
        },
      };
    });
  } catch (e) {
    if (!(e instanceof Abort)) throw e;
    // A parallel call with the same ref won: answer with its result.
    return (await replayGrant(pool, ref, steamId, catalogId)) ?? e.result;
  }
}

async function replayRemove(pool: Pool, ref: string, steamId: string, instanceId: string) {
  const { rows } = await pool.query<{ steam_id: string; instance_id: string }>(
    `SELECT steam_id, instance_id FROM inventory.case_ops WHERE op = 'remove' AND ref = $1`,
    [ref],
  );
  if (!rows.length) return null;
  if (String(rows[0].steam_id) !== steamId || String(rows[0].instance_id) !== instanceId) {
    return bad(409, "ref_conflict");
  }
  return { status: 200, body: { ok: true, instance_id: Number(instanceId), replay: true } };
}

/** Delete one case-won skin. Its loadout slots empty by cascade. */
export async function removeCaseItem(
  pool: Pool,
  body: { steam_id?: unknown; instance_id?: unknown; ref?: unknown },
): Promise<Result> {
  const steamId = typeof body?.steam_id === "string" ? body.steam_id : "";
  const raw = body?.instance_id;
  const given = typeof raw === "string" || Number.isSafeInteger(raw) ? String(raw) : "";
  const ref = body?.ref;
  if (!STEAM_ID.test(steamId) || !/^\d{1,18}$/.test(given) || typeof ref !== "string" || !REF.test(ref)) {
    return bad(400, "bad_request");
  }
  // "0012" and 12 are the same id, so a retry with either form replays.
  const instanceId = BigInt(given).toString();
  const replay = await replayRemove(pool, ref, steamId, instanceId);
  if (replay) return replay;
  try {
    return await inTx(pool, async (client) => {
      const { rowCount: removed } = await client.query(
        `DELETE FROM inventory.owned_items WHERE id = $1 AND steam_id = $2 AND origin = 'case'`,
        [instanceId, steamId],
      );
      if (!removed) throw new Abort(bad(404, "not_found"));
      const { rowCount } = await client.query(
        `INSERT INTO inventory.case_ops (op, ref, steam_id, instance_id)
         VALUES ('remove', $1, $2, $3) ON CONFLICT DO NOTHING`,
        [ref, steamId, instanceId],
      );
      if (!rowCount) throw new Abort(bad(409, "busy"));
      return { status: 200, body: { ok: true, instance_id: Number(instanceId), replay: false } };
    });
  } catch (e) {
    if (!(e instanceof Abort)) throw e;
    // Either the item was never there, or a parallel call with this ref removed it.
    return (await replayRemove(pool, ref, steamId, instanceId)) ?? e.result;
  }
}

/** The case-won skins a player still holds. */
export async function listCaseItems(pool: Pool, steamId: string): Promise<Result> {
  if (!STEAM_ID.test(steamId)) return bad(400, "bad_request");
  const { rows } = await pool.query<{
    id: string; item_id: number; wear: number | null; seed: number | null; stattrak_count: number; created_at: Date;
  }>(
    `SELECT id, item_id, wear, seed, stattrak_count, created_at FROM inventory.owned_items
      WHERE steam_id = $1 AND origin = 'case' ORDER BY id`,
    [steamId],
  );
  const { byId } = caseCatalog();
  return {
    status: 200,
    body: {
      steam_id: steamId,
      items: rows.map((r) => {
        const skin = byId.get(r.item_id);
        return {
          instance_id: Number(r.id),
          catalog_id: r.item_id,
          name: skin?.name ?? getItem(r.item_id)?.name ?? null,
          image: skin?.image ?? null,
          rarity_color: skin?.rarity_color ?? null,
          kind: skin?.kind ?? null,
          slot: skin?.slot ?? null,
          wear: r.wear,
          seed: r.seed,
          created_at: r.created_at,
        };
      }),
    },
  };
}

/** Mounts /internal/cases/* on `app`. `keySha256` is read per request. */
export function registerCasesRoutes(app: FastifyInstance, deps: { pool: Pool; keySha256: () => string | undefined }) {
  const send = (reply: FastifyReply, r: Result) => reply.status(r.status).send(r.body);
  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    if (cameThroughProxy(request.headers as Record<string, unknown>)) {
      return reply.status(404).send({ error: "not_found" });
    }
    if (!pluginKeyMatches(request.headers["x-plugin-key"], deps.keySha256())) {
      return reply.status(401).send({ error: "unauthorized" });
    }
  };
  app.get("/internal/cases/catalog", { onRequest: guard }, async () =>
    caseCatalog().list.map(publicCatalogRow),
  );
  app.get("/internal/cases/containers", { onRequest: guard }, async () => caseContainers());
  app.post<{ Body: Record<string, unknown> }>("/internal/cases/grant", { onRequest: guard }, async (request, reply) =>
    send(reply, await grantCaseItem(deps.pool, request.body ?? {})),
  );
  app.post<{ Body: Record<string, unknown> }>("/internal/cases/remove", { onRequest: guard }, async (request, reply) =>
    send(reply, await removeCaseItem(deps.pool, request.body ?? {})),
  );
  app.get<{ Params: { steamId: string } }>(
    "/internal/cases/items/:steamId",
    { onRequest: guard },
    async (request, reply) => send(reply, await listCaseItems(deps.pool, request.params.steamId)),
  );
}
