import {
  CS2ContainerType,
  CS2Economy,
  CS2RarityColorOrder,
  CS2_ITEMS,
  CS2_MAX_STATTRAK,
  CS2_MAX_PATCHES,
  CS2_MAX_STICKERS,
  CS2_MAX_STICKER_ROTATION,
  CS2_MAX_KEYCHAINS,
  CS2_KEYCHAIN_POSITION_FACTOR,
  CS2_MIN_KEYCHAIN_SEED,
  CS2_MAX_KEYCHAIN_SEED,
  CS2_MIN_STICKER_ROTATION,
  CS2_STICKER_OFFSET_FACTOR,
  CS2_STICKER_ROTATION_STEP,
  CS2_STICKER_WEAR_FACTOR,
  CS2_WEAR_FACTOR,
  CS2_INVENTORY_RULES,
  getNextStickerSchema,
  roundToFactor,
  truncateToFactor,
} from "@ianlucas/cs2-lib";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { patchSlotsSync } from "./agentPatchSlots.ts";
import type { InspectCode } from "./inspectDecode.ts";
import { english } from "@ianlucas/cs2-lib/translations/english";

// Load the CS2 economy catalog once at startup (~27k items). This is the same
// data source the reference cs2-inventory-simulator uses — but only for item
// METADATA. Artwork is served from our own mount, never a third party.
CS2Economy.load({ items: CS2_ITEMS, language: english });

const items = CS2Economy.itemsAsArray;

// cs2-lib's `imagePath` is a ROOT-RELATIVE path ("/images/<stem>_<hash8>.webp")
// that we serve ourselves out of the extracted econ-icon mirror. It stays
// relative here: the backend can't know the public origin (the plugin is
// federated into the panel, so a bare path would resolve against the PANEL's
// host), so the frontend prefixes it at the API boundary — see assetUrl in
// src/api.ts. That indirection is also the seam for pointing artwork at a
// shared CDN (skins.5stack.gg) later without touching the catalog.
function img(path: string | undefined): string | null {
  return path ?? null;
}

// CS2 teams: 2 = Terrorist, 3 = Counter-Terrorist.
function teamsOf(item: { teams?: unknown[] | undefined }): ("CT" | "T")[] {
  return (item.teams ?? []).map((t) => (String(t) === "3" ? "CT" : "T"));
}

export interface CatalogWeapon {
  model: string;
  name: string;
  category: string;
  teams: ("CT" | "T")[];
  image: string | null;
  def: number | undefined;
}

export interface CatalogSkin {
  id: number;
  name: string;
  rarity: string;
  image: string | null;
  // Phase/variant for finishes that share one market name — Doppler and Gamma
  // Doppler ("Ruby", "Phase 2", "Emerald"), Marble Fade, etc. Each is its own
  // paint index; without this the picker shows N identical rows.
  altName?: string | null;
  // What the 3D viewer needs to draw the finish before it is an owned item.
  // The weapon sheet can infer the model from the slot, but a KNIFE sheet
  // can't — every knife finish carries its own model — so listings that feed
  // the craft editor have to say. Without these the editor had no model to
  // probe and fell back to the flat icon; the same knife opened 3D fine once
  // it was in the inventory, because that path reads getItem().
  model?: string | null;
  paintMaterial?: string | null;
  legacyPaint?: boolean;
  /**
   * cs2-lib type — "weapon", "melee", "glove", "musickit", "agent", …
   *
   * Every listing carries it, and that is load-bearing: the craft editor decides
   * which controls an item gets by asking its TYPE, and falls back to the
   * loadout slot only when the type is unknown. Agents and gloves said so;
   * knives, music kits and weapon finishes did not — which was invisible while
   * crafting always started from a matching slot, and wrong the moment it could
   * start anywhere else. Opened from the armory, a knife inherited whatever
   * rifle position was last selected and was offered five sticker slots.
   */
  type?: string;
  /** Game defindex. Absent means the item CANNOT be expressed as an inspect
   *  link (1,767 of the 2,205 graffiti have none), which is the one thing the
   *  frontend can't work out for itself — so every listing says. */
  def?: number;
  // ---- sheet facets. All optional, and the sheet's filter bar is driven
  // ENTIRELY by which of these show up on the list it loaded — so a catalog that
  // omits them renders exactly as before, and a catalog that starts filling one
  // in grows a control for it without the frontend being told. That is what let
  // `collection` spread from graffiti alone to every finish and agent.
  /** Coarse "what IS this" split — the tab strip. See GRAFFITI_GROUPS. */
  group?: string;
  /** Capsule, case, map or drop pool this came in. Omitted when it came in
   *  none — see collectionOf, which is what fills it for every finish. */
  collection?: string;
  /** STICKERS, PATCHES and sticker slabs: the capsule it came in ("Katowice
   *  2014", "Paris 2023 Legends") — the attachment picker's label over each
   *  tile. Its own field rather than `collection`, which drives the inventory
   *  grid's collection facet; see capsuleOf. */
  capsule?: string;
  /** Artwork identity shared by every colour variant — the STACK key. */
  design?: number;
  /** A finish that can be crafted as a Souvenir (cs2-lib 9.10). */
  hasSouvenir?: boolean;
  /**
   * KNIVES and GLOVES only: the bare model every finish of the kind is painted
   * onto — "Butterfly Knife", "Bloodhound Gloves". The craft sheet sections its
   * finishes by it. For gloves that model is not an item on the list (see
   * getGloves), so it has to be named here.
   */
  baseId?: number;
  baseName?: string;
  baseImage?: string | null;
  /** Colourway id, for the items that come in more than one. */
  tint?: number;
  /** That colourway's name ("Cash Green"). */
  tintName?: string;
  /**
   * MUSIC KITS only: the kit's menu theme, as a root-relative asset path.
   *
   * Null when this instance has not extracted the audio yet, and the UI reads
   * that as "draw no player" — a transport control that cannot play anything is
   * worse than the silence it replaced.
   */
  audio?: string | null;
  /** MUSIC KITS only: the round-MVP anthem, the same way. Null before an
   *  extraction that pulled it (pipeline v37). */
  mvpAudio?: string | null;
  // ---- per-item attribute facts, for the craft editor's controls ------------
  // Only the paintable listings carry these; see wearRange below for why they
  // are not derivable from `type`.
  wearMin?: number;
  wearMax?: number;
  seedMin?: number;
  seedMax?: number;
  // ---- pets only --------------------------------------------------------------
  /** How many alternate looks (material groups) the breed has; 0 for the egg and
   *  the chick, which have none. Style 1..styleCount, unset = the stock look. */
  styleCount?: number;
  /** The life stages this pet can be set to (0 egg, 1 chick, 2 pullet, 3 hen).
   *  One entry means there is nothing to choose. */
  upgradeLevels?: number[];
  /** What an unset stage resolves to — the last entry, a hen for a breed. */
  defaultUpgradeLevel?: number;
  /** The egg cannot be named; every other pet can. Pets only here — getItem
   *  answers it for every item. */
  hasNameTag?: boolean;
}

/**
 * The float and pattern ranges a finish REALLY has.
 *
 * A listing's `type` cannot answer this. 1,683 of the 2,106 paintable items are
 * narrower than 0..1 — AK-47 | Redline is 0.10–0.70, Desert Eagle | Blaze is
 * 0.00–0.08 — and the craft editor drew every one of them a full-range slider,
 * which built floats those items cannot have and sent them to the game server.
 *
 * Spread into the paintable listings only. A vanilla weapon answers `hasWear()`
 * false and gets nothing, which is what stops the editor offering it a float.
 */
function wearRange(i: (typeof items)[number]) {
  return {
    ...(i.hasWear() ? { wearMin: i.getMinimumWear(), wearMax: i.getMaximumWear() } : {}),
    ...(i.hasSeed() ? { seedMin: i.getMinimumSeed(), seedMax: i.getMaximumSeed() } : {}),
    // Rides with the ranges for the same reason: the editor draws a Souvenir
    // toggle only on a listing that says true, and a NEW craft has no owned row
    // (getItem) to ask. Only ever present as `true`.
    ...(i.type === "weapon" && i.hasSouvenir() ? { hasSouvenir: true } : {}),
  };
}

// ---- Collections ------------------------------------------------------------
//
// The case, map or drop pool a finish came out of — the axis the community
// actually indexes skins by. Nobody hunts "a red AK", they hunt the Bravo case,
// and until now that was the one question the weapon catalog could not answer
// while the sticker one could.
//
// The field is `collectionName`, NOT the `categoryName` the attachment index
// reads. Those two look interchangeable and are not: `categoryName` is the
// CAPSULE and is undefined on all 1,492 weapons; `collectionName` is the
// COLLECTION and is undefined on all 11,144 stickers. Read the wrong one and you
// get a field that is empty everywhere you look and populated everywhere you
// don't — the same shape of failure as the 9.0.0 renames, and just as quiet.

/**
 * Collections that offer an item as a RARE SPECIAL — knives and gloves.
 *
 * They carry no `collectionName` at all (0 of 556 melee finishes, 0 of 94 glove
 * finishes) because in the game's data they are not members of a collection;
 * they are the special pool bolted onto one. The only record is each
 * container's own `specialIds`, read backwards — the same trick getGraffiti uses
 * on `contentIds` for the spray boxes, and `specialIds`/`contentIds` rather than
 * `contents` for the same reason: the latter asserts the item IS a container
 * (cs2-lib throws otherwise) and inflates every id into a full item object.
 *
 * Read backwards it is MANY-TO-MANY, and that is why this answers "" so often.
 * The classic knife set (Bayonet, Karambit, Flip, …) is the special pool of
 * eleven different cases at once, so "Bayonet | Fade came from the Bravo case"
 * is a sentence with no true version — 312 melee and 72 glove finishes sit in
 * two collections or more, and the Kukri is in two on its own (Kilowatt and
 * Gallery). Only the ones offered by exactly ONE get a name: 102 of the 578
 * melee entries and 22 of the 104 glove ones. The rest stay uncollected rather
 * than being handed whichever case the walk happened to reach first.
 */
let specialCollections: Map<number, string> | null = null;
function specialCollectionOf(id: number): string {
  if (!specialCollections) {
    const offers = new Map<number, Set<string>>();
    for (const c of items) {
      if (c.type !== "case" || !c.collectionName) continue;
      for (const special of c.specialIds ?? []) {
        let names = offers.get(special);
        if (!names) offers.set(special, (names = new Set()));
        names.add(c.collectionName as string);
      }
    }
    specialCollections = new Map(
      [...offers].flatMap(([id, names]) => (names.size === 1 ? [[id, [...names][0]] as [number, string]] : [])),
    );
  }
  return specialCollections.get(id) ?? "";
}

/**
 * The capsule a sticker, patch or sticker slab came in — the same answer the
 * attachment index files under `collection` (buildAttachIndex), so the picker's
 * catalog and owned shelves label a tile alike. A slab carries no capsule of
 * its own: it borrows the one of the sticker it displays.
 */
function capsuleOf(i: (typeof items)[number]): string {
  if (i.type === "sticker" || i.type === "patch") return capsuleLabel(i.categoryName as string);
  if (i.type === "keychain" && i.isStickerDisplayCase()) return capsuleLabel(i.displayedSticker?.categoryName as string);
  return "";
}

/**
 * A capsule name fit to print, or "". cs2-lib leaves 126 stickers (the
 * Warhammer set among them) on the untranslated key
 * "#CSGO_sticker_crate_key_community", which is no name at all.
 */
function capsuleLabel(name: string | undefined): string {
  return name && !name.startsWith("#") ? name : "";
}

/**
 * The collection a finish belongs to, or "" for the ones that belong to none.
 *
 * "" is a real answer, not a gap: M4A4 | Howl's collection was withdrawn along
 * with the skin, and the shared knife and glove pools above genuinely have no
 * single one. It is spelled the same way the sticker index spells a capsule-less
 * sticker, so both facet paths agree on what "uncollected" looks like.
 */
function collectionOf(i: (typeof items)[number]): string {
  if (i.collectionName) return i.collectionName as string;
  return i.type === "melee" || i.type === "glove" ? specialCollectionOf(i.id) : "";
}

/** Spread form. Absent rather than empty, because the sheet's filter bar is
 *  driven by which facets APPEAR on the loaded list — an empty string would be
 *  a collection called "" with its own dropdown row. */
const collectionFacet = (i: (typeof items)[number]) => {
  const collection = collectionOf(i);
  return collection ? { collection } : {};
};

/**
 * One painted finish, as every surface that offers one needs it.
 *
 * Weapon skins, knife finishes and glove finishes were three near-identical
 * copies of this literal and the collection page would have been a fourth —
 * which matters more than the duplication does: the craft editor picks an item's
 * whole FORM from `type`, `model` and `paintMaterial`, so a listing that drops
 * one of them opens the wrong editor, and it does it silently. `altName` and
 * `legacyPaint` are constant on gloves (0 of 104 carry either) and so cost that
 * catalog nothing but a field it can ignore.
 */
function paintedListing(i: (typeof items)[number]): CatalogSkin {
  return {
    id: i.id,
    name: i.name,
    // Phase/variant — "Ruby", "Phase 2". Its own paint index; without this the
    // sheet shows N identically-named rows.
    altName: i.alternateName ?? null,
    rarity: i.rarityColor as string,
    image: img(i.imagePath),
    // Per FINISH, not per slot: "★ Karambit | Doppler" and "★ Bayonet | Doppler"
    // are different models, so the craft editor can only mount 3D if the listing
    // carries it. `paintMaterial` rides along because a finish needs its own
    // compositor, and because its presence is what the resolver checks to decide
    // whether the item can render in 3D yet.
    model: (i.modelKey as string) ?? null,
    paintMaterial: i.materialPath ?? null,
    legacyPaint: !!i.isLegacyModel,
    type: i.type as string,
    def: i.definitionIndex,
    ...collectionFacet(i),
    ...wearRange(i),
  };
}

// The 36 base (vanilla) weapons. Excludes the C4. `id` is the base economy
// item id — equipping it is a free "default weapon" equip (no crafting).
export function getWeapons(): (CatalogWeapon & { id: number })[] {
  return items
    .filter(
      (i) => i.type === "weapon" && !i.variantIndex && i.loadoutCategory !== "c4",
    )
    .map((i) => ({
      id: i.id,
      model: i.modelKey as string,
      name: i.name,
      category: i.loadoutCategory as string,
      teams: teamsOf(i),
      image: img(i.imagePath),
      def: i.definitionIndex,
    }));
}

// True for vanilla base weapons (no paint index) — the only items that can be
// equipped for free, without crafting.
export function isBaseWeapon(id: number): boolean {
  try {
    const i = CS2Economy.getById(id);
    return !!i && i.type === "weapon" && !i.variantIndex;
  } catch {
    return false;
  }
}

// Paints (skins) for a weapon model, with the vanilla base as the first option.
export function getWeaponSkins(model: string): {
  base: CatalogSkin | null;
  skins: CatalogSkin[];
} {
  const base = items.find(
    (i) => i.type === "weapon" && i.modelKey === model && !i.variantIndex,
  );
  const skins = items
    .filter((i) => i.type === "weapon" && i.modelKey === model && i.variantIndex)
    .map(paintedListing);
  return {
    base: base
      ? {
          id: base.id,
          name: base.name,
          rarity: base.rarityColor as string,
          image: img(base.imagePath),
          def: base.definitionIndex,
        }
      : null,
    skins,
  };
}

export function getAgents() {
  return items
    // Not the stock SAS and Phoenix that cs2-lib 9.6 added: like the stock
    // knives and gloves they are the slot's default, not something to craft.
    .filter((i) => i.type === "agent" && !i.isDefault)
    .map((a) => ({
      id: a.id,
      name: a.name,
      // Same as every other catalog listing: without it the craft sheet draws
      // agents with no rarity rule and no glow, so they were the one slot whose
      // tiles changed appearance the moment you equipped them (the equipped
      // instance resolves rarity through getItem).
      rarity: a.rarityColor as string,
      teams: teamsOf(a),
      image: img(a.imagePath),
      // `model` and `type` are what let the craft editor mount 3D at all — the
      // resolver reads the type to pick a viewer kind, and without either the
      // agent sheet had no 2D/3D toggle and no 3D button. An agent's model is
      // ALREADY the full archive path ("agents/models/tm_leet/tm_leet_variantg"),
      // which is why nothing else has to translate it.
      model: (a.modelKey as string) ?? null,
      type: a.type,
      def: a.definitionIndex,
      // All 63 agents carry one — "Shattered Web Agents", "Broken Fang Agents",
      // "Operation Riptide Agents" — so the agent sheet gets a Collection
      // dropdown out of this line alone. They stay OUT of the collections index
      // (see getCollections): that page is about finishes, and an operation's
      // agent roster is a different kind of set.
      ...collectionFacet(a),
    }));
}

/**
 * modelKey -> the bare model of that kind, as the `base*` facts of a listing.
 *
 * Every knife and glove finish shares its modelKey with exactly one item that
 * has no paint index — the model itself — so this is a lookup, not a guess.
 */
function baseFacts(type: "melee" | "glove") {
  const bases = new Map(
    items.filter((i) => i.type === type && !i.variantIndex && !i.isDefault).map((b) => [b.modelKey, b]),
  );
  return (i: (typeof items)[number]): Pick<CatalogSkin, "baseId" | "baseName" | "baseImage"> => {
    const b = bases.get(i.modelKey);
    return b ? { baseId: b.id, baseName: b.name.replace(/^★\s*/, ""), baseImage: img(b.imagePath) } : {};
  };
}

/**
 * Knife finishes, plus the vanilla knives — "★ Butterfly Knife" with no finish
 * is a real item, and it sits in its own model's group.
 *
 * The stock T and CT knives are not offered: like the stock gloves they are the
 * slot's default (getDefaults reads them), not something to craft.
 */
export function getKnives(): CatalogSkin[] {
  const base = baseFacts("melee");
  return items
    .filter((i) => i.type === "melee" && !i.isDefault)
    .map((i) => ({ ...paintedListing(i), ...base(i) }));
}

// ---- Music kit audio --------------------------------------------------------
//
// A kit's menu theme, decoded onto the mount by extract-models.sh step 5b.
//
// KEYED BY `variantIndex`, NOT `definitionIndex`. definitionIndex is 1314 for
// every music kit — it says "this is a music kit", not which one — so keying on
// it would give all 100 kits the same track.
//
// Read from the mount rather than derived, because the sound folder's name
// exists only in items_game.txt: nothing in cs2-lib knows that "Daniel Sadowski,
// Crimson Assault" is `danielsadowski_01`. The manifest lives WITH the audio
// rather than in models/, so the extraction's atomic directory swap publishes it
// and the files it names together — a manifest that arrived ahead of its files
// would advertise previews that 404.
const MUSIC_DIR = process.env.MUSIC_DIR ?? "/cs2-models/music";
const MUSIC_INDEX = path.join(MUSIC_DIR, "music-kits.json");
// The MVP anthems' own manifest (pipeline v37), so a mount without it simply
// has no anthem and every theme keeps working.
const MUSIC_MVP_INDEX = path.join(MUSIC_DIR, "music-mvp.json");
// The value becomes a public URL, so it is validated here rather than trusted —
// the extractor writes this file, but this is the point where it stops being
// our data and starts being a path.
const MUSIC_FILE = /^[\w.-]+\.(mp3|wav)$/;
const musicCache = new Map<string, { mtimeMs: number; map: Record<string, string> }>();

/** variantIndex -> audio filename, or {} on a mount without the step. `file`
 *  picks the manifest: the menu themes, or (MUSIC_MVP_INDEX) the MVP anthems. */
function musicIndex(file = MUSIC_INDEX): Record<string, string> {
  try {
    const { mtimeMs } = statSync(file);
    const hit = musicCache.get(file);
    if (hit?.mtimeMs === mtimeMs) return hit.map;
    const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const map: Record<string, string> = {};
    for (const [index, name] of Object.entries(doc)) {
      if (typeof name === "string" && MUSIC_FILE.test(name)) map[index] = name;
    }
    musicCache.set(file, { mtimeMs, map });
    return map;
  } catch {
    // No mount, or one extracted before v28. Every kit answers null, and the UI
    // simply doesn't grow a player — the same way it gates 3D on the models
    // being there rather than offering a button that fails.
    return {};
  }
}

/** Root-relative preview URL for one kit, or null when it isn't extracted. */
function musicAudio(index: Record<string, string>, variantIndex: unknown): string | null {
  const file = typeof variantIndex === "number" ? index[String(variantIndex)] : undefined;
  return file ? `/music/${file}` : null;
}

export function getMusicKits(): CatalogSkin[] {
  // Read once for the whole listing rather than per kit: this is a stat plus a
  // parse, and it is the same answer for all 100 rows.
  const audio = musicIndex();
  const mvp = musicIndex(MUSIC_MVP_INDEX);
  return items
    .filter((i) => i.type === "musickit")
    .map((m) => ({
      id: m.id,
      name: m.name,
      rarity: m.rarityColor as string,
      image: img(m.imagePath),
      type: m.type,
      def: m.definitionIndex,
      audio: musicAudio(audio, m.variantIndex),
      mvpAudio: musicAudio(mvp, m.variantIndex),
    }));
}

// Pins and medals. Display-only in game (the plugin sends one `collectible.def`
// and CS2 hangs it off the player), so there is no wear/seed/pattern here and
// nothing to craft — the listing is the whole feature.
export function getCollectibles(): CatalogSkin[] {
  return items
    .filter((i) => i.type === "collectible")
    .map((c) => ({
      id: c.id,
      name: c.name,
      rarity: c.rarityColor as string,
      image: img(c.imagePath),
      type: c.type,
      def: c.definitionIndex,
    }));
}

/**
 * The facts the craft editor needs about a pet, spread into both the listing
 * and getItem — a pet opened from the armory and one opened from your inventory
 * must offer the same controls.
 */
function petFacts(
  i: (typeof items)[number],
): Pick<CatalogSkin, "styleCount" | "upgradeLevels" | "defaultUpgradeLevel" | "hasNameTag"> {
  if (!i.isPet()) return {};
  return {
    styleCount: i.getStyleCount(),
    upgradeLevels: i.getUpgradeLevels(),
    defaultUpgradeLevel: i.getDefaultUpgradeLevel(),
    hasNameTag: i.hasNameTag(),
  };
}

// Pets — the chicken that follows you around at round start. One per player
// (the game's own `pet` loadout slot), so there is no team split. A pet has a
// seed (1..100,000, which the game reads as a variation pattern, not a paint
// seed), a style on the breeds, a life stage and a name tag on all but the egg.
// No float, no StatTrak — cs2-lib answers both false and validateCraftAttrs
// drops them.
export function getPets(): CatalogSkin[] {
  return items
    .filter((i) => i.isPet())
    .map((p) => ({
      id: p.id,
      name: p.name,
      rarity: p.rarityColor as string,
      image: img(p.imagePath),
      type: p.type,
      def: p.definitionIndex,
      model: p.modelKey ?? null,
      ...wearRange(p),
      ...petFacts(p),
    }));
}

// ---- Attachment browsing (stickers / charms / patches) ----------------------
//
// Stickers and charms are ~10.5k items EACH, so the pickers search, FACET and
// page server-side — a full sticker list is over a megabyte of JSON, and a flat
// name search over that many near-identical names ("Sticker | <team> | <event>",
// twenty variants each) isn't browsing, it's guessing. Every item is indexed
// once at startup under three facets, and a query narrows by all three.
//
// There used to be a flat `limit = 80` here with no offset, which silently made
// the picker "the first 80 stickers whose name contains your query" — with no
// way to reach the rest and nothing on screen saying so.

export type AttachKind = "sticker" | "charm" | "patch";

/** cs2-lib `type` behind each picker. "charm" is the game's `keychain`. */
const ATTACH_TYPE: Record<AttachKind, string> = { sticker: "sticker", charm: "keychain", patch: "patch" };

/**
 * Sub-kind facet — the coarse "what IS this" split, which no single cs2-lib
 * field carries. Derived per kind:
 *
 * CHARMS. 10,565 of the 10,646 `keychain` items are Sticker Slabs (the hanging
 * slab version of a sticker, one per sticker) and only 81 are actual Charms.
 * Undivided, the charm picker is a wall of slabs with the charms lost in it.
 *
 * STICKERS. Player autographs are exactly the ones whose artwork stem is
 * `sig_*` — that is the game's own naming and it covers 7,495 of them with no
 * exceptions (every `sig_` sticker also carries a tournamentDesc, so the two
 * signals agree). What's left in a tournament capsule is team logos; what's
 * outside one is community/licensed art.
 */
interface GroupDef {
  value: string;
  label: string;
  /** Indexed groups this tab covers. More than one would be a UNION tab. */
  members: string[];
}
// Tab order as shown, left to right — most browsable first, and the picker opens
// on whichever is first (see PICKER_DEFAULT_GROUP in App.vue). "All" is not here:
// it's the frontend's own (value ""), and it goes LAST, after the useful splits.
//
// Deliberately three DISJOINT sticker tabs rather than a "not an autograph"
// union. That union read as "Logos & Art" and was mostly logos — 2,105 team
// crests drowning the 965 actual art stickers, which is the same burying problem
// one level down. Logos have their own tab; art means art.
const GROUPS: Record<AttachKind, GroupDef[]> = {
  sticker: [
    { value: "community", label: "Art", members: ["community"] },
    { value: "team", label: "Team Logos", members: ["team"] },
    // Last, and never the default: 7,495 of the 10,565 stickers are player
    // autographs, up to twenty near-identical variants each. Nothing anyone
    // picks by eye is in here — you get here by searching a player's name.
    { value: "signature", label: "Signatures", members: ["signature"] },
  ],
  charm: [
    { value: "charm", label: "Charms", members: ["charm"] },
    { value: "slab", label: "Sticker Slabs", members: ["slab"] },
  ],
  patch: [],
};

export interface AttachFacet {
  value: string;
  /** Absent for rarity — those are hex colours the frontend already names. */
  label?: string;
  count: number;
}
export interface AttachPage {
  items: CatalogSkin[];
  total: number;
  /** Matches for the text query ALONE — what the "All" tab counts. Can't be
   *  derived from `groups`: one of those is a union of the others. */
  queryTotal: number;
  groups: AttachFacet[];
  collections: AttachFacet[];
  rarities: AttachFacet[];
}

interface AttachEntry {
  id: number;
  name: string;
  rarity: string;
  image: string | null;
  group: string;
  /** Capsule / collection this came in. "" for the items that belong to none. */
  collection: string;
  /** Lowercased name, precomputed — the search runs on every keystroke. */
  search: string;
}

// Built once, lazily, and held for the process. Also replaces a full 27k-item
// scan per keystroke with a walk over just the ~21k rows that can ever match.
const attachIndexes = new Map<AttachKind, AttachEntry[]>();

function buildAttachIndex(kind: AttachKind): AttachEntry[] {
  const type = ATTACH_TYPE[kind];
  const out: AttachEntry[] = [];
  for (const i of items) {
    if (i.type !== type) continue;
    let group = "";
    let collection = (i.categoryName as string) ?? "";
    if (kind === "sticker") {
      group = /\/images\/sig_/.test(i.imagePath ?? "")
        ? "signature"
        : i.tournamentDescription
          ? "team"
          : "community";
    } else if (kind === "charm") {
      // Only the STICKER carries the capsule, so a slab borrows its collection
      // from the sticker it displays. This used to join on the name (strip the
      // "Sticker Slab | " prefix, look up "Sticker | …") — exact in practice but
      // a string join all the same. cs2-lib 9 states the relationship outright:
      // `displayedStickerId` is on the slab itself, so the link is data now.
      const slab = i.isStickerDisplayCase();
      group = slab ? "slab" : "charm";
      collection = slab ? (i.displayedSticker?.categoryName as string) ?? "" : "";
    }
    out.push({
      id: i.id,
      name: i.name,
      rarity: i.rarityColor as string,
      image: img(i.imagePath),
      group,
      collection,
      search: i.name.toLowerCase(),
    });
  }
  return out;
}

function attachIndex(kind: AttachKind): AttachEntry[] {
  let index = attachIndexes.get(kind);
  if (!index) {
    index = buildAttachIndex(kind);
    attachIndexes.set(kind, index);
  }
  return index;
}

/**
 * Sort has to happen HERE, not in the picker: the grid only ever holds the pages
 * it has scrolled through, so sorting client-side would order those and leave the
 * rest of the 10k arriving in catalog order underneath.
 *
 * "default" is catalog order, which is roughly release order and groups a capsule
 * together — the best default for browsing, and free (no sort at all).
 */
export type AttachSort = "default" | "rarity" | "name";
export type AttachDir = "asc" | "desc";
/** Each sort's natural direction — the one you meant by picking it. A flip negates
 *  the PRIMARY key only, so the name tiebreak stays A→Z either way. */
const ATTACH_NATURAL: Record<AttachSort, AttachDir> = { default: "asc", rarity: "desc", name: "asc" };

// Rarity is a hex colour with no inherent order, so ranking it needs a table —
// and cs2-lib ships exactly that one. The hand-written copy that used to live
// here agreed with `CS2RarityColorOrder` on all eight colours the catalogue
// actually uses, and carried two (#ffd700, #ffae39) that appear on no item at
// all, so this is a straight dedup rather than a behaviour change.
//
// NB the FRONTEND's RARITY_META stays hand-written on purpose: it carries the
// player-facing tier NAMES ("Covert", "Mil-Spec"), and cs2-lib's names are the
// internal ones ("ancient", "rare"). Only the ordering was duplicated.
const rarityRank = (hex: string) =>
  CS2RarityColorOrder[hex?.toLowerCase() as keyof typeof CS2RarityColorOrder] ?? 0;

export interface AttachQuery {
  kind: AttachKind;
  q?: string;
  group?: string;
  collection?: string;
  rarity?: string;
  sort?: AttachSort;
  dir?: AttachDir;
  offset?: number;
  limit?: number;
}

const bump = (into: Map<string, number>, key: string) => into.set(key, (into.get(key) ?? 0) + 1);

/**
 * One page of an attachment search, plus the facet counts to draw the filter bar.
 *
 * Each facet is counted with the filters ABOVE it applied and its own ignored —
 * group, then collection, then rarity. That's what keeps the bar usable: counted
 * with its own filter applied, a facet list would collapse to the single value
 * you just picked and there'd be no way to switch to another without clearing.
 */
export function searchAttachments(query: AttachQuery): AttachPage {
  const needle = (query.q ?? "").trim().toLowerCase();
  const group = query.group ?? "";
  const collection = query.collection ?? "";
  const rarity = query.rarity ?? "";
  const offset = query.offset ?? 0;
  const limit = query.limit ?? Infinity;
  const groups = new Map<string, number>();
  const collections = new Map<string, number>();
  const rarities = new Map<string, number>();
  const out: CatalogSkin[] = [];
  let total = 0;
  let queryTotal = 0;
  // An unrecognised group (a stale link, a renamed tab) reads as "All" rather
  // than as an empty grid — nothing is hidden by a filter nobody chose.
  const members = GROUPS[query.kind].find((g) => g.value === group)?.members;
  // Sorted queries have to see the whole match set before they can know what
  // belongs on this page, so they collect first and slice after. Unsorted stays
  // streaming: it never holds more than one page, which is what keeps the default
  // "All stickers" open cheap.
  const sort = query.sort ?? "default";
  const dir = query.dir ?? ATTACH_NATURAL[sort];
  const flip = dir === ATTACH_NATURAL[sort] ? 1 : -1;
  // Streaming only survives the one case that needs no reordering at all.
  const ordered = sort !== "default" || flip === -1;
  const matched: AttachEntry[] = [];
  for (const e of attachIndex(query.kind)) {
    if (needle && !e.search.includes(needle)) continue;
    queryTotal++;
    if (e.group) bump(groups, e.group);
    if (members && !members.includes(e.group)) continue;
    if (e.collection) bump(collections, e.collection);
    if (collection && e.collection !== collection) continue;
    bump(rarities, e.rarity);
    if (rarity && e.rarity !== rarity) continue;
    total++;
    if (ordered) {
      matched.push(e);
      continue;
    }
    // Keep counting past the page — `total` drives the infinite scroll.
    if (total <= offset || out.length >= limit) continue;
    // `type` rides along on every row. The craft editor picks an item's whole
    // FORM off its type — a sticker gets a scratch slider, a charm a pattern —
    // and falls back to the loadout slot when it's missing. From a picker that
    // was harmless (a slot was always in play); from the armory it meant a
    // sticker opened the gun editor, because `selected` was still on a rifle.
    out.push({ id: e.id, name: e.name, rarity: e.rarity, image: e.image, type: ATTACH_TYPE[query.kind], ...(capsuleLabel(e.collection) ? { capsule: e.collection } : {}) });
  }
  if (ordered) {
    // Rarity naturally descending (covert first, like the weapon sheets), with
    // name as the tiebreak so the order is TOTAL. A partial order would let
    // equal-ranked items shuffle between page fetches and the same sticker could
    // arrive twice, or never — the pages are requested separately.
    if (sort === "name") matched.sort((a, b) => flip * a.name.localeCompare(b.name));
    else if (sort === "rarity") {
      matched.sort((a, b) => flip * (rarityRank(b.rarity) - rarityRank(a.rarity)) || a.name.localeCompare(b.name));
    } else matched.reverse(); // "default" reversed = newest capsules first
    for (const e of matched.slice(offset, offset + (limit === Infinity ? matched.length : limit))) {
        out.push({ id: e.id, name: e.name, rarity: e.rarity, image: e.image, type: ATTACH_TYPE[query.kind], ...(capsuleLabel(e.collection) ? { capsule: e.collection } : {}) });
    }
  }
  return {
    items: out,
    total,
    queryTotal,
    // Fixed order, so the tabs don't reshuffle as counts change. A union tab sums
    // its members; a tab with nothing behind it is dropped.
    groups: GROUPS[query.kind]
      .map((g) => ({
        value: g.value,
        label: g.label,
        count: g.members.reduce((n, m) => n + (groups.get(m) ?? 0), 0),
      }))
      .filter((g) => g.count > 0),
    // Insertion order = catalog order ≈ release order, which reads far better
    // for capsules than alphabetical ("2013 DreamHack Winter" first, newest last).
    collections: [...collections].map(([value, count]) => ({ value, label: value, count })),
    rarities: [...rarities].map(([value, count]) => ({ value, count })),
  };
}

// ---- Graffiti ---------------------------------------------------------------
//
// The graffiti SHEET is a different shape from the pickers: it filters, sorts
// and facets client-side over the whole list (like every other weapon sheet), so
// paging it server-side would quietly reduce its search box to "search the pages
// you happen to have loaded". ~2.2k items is small enough to hand over whole and
// let the grid's render window keep the DOM sane.
//
// What the sheet CAN'T do for itself is name the facets: cs2-lib gives graffiti
// no `category` (the field stickers get their capsule from — zero of the 2,205
// carry one), so every split below is derived here and shipped alongside.

/** Tab order as shown, left to right. "All" is the frontend's own, and goes last. */
const GRAFFITI_GROUPS: { value: string; label: string }[] = [
  { value: "art", label: "Art" },
  // 384 tournament team crests. Undivided they're ~1 tile in 6 of the sheet,
  // and none of them is what you came to the Art tab looking for.
  { value: "team", label: "Team Logos" },
];

/**
 * Swatch colours for the 19 colourways, indexed by the game's tint id.
 *
 * DECORATIVE ONLY — these are eyeballed approximations for the dot beside the
 * label in the filter dropdown, not the tint the game actually applies (that
 * lives in the sprayed material, not in any item field). The label is what
 * carries the meaning; the dot only has to be close enough to scan by.
 */
const GRAFFITI_TINT_HEX: Record<number, string> = {
  1: "#9c3b2e", 2: "#7a1f1f", 3: "#d2691e", 4: "#8b6b4a", 5: "#d99a2b",
  6: "#e8d84a", 7: "#4a5d33", 8: "#2e6b3f", 9: "#5fbf4a", 10: "#2fa36b",
  11: "#3aa8c1", 12: "#2f5fb3", 13: "#1f3a6e", 14: "#6a3fa0", 15: "#a24bd4",
  16: "#e0559b", 17: "#f2a8c6", 18: "#b3567a", 19: "#e6e6e6",
};

export interface GraffitiCatalog {
  skins: CatalogSkin[];
  /** Tab strip, in display order. Empty tabs are dropped by the caller. */
  groups: { value: string; label: string }[];
  /** Colourways in game order, so the dropdown reads red → white, not A→Z. */
  tints: { value: string; label: string; color: string }[];
}

let graffitiCatalog: GraffitiCatalog | null = null;

export function getGraffiti(): GraffitiCatalog {
  if (graffitiCatalog) return graffitiCatalog;
  const graffiti = items.filter((i) => i.type === "graffiti");

  // Which box a spray came in. There is no field for this — the only record is
  // the six graffiti containers' own `contents`, read backwards. Covers 1,042
  // of the 2,205; the tournament sprays are covered by their event instead and
  // the rest genuinely belong to no collection (they get "", same as a
  // capsule-less sticker — see searchAttachments).
  //
  // `contentIds`, not `contents`: the latter asserts the item IS a container
  // (expectContainer in cs2-lib, which throws) and inflates every id into a full
  // item object. All we want is the ids.
  const ids = new Set(graffiti.map((i) => i.id));
  const boxes = new Map<number, string>();
  for (const c of items) {
    if (c.type !== "case") continue;
    const contents = c.contentIds;
    if (!Array.isArray(contents)) continue;
    for (const id of contents) {
      if (ids.has(id) && !boxes.has(id)) boxes.set(id, c.name.replace(/^Container \| /, ""));
    }
  }

  // Colourway names come from the data rather than a table of our own: the
  // parenthesised suffix is the tint's name for all 1,767 tinted sprays, with
  // no untinted spray carrying one. A table would be a second place to keep
  // them right.
  const tintNames = new Map<number, string>();
  const skins = graffiti.map((i) => {
    const tint = i.tintIndex as number | undefined;
    const tintName = tint != null ? /\(([^()]+)\)\s*$/.exec(i.name)?.[1] : undefined;
    if (tint != null && tintName) tintNames.set(tint, tintName);
    return {
      id: i.id,
      name: i.name,
      rarity: i.rarityColor as string,
      image: img(i.imagePath),
      def: i.definitionIndex,
      // Same rule the sticker index uses: a tournament description means it came
      // out of an event capsule, and for graffiti that only ever means a crest.
      group: i.tournamentDescription ? "team" : "art",
      // "Graffiti | Astralis | Atlanta 2017" — the third segment IS the event,
      // and reads far better as a filter value than the tournamentDescription
      // sentence it's taken from ("This item commemorates the 2017 ELEAGUE…").
      collection: (i.tournamentDescription ? i.name.split(" | ")[2] : boxes.get(i.id)) || undefined,
      // 531 designs across 2,205 items: 93 of them exist in all 19 colourways
      // and 438 in exactly one. This is what the sheet stacks on.
      design: i.variantIndex as number | undefined,
      tintName,
    } satisfies CatalogSkin;
  });

  graffitiCatalog = {
    skins,
    groups: GRAFFITI_GROUPS,
    tints: [...tintNames.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([id, label]) => ({ value: label, label, color: GRAFFITI_TINT_HEX[id] ?? "#888888" })),
  };
  return graffitiCatalog;
}

// Resolve items by id. Shareable craft links carry only ids (a URL can't hold
// names and CDN paths for five stickers), so opening one has to turn those ids
// back into renderable items. Search-by-name can't do it: the recipient doesn't
// know the name, that's the whole point of the link.
export function getItemsByIds(ids: number[]): (CatalogSkin & {
  paintMaterial: string | null;
  legacyPaint: boolean;
  model: string | null;
  type: string;
})[] {
  const out = [];
  for (const id of ids) {
    let i;
    try {
      i = CS2Economy.getById(id);
    } catch {
      continue; // a hand-edited or stale id — skip it, don't fail the link
    }
    if (!i) continue;
    out.push({
      id: i.id,
      name: i.name,
      rarity: i.rarityColor as string,
      image: img(i.imagePath),
      paintMaterial: i.materialPath ?? null,
      legacyPaint: !!i.isLegacyModel,
      // A shared craft link rehydrates through here too, so a pet needs its
      // style count and stages or the editor offers it no controls.
      ...petFacts(i),
      model: (i.modelKey as string) ?? null,
      type: i.type as string,
      // Every other catalog projection carries it, and this one dropping it was
      // silently load-bearing: a SHARED craft link rehydrates through here, so
      // the item arrived with no defindex and the editor's "Inspect in game"
      // decided the item couldn't be expressed as a link. The link itself never
      // needed the field — the backend resolves the defindex from item_id — so
      // the only casualty was the button, on the one route where the item comes
      // from a stranger's URL rather than from your own inventory.
      def: i.definitionIndex,
      ...collectionFacet(i),
      ...wearRange(i),
    });
  }
  return out;
}

/**
 * Glove FINISHES — the 94 that exist as items.
 *
 * A glove is never an item without its finish: "Bloodhound Gloves" on its own
 * is the model every Bloodhound finish is painted onto, not something anyone
 * can own. cs2-lib still lists the eight bare models, and the two stock pairs,
 * as glove items; offered here they made the craft sheet a list of things the
 * game has no such item for. The stock pairs are still the slot's default —
 * getDefaults reads them separately — and an owned instance of any of the ten
 * still resolves, since nothing here touches getItem.
 */
export function getGloves(): CatalogSkin[] {
  const base = baseFacts("glove");
  return items
    .filter((i) => i.type === "glove" && !!i.variantIndex)
    .map((i) => ({ ...paintedListing(i), ...base(i) }));
}

/**
 * How you GET a collection — the tab strip on the collections index.
 *
 * Not cosmetic: it is also what decides whether a finish in it can be StatTrak
 * (case) or Souvenir (souvenir package), which is the first thing anyone wants
 * to know about a skin they are about to hunt.
 */
export type CollectionSource = "case" | "souvenir" | "drop";

export interface CatalogCollection {
  /** cs2-lib's own key ("set_bravo_i"). The URL handle, deliberately not the
   *  name: a display name is translated and can be retitled, and a link to a
   *  collection should outlive both. */
  key: string;
  name: string;
  /** The collection's best finish, standing in for the set. NOT cs2-lib's
   *  `collectionImagePath` (the case icon): build-asset-manifest.mjs stages
   *  `imagePath` and nothing else, so the case icons are not on our mirror and
   *  pointing at them would render 94 broken tiles. A case is recognised by its
   *  covert anyway. */
  image: string | null;
  /** That same finish's rarity colour. Shipped so a collection tile and the
   *  collection's hero band are lit like every other tile in the app instead of
   *  being the one grey grid on the screen. It means "the best thing in here",
   *  which is the sense in which a case has a rarity at all. */
  rarity: string | null;
  // NO description, even though cs2-lib carries `collectionDescription`. Two of
  // the 94 have one and both are the ITEM's grant note leaking up ("This item
  // was granted during Operation Bravo to an Operation Bravo Coin owner"), which
  // is not a sentence about the collection at all. A field that is absent 92
  // times and wrong twice is worse than no field.
  source: CollectionSource;
  /** Every finish in it. Shipped with the INDEX rather than behind a second
   *  request because "you own 4 of 17" is then a set intersection against the
   *  inventory the client already holds — no endpoint, no round trip, and no
   *  chance of the badge disagreeing with the page it links to. ~2k ids across
   *  the whole index. */
  itemIds: number[];
}

/**
 * Which container offers which collection.
 *
 * A collection is never marked "souvenir" — its PACKAGES are — so the only
 * record of how you get one is its containers, read backwards off `contentIds`.
 * A collection reachable from a weapon case AND a souvenir package (The Anubis
 * Collection is the one) counts as a case: that is the way you can open it for a
 * StatTrak, which is the stronger fact.
 *
 * `keyOfItem` is the index built by the caller — item id to collection key. The
 * containers only ever list the finishes themselves, so there is no other way
 * back from a `contentIds` entry to the set it belongs to.
 */
function collectionSources(keyOfItem: Map<number, string>): Map<string, CollectionSource> {
  const sources = new Map<string, CollectionSource>();
  for (const c of items) {
    if (c.type !== "case") continue;
    const from: CollectionSource | null =
      c.containerType === CS2ContainerType.WeaponCase
        ? "case"
        : c.containerType === CS2ContainerType.SouvenirCase
          ? "souvenir"
          : null;
    if (!from) continue;
    for (const id of c.contentIds ?? []) {
      const key = keyOfItem.get(id);
      if (key && !(from === "souvenir" && sources.get(key) === "case")) sources.set(key, from);
    }
  }
  return sources;
}

let collectionIndex: CatalogCollection[] | null = null;

/**
 * Every skin collection, in release order.
 *
 * Built from the FINISHES rather than from the containers, because a collection
 * outlives its container: 28 of the 94 come from no container at all (the map
 * collections that only ever dropped in game, and the six timed-drop pools), and
 * reading the case list would simply not have them.
 *
 * Painted finishes only — weapon, knife, glove. Agents carry a `collectionName`
 * too and it faceted their own sheet (see getAgents), but "Broken Fang Agents"
 * is a roster, not a case, and mixing the two here would make the index answer a
 * different question per row.
 */
export function getCollections(): CatalogCollection[] {
  if (collectionIndex) return collectionIndex;
  const byName = new Map<string, CatalogCollection>();
  const keyOfItem = new Map<number, string>();
  // Pass 1 — the items that name their own collection. Insertion order is
  // catalog order, which is roughly release order and reads far better than
  // alphabetical: the Chroma trilogy lands together and the newest sets are at
  // the end, where "what came out recently" expects them.
  for (const i of items) {
    if (i.type !== "weapon" || !i.variantIndex || !i.collectionName) continue;
    const name = i.collectionName as string;
    let entry = byName.get(name);
    if (!entry) {
      byName.set(
        name,
        (entry = {
          key: (i.collectionKey as string) ?? name,
          name,
          image: null,
          rarity: null,
          source: "drop",
          itemIds: [],
        }),
      );
    }
    entry.itemIds.push(i.id);
    keyOfItem.set(i.id, entry.key);
  }
  // Pass 2 — the knives and gloves that belong to exactly one collection. Joined
  // by NAME because that is all `specialIds` can give us; every such collection
  // already exists from pass 1, so a name that misses is a set with no weapons
  // in it and nothing to show.
  for (const i of items) {
    if (i.type !== "melee" && i.type !== "glove") continue;
    const entry = byName.get(specialCollectionOf(i.id));
    if (!entry) continue;
    entry.itemIds.push(i.id);
    keyOfItem.set(i.id, entry.key);
  }
  const sources = collectionSources(keyOfItem);
  const art = new Map(
    items.map((i) => [
      i.id,
      { image: img(i.imagePath), rarity: (i.rarityColor as string) ?? null, rank: rarityRank(i.rarityColor as string) },
    ]),
  );
  for (const entry of byName.values()) {
    entry.source = sources.get(entry.key) ?? "drop";
    // The highest-rarity finish, first one wins. Deterministic on purpose: the
    // tile is the collection's face and it must not change between two requests
    // that returned the same set.
    let best = -1;
    for (const id of entry.itemIds) {
      const a = art.get(id);
      if (a && a.rank > best) {
        best = a.rank;
        entry.image = a.image;
        entry.rarity = a.rarity;
      }
    }
  }
  collectionIndex = [...byName.values()];
  return collectionIndex;
}

/** One collection with its finishes. Null for a key nothing answers to — a
 *  stale link, not an error. */
export function getCollection(key: string): (CatalogCollection & { skins: CatalogSkin[] }) | null {
  const entry = getCollections().find((c) => c.key === key);
  if (!entry) return null;
  // Rarity order is the CLIENT's job (it sorts every catalog it holds whole), so
  // this ships them in the order they were indexed and lets the sheet's own sort
  // control decide — otherwise "Sort · Name" would be sorting a list that had
  // already been reordered on the way out.
  const skins: CatalogSkin[] = [];
  for (const id of entry.itemIds) {
    try {
      const i = CS2Economy.getById(id);
      if (i) skins.push(paintedListing(i));
    } catch {
      continue;
    }
  }
  return { ...entry, skins };
}

export interface RenderTestItem {
  id: number;
  name: string;
  kind: "weapon" | "knife" | "glove";
  model: string;
  paintMaterial: string;
  legacy: boolean;
  rarity: string;
  image: string | null;
}

// Every 3D-renderable painted finish — weapon skins, knife finishes and glove
// finishes — flattened into the minimum a client needs to drive the viewer
// (model + paintMaterial + legacy). This is the work-list the skin test suite
// walks; only `index`-bearing items are finishes (the vanilla base carries no
// paint and nothing to test). Each item's own economy id is the stable render
// key, so a run is resumable and a re-run overwrites in place.
export function getRenderTestCatalog(): RenderTestItem[] {
  const KIND: Record<string, RenderTestItem["kind"]> = {
    weapon: "weapon",
    melee: "knife",
    glove: "glove",
  };
  const out: RenderTestItem[] = [];
  for (const i of items) {
    const kind = KIND[i.type as string];
    if (!kind || !i.variantIndex || !i.modelKey || !i.materialPath) continue;
    out.push({
      id: i.id,
      name: i.name,
      kind,
      model: i.modelKey as string,
      paintMaterial: i.materialPath,
      legacy: !!i.isLegacyModel,
      rarity: i.rarityColor as string,
      image: img(i.imagePath),
    });
  }
  return out;
}

// Default (stock) items for the special slots — cs2-lib marks them `isDefault`.
// Knives/gloves/agents differ per team; Zeus/C4/music kit are global.
export function getDefaults() {
  const lite = (i?: (typeof items)[number]) =>
    i
      ? {
          id: i.id,
          name: i.name,
          image: img(i.imagePath),
          // Music kits only — the one default that needs more than a name and an
          // icon. A default is normally a caption under a picture, but a kit's
          // whole content is a sound, and the icon on its own is a logo for a
          // track with no way to hear it. Everyone starts with the stock kit and
          // most players never change it, so the loadout's kit slot draws THIS
          // far more often than it draws anything crafted. Same guard and same
          // resolver the owned-item shape uses, so the two can't disagree about
          // which track belongs to which kit.
          audio: i.type === "musickit" ? musicAudio(musicIndex(), i.variantIndex) : undefined,
          mvpAudio: i.type === "musickit" ? musicAudio(musicIndex(MUSIC_MVP_INDEX), i.variantIndex) : undefined,
        }
      : null;
  const perTeam = (type: string) => {
    const frees = items.filter((i) => i.type === type && i.isDefault);
    const forTeam = (team: "CT" | "T") =>
      lite(frees.find((i) => teamsOf(i).includes(team)) ?? frees[0]);
    return { CT: forTeam("CT"), T: forTeam("T") };
  };
  // No stock SAS/Phoenix exist as economy items — use the classic-look agent
  // models as the DISPLAY default (display-only; nothing gets equipped).
  const agentDefault = (team: "CT" | "T") => {
    const family = team === "CT" ? "ctm_sas" : "tm_phoenix";
    const preferred = team === "CT" ? "ctm_sas_variantf" : "tm_phoenix_varianth";
    const pool = items.filter((i) => i.type === "agent" && !i.isDefault && (i.modelKey ?? "").includes(family));
    return lite(pool.find((i) => (i.modelKey ?? "").includes(preferred)) ?? pool[0]);
  };
  return {
    knife: perTeam("melee"),
    gloves: perTeam("glove"),
    agent: { CT: agentDefault("CT"), T: agentDefault("T") },
    zeus: lite(items.find((i) => i.type === "weapon" && i.modelKey === "taser" && !i.variantIndex)),
    c4: lite(items.find((i) => i.type === "weapon" && i.loadoutCategory === "c4" && !i.variantIndex)),
    // Two kits carry `isDefault` — the CS2 theme and the CS:GO one it replaced —
    // and the first is the one the game actually issues.
    musickit: lite(items.find((i) => i.type === "musickit" && i.isDefault)),
  };
}

// Exact-name lookup (market_hash_name minus StatTrak/Souvenir/star prefixes and
// the wear suffix) — used by the Steam inventory import.
let nameIndex: Map<string, number> | null = null;
export function getItemIdByName(name: string): number | null {
  if (!nameIndex) {
    nameIndex = new Map();
    for (const i of items) {
      if (!nameIndex.has(i.name)) nameIndex.set(i.name, i.id);
    }
    // A handful of catalog names carry doubled spaces (old Katowice stickers,
    // "Ground Rebel  | Elite Crew"); index a collapsed alias in a second pass
    // so exact names always win over aliases.
    for (const i of items) {
      const collapsed = i.name.replace(/\s{2,}/g, " ");
      if (!nameIndex.has(collapsed)) nameIndex.set(collapsed, i.id);
    }
  }
  return nameIndex.get(name) ?? nameIndex.get(name.replace(/\s{2,}/g, " ")) ?? null;
}

// Steam's market_hash_name omits the type prefix cs2-lib bakes into non-weapon
// names: "Kilowatt Case" is "Container | Kilowatt Case", "2025 Service Medal"
// is "Collectible | 2025 Service Medal", and agents drop "Agent | " entirely.
// Weapons/stickers/music kits/patches already match verbatim, so try the raw
// name (and its ★ knife/glove form) first, then each known prefix. Sealed
// graffiti is its own rename: "Sealed Graffiti | X" vs "Graffiti | X", with an
// optional tint suffix the catalog may not carry.
const STEAM_NAME_PREFIXES = ["Agent", "Container", "Collectible", "Key", "Tool"];
export function getItemIdBySteamName(name: string): number | null {
  const direct = getItemIdByName(name) ?? getItemIdByName(`★ ${name}`);
  if (direct != null) return direct;
  for (const prefix of STEAM_NAME_PREFIXES) {
    const id = getItemIdByName(`${prefix} | ${name}`);
    if (id != null) return id;
  }
  if (name.startsWith("Sealed Graffiti | ")) {
    const unsealed = name.replace(/^Sealed /, "");
    return (
      getItemIdByName(unsealed) ??
      getItemIdByName(unsealed.replace(/ \([^)]+\)$/, ""))
    );
  }
  return null;
}

/** The five wear brackets Steam prints after a market name. */
export const STEAM_WEAR_TIERS = ["Factory New", "Minimal Wear", "Field-Tested", "Well-Worn", "Battle-Scarred"] as const;
export type SteamWearTier = (typeof STEAM_WEAR_TIERS)[number];
const STEAM_WEAR_RE = new RegExp(` \\((${STEAM_WEAR_TIERS.join("|")})\\)$`);

/**
 * A Steam `market_hash_name`, taken apart into the catalog item plus the two
 * facts the name itself carries.
 *
 * Steam's name is the item name with four decorations bolted on: `★` for a
 * knife or glove, `StatTrak™ `/`Souvenir ` for the variant, and a wear bracket
 * in trailing parentheses. cs2-lib carries none of those — StatTrak and float
 * are attributes of the OWNED copy, not of the catalog entry — so all four have
 * to come off before the lookup, and two of them are worth keeping.
 *
 * Here rather than inline in the import route because it is the whole answer to
 * "does a Steam inventory of X actually land in ours", and that is a question
 * worth being able to ask without booting a server — see
 * tools/steam-sync-coverage.ts, which sweeps every family in the catalog
 * through this and `isOwnable`.
 */
export function parseSteamMarketName(marketHashName: string): {
  /** The catalog id, or null when nothing in the economy answers to this name. */
  itemId: number | null;
  /** The name after the decorations came off — what got looked up. */
  name: string;
  stattrak: boolean;
  /** Souvenir variant. A price feed keys on it (a Souvenir AWP is a different
   *  market item from a plain one and trades nothing like it), and the import
   *  keeps it on the finishes that can be one. A loose highlight charm is
   *  "Souvenir Charm | …" too, which is NOT a souvenir weapon — see `highlight`. */
  souvenir: boolean;
  wearTier: SteamWearTier | null;
  /** A highlight-reel charm: Steam names the highlight after the charm
   *  ("Charm | Austin 2025 Highlight | flameZ Double Dust II Kill"), cs2-lib
   *  keeps it as an attribute of "Charm | Austin 2025 Highlight". */
  highlight?: number;
} {
  let name = marketHashName
    .replace(/^★ /, "")
    .replace(/^StatTrak™ /, "")
    .replace(/^Souvenir /, "");
  const wearMatch = STEAM_WEAR_RE.exec(name);
  const wearTier = (wearMatch?.[1] as SteamWearTier | undefined) ?? null;
  if (wearMatch) name = name.slice(0, -wearMatch[0].length);
  let itemId = getItemIdBySteamName(name);
  let highlight: number | undefined;
  if (itemId == null && name.startsWith("Charm | ")) {
    // Longest charm name first, the rest is the highlight's.
    const parts = name.split(" | ");
    for (let end = parts.length - 1; end > 1 && itemId == null; end--) {
      const charm = getItemIdByName(parts.slice(0, end).join(" | "));
      const hit = charm != null ? highlightIdByName(charm, parts.slice(end).join(" | ")) : undefined;
      if (hit != null) {
        itemId = charm;
        highlight = hit;
      }
    }
  }
  return {
    itemId,
    ...(highlight != null ? { highlight } : {}),
    name,
    // `★ StatTrak™ ` for knives and gloves — the star comes off first above, so
    // one prefix test covers both forms.
    stattrak: marketHashName.startsWith("StatTrak™ ") || marketHashName.startsWith("★ StatTrak™ "),
    souvenir: marketHashName.startsWith("Souvenir "),
    wearTier,
  };
}

/**
 * A float's wear bracket — the half of a market name our owned rows don't store.
 *
 * Steam prices per BRACKET, not per float, so pricing an owned item means
 * putting its float back in the bracket it came from. The boundaries are the
 * ones the UI already draws (`WEAR_STOPS` in src/itemVisuals.ts) and they must
 * stay in step with it: a tile captioned "Field-Tested" next to a Well-Worn
 * price is a bug nobody would think to look for.
 *
 * cs2-lib disagrees in two thin bands — its FT tops out at 0.37 and WW at 0.44,
 * against the commonly documented 0.38 / 0.45 used here. items_game.txt does not
 * define the tiers (they are client-side), so the archive cannot settle it; see
 * the cs2-lib adoption audit. Only floats in (0.37, 0.38] and (0.44, 0.45] are
 * affected, and both readers agreeing matters more than which one is right.
 */
// Exported because the SAME boundaries have to exist in SQL — the price join
// buckets a float in Postgres, not in JS (see wearTierSql in prices.ts). One
// array, two readers, so the two can't drift into disagreeing about what a 0.4
// float is worth.
export const WEAR_TIER_BOUNDS = [0.07, 0.15, 0.38, 0.45] as const;

const WEAR_TIER_MAX: readonly (readonly [SteamWearTier, number])[] = STEAM_WEAR_TIERS.map(
  (tier, i) => [tier, WEAR_TIER_BOUNDS[i] ?? Infinity] as const,
);

/** Null for an item with no float at all (agents, music kits, pins) — those
 *  price under a bare name with no bracket, which is exactly `null` here. */
export function wearTierOf(wear: number | null | undefined): SteamWearTier | null {
  if (wear == null || !Number.isFinite(wear)) return null;
  // The last entry's max is Infinity, so the find always matches — the `??` is
  // there for the type checker, not for a gap in the bracket table.
  return (WEAR_TIER_MAX.find(([, max]) => wear < max) ?? WEAR_TIER_MAX[WEAR_TIER_MAX.length - 1])[0];
}

/** Tier as a small int, so it can be a NOT NULL primary-key column. -1 is "this
 *  name carries no wear bracket", which a nullable column could not express
 *  inside a PK. */
export const wearTierIndex = (tier: SteamWearTier | null) =>
  tier === null ? -1 : STEAM_WEAR_TIERS.indexOf(tier);

/**
 * The id of a specific VARIANT — "Skeleton Knife | Doppler" + "Ruby".
 *
 * The mirror image of priceGroupId, and the reason both exist: Steam sells every
 * Doppler phase under one market name, but a real market does not. Skinport
 * prices Ruby at four times Phase 1, and its listings carry the phase in a
 * `version` field whose values ("Phase 1".."Phase 4", Ruby, Sapphire, Emerald,
 * Black Pearl) are exactly cs2-lib's `alternateName`. So when a source bothers
 * to distinguish them, so do we — collapsing there would show a Ruby owner a
 * Phase 1 price, which is not a rounding error, it is $1,800.
 */
let variantIndex: Map<string, number> | null = null;
export function getItemIdByVariant(name: string, variant: string): number | null {
  if (!variantIndex) {
    variantIndex = new Map();
    for (const i of items) {
      if (!i.alternateName) continue;
      const key = `${i.name}\u0000${i.alternateName}`;
      if (!variantIndex.has(key)) variantIndex.set(key, i.id);
    }
  }
  return variantIndex.get(`${name}\u0000${variant}`) ?? null;
}

/**
 * The id a price is filed under for this item.
 *
 * `nameIndex` keeps the FIRST id for each name, so every item that shares a name
 * with another collapses onto one id going in — and a price feed, which is keyed
 * by name, can only ever produce that canonical id. Coming back out we hold a
 * specific id (the user owns Doppler *Phase 3*, id 1231, not the id the feed
 * matched), so the lookup has to collapse the same way or 398 catalog items —
 * every Doppler/Gamma Doppler phase and a pile of collectibles — silently price
 * as "no data".
 *
 * That collapse is not a loss of fidelity we chose: Steam's own market_hash_name
 * has no phase in it either, so Ruby and Phase 1 trade under one listing there
 * too. We are reproducing the market's resolution, not throwing ours away.
 */
export function priceGroupId(itemId: number): number {
  const name = getItem(itemId)?.name;
  return (name ? getItemIdByName(name) : null) ?? itemId;
}

/**
 * What a user is allowed to OWN, which is not the same as what they can equip.
 *
 * This gate used to be `slotForItem`, i.e. "can it go in a loadout slot" — and
 * that answers null for stickers, patches and charms, so an attachment could
 * never become an owned instance at all. The consequence was quiet and wrong:
 * an attachment is stored on the weapon as a bare catalog id, so the sticker on
 * your AK was not a thing you owned, could not be edited on its own, and could
 * not carry its own scratch.
 *
 * EQUIPPING is still gated, independently and where it belongs — resolveEquip
 * type-checks the item against the slot, so a slotless instance simply has
 * nowhere to go. Nothing here can put a sticker in a rifle slot.
 *
 * Still a whitelist rather than "anything in the catalog": cases, keys and
 * tools resolve to real items and are not things this app models. Pins and
 * medals came off that list when the collectible slot shipped — they own a slot
 * now, so slotForItem lets them through without an entry here.
 *
 * Lives beside parseSteamMarketName because together they ARE the Steam import
 * gate, and one of the two moving without the other is exactly how a family
 * goes missing silently.
 */
const OWNABLE_TYPES = new Set(["sticker", "patch", "keychain"]);
export const isOwnable = (id: number) =>
  !!slotForItem(id) || OWNABLE_TYPES.has(getItem(id)?.type as string);

/**
 * Every economy item, as the three fields an audit needs.
 *
 * Exists so tools/steam-sync-coverage.ts can sweep the whole catalog without
 * importing cs2-lib itself. That matters for the same reason main.ts doesn't:
 * a second reader of the economy is how the 9.0.0 field renames got half-applied
 * and silently blanked the live textures. One reader, and everything else asks
 * it — including the thing whose job is to notice when it breaks.
 */
export const catalogSummary = (): { id: number; name: string; type: string }[] =>
  items.map((i) => ({ id: i.id, name: i.name, type: i.type as string }));

export interface CaseCatalogRow {
  id: number;
  def_index: number | null;
  paint_index: number | null;
  name: string;
  alt_name: string | null;
  kind: "weapon" | "knife" | "glove";
  model: string | null;
  teams: ("CT" | "T")[];
  rarity_color: string | null;
  image: string | null;
  collection: string | null;
  wear_min: number | null;
  wear_max: number | null;
  seed_min: number | null;
  seed_max: number | null;
}

/** What a cases plugin may put in a case: weapon finishes, knives and glove
 *  finishes that have artwork. Served by backend/src/cases.ts. */
export function getCaseCatalog(): CaseCatalogRow[] {
  return items
    .filter(
      (i) =>
        !!i.imagePath &&
        ((i.type === "weapon" && !!i.variantIndex) ||
          (i.type === "melee" && !i.isDefault) ||
          (i.type === "glove" && !!i.variantIndex)),
    )
    .map((i) => {
      const range = wearRange(i);
      return {
        id: i.id,
        def_index: i.definitionIndex ?? null,
        paint_index: i.variantIndex ?? null,
        name: i.name,
        alt_name: i.alternateName ?? null,
        kind: i.type === "melee" ? "knife" : i.type === "glove" ? "glove" : "weapon",
        model: i.modelKey ?? null,
        teams: teamsOf(i),
        rarity_color: (i.rarityColor as string) ?? null,
        image: img(i.imagePath),
        collection: collectionOf(i) || null,
        wear_min: range.wearMin ?? null,
        wear_max: range.wearMax ?? null,
        seed_min: range.seedMin ?? null,
        seed_max: range.seedMax ?? null,
      };
    });
}

export interface WeaponCaseRow {
  id: number;
  name: string;
  image: string | null;
  contentIds: number[];
  specialIds: number[];
}

/** The real CS2 weapon cases, newest first (catalog order is release order).
 *  A real case opens with a key and holds Mil-Spec or better only, which
 *  leaves out collection packages and the sealed terminals. */
export function getWeaponCases(): WeaponCaseRow[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const milSpec = CS2RarityColorOrder["#4b69ff"];
  const caseGrade = (id: number) => rarityRank(byId.get(id)?.rarityColor ?? "") >= milSpec;
  return items
    .filter(
      (i) =>
        i.type === "case" &&
        i.containerType === CS2ContainerType.WeaponCase &&
        i.definitionIndex != null &&
        (i.keyIds?.length ?? 0) > 0 &&
        (i.contentIds ?? []).every(caseGrade),
    )
    .map((i) => ({
      id: i.definitionIndex as number,
      name: i.name.replace(/^Container \| /, ""),
      image: img(i.imagePath),
      contentIds: [...(i.contentIds ?? [])],
      specialIds: [...(i.specialIds ?? [])],
    }))
    .reverse();
}

const baseWeapon = (model: string) =>
  items.find((i) => i.type === "weapon" && i.modelKey === model && !i.variantIndex);

// Per-weapon sticker offset bounds from the game schema (offsets are relative
// to each sticker slot's default position). Null for models without them.
export function getStickerBounds(model: string): { x: [number, number]; y: [number, number] } | null {
  const bounds = baseWeapon(model)?.getStickerOffsetBounds();
  if (
    bounds?.x.min == null ||
    bounds.x.max == null ||
    bounds.y.min == null ||
    bounds.y.max == null
  ) {
    return null;
  }
  return { x: [bounds.x.min, bounds.x.max], y: [bounds.y.min, bounds.y.max] };
}

// NO getCharmBounds here on purpose, even though cs2-lib 9 exposes
// `getKeychainPositionBounds()` and it is accurate (checked on all 34 weapons
// that carry it: 20 identical to ours, 14 looser by at most 0.561").
//
// It is the wrong SHAPE, not wrong numbers. It flattens the model's
// KeychainMarkup quads into one axis-aligned box, and a box has no surface to
// sit a charm on. We read the same block ourselves and keep the quads — see
// getCharmMarkup / charmBounds in stickerMarkup.ts.

export function getItem(id: number) {
  try {
    const i = CS2Economy.getById(id);
    if (!i) {
      return null;
    }
    return {
      id: i.id,
      name: i.name,
      altName: i.alternateName ?? null,
      image: img(i.imagePath),
      rarity: i.rarityColor as string,
      model: i.modelKey,
      category: i.loadoutCategory,
      type: i.type,
      teams: teamsOf(i),
      def: i.definitionIndex,
      index: i.variantIndex,
      tint: i.tintIndex,
      /**
       * The sticker a Sticker Slab charm DISPLAYS, as a sticker-kit index.
       *
       * 10.5k of the 10.6k charms are slabs, and a slab is one model wearing one
       * sticker — the charm's own index only picks the slab, so without this the
       * game has no idea which art goes on it. It rides out to the CS2 server as
       * the `keychain slot N sticker` attribute; see the v5 equipped feed.
       */
      stickerIndex: i.displayedSticker?.variantIndex,
      /**
       * What this item ACTUALLY has, per item rather than per type.
       *
       * The editor used to decide from the cs2-lib TYPE alone, which is right
       * for most things and wrong for every vanilla weapon: an unpainted Desert
       * Eagle is `type: "weapon"`, so it was offered a float, a pattern and
       * StatTrak — 68 items with none of the three. `wearMin`/`wearMax` matter
       * even more: 1,683 of 2,106 finishes are narrower than 0..1, so the
       * editor's full-range slider could build a Blaze at 0.9.
       */
      hasWear: i.hasWear(),
      hasSeed: i.hasSeed(),
      hasStatTrak: i.hasStatTrak(),
      hasNameTag: i.hasNameTag(),
      /**
       * Can this finish be a Souvenir (cs2-lib 9.10)? Every painted gun can:
       * besides the souvenir packages that drop it, cs2-lib counts the events
       * whose souvenirs are crafted (Cologne 2026) as a source for any finish.
       * Asked of weapons only — it walks the souvenir index, and getItem runs
       * for every sticker on every row.
       */
      hasSouvenir: i.type === "weapon" ? i.hasSouvenir() : false,
      /**
       * A highlight-reel charm (Austin 2025, Budapest 2025, Cologne 2026):
       * one charm entry whose look is picked by WHICH highlight it carries, the
       * way a slab's is picked by its sticker. It has no pattern of its own —
       * cs2-lib 9.10 turned hasSeed off for these.
       */
      hasHighlights: i.type === "keychain" ? i.hasHighlights() : false,
      wearMin: i.hasWear() ? i.getMinimumWear() : undefined,
      wearMax: i.hasWear() ? i.getMaximumWear() : undefined,
      seedMin: i.hasSeed() ? i.getMinimumSeed() : undefined,
      seedMax: i.hasSeed() ? i.getMaximumSeed() : undefined,
      // Agents only, null for everything else: how many patches this model can
      // actually carry. The craft page opens an OWNED item through here, so
      // without it the form falls back to five slots — wrong for 62 of 63.
      patchSlots: i.type === "agent" ? patchSlotsSync(i.modelKey as string) : null,
      // Same two the graffiti catalog derives, under the same names, so the
      // OWNED list can stack colourways exactly the way the craft grid does.
      // `index` and `tint` are already right here, but they're the game's
      // vocabulary and the sheet speaks design/tintName.
      design: i.type === "graffiti" ? (i.variantIndex as number | undefined) : undefined,
      tintName: i.type === "graffiti" ? /\(([^()]+)\)\s*$/.exec(i.name)?.[1] : undefined,
      paintMaterial: i.materialPath ?? null,
      legacyPaint: !!i.isLegacyModel,
      // Pets only: style count and life stages — the same facts the listing
      // carries (petFacts), spelled out because a spread of optional keys does
      // not survive the union collectionFacet makes of this object's type.
      styleCount: petFacts(i).styleCount,
      upgradeLevels: petFacts(i).upgradeLevels,
      defaultUpgradeLevel: petFacts(i).defaultUpgradeLevel,
      // Music kits only. This is the resolver every OWNED instance comes
      // through, so without it a kit would preview in the picker (which reads
      // the catalog listing) and fall silent the moment it was yours.
      audio: i.type === "musickit" ? musicAudio(musicIndex(), i.variantIndex) : undefined,
      mvpAudio: i.type === "musickit" ? musicAudio(musicIndex(MUSIC_MVP_INDEX), i.variantIndex) : undefined,
      // This is the resolver every OWNED instance comes through, so it is what
      // lets the inventory grid and the loadout sheet sort by collection at all
      // — the catalog listings alone only cover things you haven't crafted yet.
      ...collectionFacet(i),
      ...(capsuleOf(i) ? { capsule: capsuleOf(i) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Normalise-then-validate the four scalar attributes a craft carries.
 *
 * These used to go into the database completely unchecked — `wear ?? null` and
 * straight into the INSERT — and from there into the v5 feed the CS2 server
 * applies and into inspect links. cs2-lib knows the real answer PER ITEM, which
 * a range check of our own never could:
 *
 *   - 1,683 of the 2,106 paintable items have a NARROWED float range. Desert
 *     Eagle | Blaze is [0, 0.08]; the editor's 0..1 slider let you build one at
 *     0.9, which is not an item that can exist.
 *   - seed runs 1..1000 for a finish and 1..100,000 for a charm.
 *   - a vanilla (unpainted) weapon has no float, no pattern and no StatTrak at
 *     all — 68 items our type-level gates offered all three to.
 *
 * REJECT AN IMPOSSIBLE VALUE, DROP AN IMPOSSIBLE ATTRIBUTE. Those are two
 * different mistakes and only the first is the caller's; see the long note on
 * the wear block for why treating them alike bricked crafting for every item
 * without a float.
 *
 * TRUNCATE BEFORE VALIDATING, which is the order upstream uses too. cs2-lib
 * requires the value to sit exactly on the attribute's quantization step, and
 * an 0.01 slider in a browser emits 0.30000000000000004 — rejecting that would
 * be rejecting the user's own honest input. Truncation is what the game does to
 * it anyway.
 *
 * Returns the CLEANED values alongside the error, so callers store what was
 * validated rather than what arrived.
 */
export interface CraftAttrs {
  wear?: number | null;
  seed?: number | null;
  stattrak?: boolean | null;
  nametag?: string | null;
  /** Pets. null is a VALUE here — "the stock look" / "the default stage" — so,
   *  unlike the scalars above, a cleaned null is written, and only a key the
   *  request never sent is left alone. */
  style?: number | null;
  upgrade_level?: number | null;
  /** Weapons that can be one (getItem's hasSouvenir). Exclusive with StatTrak:
   *  the game gives an item one quality, and 12 (Souvenir) is not 9 (StatTrak). */
  souvenir?: boolean | null;
  /** A highlight-reel charm crafted on its own: which highlight it carries, as
   *  the highlight's economy id. A charm hanging off a gun carries its own in
   *  charm_offset instead — see linkAttachments. */
  highlight?: number | null;
}
export function validateCraftAttrs(
  itemId: number,
  attrs: CraftAttrs,
): { error: string } | { clean: CraftAttrs } {
  let item;
  try {
    item = CS2Economy.getById(itemId);
  } catch {
    return { error: "Unknown item." };
  }
  const clean: CraftAttrs = {};

  // A sticker's scratch rides the same column as a weapon's float but is a
  // different attribute with a coarser step — see hasScratch in itemVisuals.
  const scratch = item.isSticker();

  // An attribute the item CANNOT have is dropped, not rejected.
  //
  // The craft form is one shape for every item and posts all four scalars every
  // time, starting at the form's neutral defaults — wear 0, seed 1. On a medal
  // that 0 is the ABSENCE of a control, not the user asking for a float, and
  // turning it into "2025 Service Medal has no float." made every non-paintable
  // item uncraftable: collectibles, agents, music kits, graffiti and patches all
  // come through here carrying the same neutral pair.
  //
  // Dropping means leaving the key UNSET rather than writing null, which is the
  // update route's "the request never sent this" — see the COALESCE contract in
  // main.ts. A craft stores NULL (the only thing the column can honestly hold
  // for an item with no such attribute) and an edit leaves the column alone.
  //
  // The RANGE checks below stay strict, and that is the half that was worth
  // having: those are values the user really did choose on an item that really
  // does have the attribute, and they ride out to the game server.
  if (attrs.wear != null && (item.hasWear() || scratch)) {
    if (!Number.isFinite(attrs.wear)) return { error: "That float isn't a number." };
    const wear = truncateToFactor(attrs.wear, scratch ? CS2_STICKER_WEAR_FACTOR : CS2_WEAR_FACTOR);
    if (scratch) {
      if (wear < 0 || wear > 1) return { error: "A sticker's scratch runs from 0 to 1." };
    } else if (!CS2Economy.safeValidateWear(wear, item)) {
      return {
        error: `${item.name} only exists between ${item.getMinimumWear()} and ${item.getMaximumWear()}.`,
      };
    }
    clean.wear = wear;
  }

  if (attrs.seed != null && item.hasSeed()) {
    if (!CS2Economy.safeValidateSeed(attrs.seed, item)) {
      return {
        error: `${item.name}'s pattern runs from ${item.getMinimumSeed()} to ${item.getMaximumSeed()}.`,
      };
    }
    clean.seed = attrs.seed;
  }

  if (attrs.stattrak) {
    if (!item.hasStatTrak()) return { error: `${item.name} can't be StatTrak™.` };
    clean.stattrak = true;
  } else if (attrs.stattrak != null) {
    clean.stattrak = false;
  }

  // Souvenir. Rejected (not dropped) on a finish that cannot be one, the same as
  // StatTrak above: a Souvenir toggle is only drawn where hasSouvenir says so, so
  // a `true` on anything else is a request for an item that cannot exist. The
  // STICKERS a souvenir carries are checked where the stickers are, in main.ts
  // (checkAttachments), because this function never sees them.
  if (attrs.souvenir) {
    if (!item.hasSouvenir()) return { error: `${item.name} doesn't come as a Souvenir.` };
    if (clean.stattrak) return { error: "A Souvenir can't also be StatTrak™." };
    clean.souvenir = true;
  } else if (attrs.souvenir != null) {
    clean.souvenir = false;
  }

  // A highlight is only an attribute of a highlight charm; on anything else it
  // is dropped like any other attribute the item does not have. Not REQUIRED on
  // one here, although cs2-lib's own rule requires it: rows written before
  // 9.10 carry none, and the readers fall back to the charm's first highlight
  // (highlightFor) rather than lose the charm.
  if (attrs.highlight != null && item.isKeychain() && item.hasHighlights()) {
    if (!CS2Economy.safeValidateHighlight(attrs.highlight, item)) {
      return { error: `That highlight isn't one of ${item.name}'s.` };
    }
    clean.highlight = attrs.highlight;
  }

  if (attrs.nametag != null) {
    // trimNameTag turns "   " into undefined, which is the difference between
    // "named with spaces" and "not named".
    const tag = CS2Economy.trimNameTag(attrs.nametag);
    if (tag !== undefined && !CS2Economy.safeValidateNameTag(tag, item)) {
      return {
        error: item.hasNameTag()
          ? "A name tag is up to 20 characters and can't start with a space."
          : `${item.name} can't take a name tag.`,
      };
    }
    clean.nametag = tag ?? null;
  }

  // Pets. Same drop-don't-reject rule as above for an item without the
  // attribute; cs2-lib's own validators for the range, since the game reads
  // both straight off the econ item (style picks a material group by name, the
  // stage picks the model).
  if (attrs.style !== undefined && item.hasStyle()) {
    if (attrs.style !== null && !CS2Economy.safeValidateStyle(attrs.style, item)) {
      return { error: `${item.name} comes in styles 1 to ${item.getStyleCount()}.` };
    }
    clean.style = attrs.style;
  }
  if (attrs.upgrade_level !== undefined && item.hasUpgradeLevel()) {
    if (attrs.upgrade_level !== null && !CS2Economy.safeValidateUpgradeLevel(attrs.upgrade_level, item)) {
      return { error: `${item.name} can't be raised to that stage.` };
    }
    // The pet's own default is stored as "unset", the way upstream does it, so a
    // later cs2-lib that moves the default carries every untouched pet with it.
    clean.upgrade_level = attrs.upgrade_level === item.getDefaultUpgradeLevel() ? null : attrs.upgrade_level;
  }

  return { clean };
}

/**
 * Can a stored row for this item legitimately HOLD a float / a pattern?
 *
 * The same rule the drop above applies, exported for the rows written before it
 * existed: crafting a medal, an agent, a graffiti or a music kit used to write
 * the craft form's neutral wear 0 / seed 1 into columns those items have no
 * attribute for, and a 0 float is not "no float" — it reads as Factory New to
 * anything that sorts or renders on the column. See dropImpossibleScalars.
 *
 * A STICKER holds a wear: that column carries its SCRATCH, which is a real
 * attribute with a real value (see the scratch branch in validateCraftAttrs).
 *
 * An id the economy doesn't know answers TRUE, which is the safe direction for
 * the only caller: a row we cannot interpret is not a row to strip data off.
 */
function storedAttr(id: number, has: (i: (typeof items)[number]) => boolean): boolean {
  try {
    return has(CS2Economy.getById(id));
  } catch {
    return true;
  }
}
export const itemStoresWear = (id: number) => storedAttr(id, (i) => i.hasWear() || i.isSticker());
export const itemStoresSeed = (id: number) => storedAttr(id, (i) => i.hasSeed());

/** StatTrak counts come back from the game server, so they get the same
 *  treatment as anything else crossing the wire. */
export const clampStatTrakCount = (n: number) =>
  Math.min(CS2_MAX_STATTRAK, Math.max(0, Math.floor(n)));

/**
 * The grid and range the game stores each sticker attribute on.
 *
 * Re-exported rather than re-typed so there is one source for numbers that have
 * to match the game exactly: a rotation off the 0.5° step or an offset off the
 * 1e-4 grid does not round-trip through an inspect link, and the placement the
 * user saved comes back as a slightly different one.
 *
 * `main.ts` cannot import cs2-lib itself without becoming a third reader of the
 * economy (see the 9.0.0 bump, where the second reader was missed and silently
 * wiped the live textures), so it goes through here.
 */
export const STICKER_LIMITS = {
  offsetFactor: CS2_STICKER_OFFSET_FACTOR,
  wearFactor: CS2_STICKER_WEAR_FACTOR,
  rotationMin: CS2_MIN_STICKER_ROTATION,
  rotationMax: CS2_MAX_STICKER_ROTATION,
  rotationStep: CS2_STICKER_ROTATION_STEP,
  maxStickers: CS2_MAX_STICKERS,
  maxPatches: CS2_MAX_PATCHES,
  maxKeychains: CS2_MAX_KEYCHAINS,
} as const;

export const CHARM_LIMITS = {
  offsetFactor: CS2_KEYCHAIN_POSITION_FACTOR,
  seedMin: CS2_MIN_KEYCHAIN_SEED,
  seedMax: CS2_MAX_KEYCHAIN_SEED,
} as const;

/**
 * The anchor a sticker in `slot` is drawn on, for the plugin's `schema` and the
 * inspect protobuf's `slot`. A stack deeper than the body's anchors (the fifth
 * sticker on the 16 four-anchor weapons) has no anchor of its own, so the
 * schema has to name the one it shares. It goes on anchor 0 because that
 * is where the viewer draws it (slotMarkup's firstAnchor in viewer3d.ts), and
 * its stored x/y are relative to that anchor — change one, change both.
 */
export function stickerSchemaFor(itemId: number, slot: number): number {
  try {
    return slot < CS2Economy.getById(itemId).getStickerSchemaCount() ? slot : 0;
  } catch {
    return slot;
  }
}

// ---- Souvenirs and highlight reels (cs2-lib 9.10) ---------------------------
//
// Upstream added both in cs2-inventory-simulator#724 and the server plugin in
// cs2-ss2-inventory-simulator#64: a souvenir weapon goes out as `souvenir: true`
// (econ quality 12), and a highlight-reel charm as `keychains[].highlight` (the
// highlight's variant index, written as "keychain slot N highlight").

/**
 * Why a souvenir's stickers are not a souvenir's, or null when they are.
 *
 * cs2-lib's rule: every sticker comes from ONE source (a souvenir package, or an
 * event whose souvenirs are crafted), with at most one event sticker, one map
 * sticker and one autograph, and no more than two teams between the team logos
 * and the autograph's team. No stickers at all is a valid souvenir too.
 */
export function souvenirStickersError(itemId: number, stickerIds: number[]): string | null {
  let item;
  try {
    item = CS2Economy.getById(itemId);
  } catch {
    return "Unknown item.";
  }
  if (!item.hasSouvenir()) return `${item.name} doesn't come as a Souvenir.`;
  if (CS2Economy.safeValidateSouvenir(true, item, stickerIds)) return null;
  return "A Souvenir's stickers come from one event: two teams, one event sticker, one map and at most one autograph.";
}

export interface SouvenirSticker {
  id: number;
  name: string;
  image: string | null;
}
export interface HighlightOption {
  id: number;
  name: string;
  description: string | null;
  /** The clip, on Valve's own CDN. Linked from the picker, never embedded. */
  video: string | null;
  /** "MOUZ vs Vitality", from the two team stickers the highlight names. */
  matchup: string | null;
  /** The charm this highlight belongs to. */
  charmId: number;
  /** In a souvenir source only: the two TEAM ids the highlight fixes. */
  teams?: number[];
}
export interface SouvenirSource {
  eventId: number;
  /** "ESL One Cologne 2014 Overpass Souvenir Package", or the event's name for
   *  one whose souvenirs are crafted rather than dropped. */
  name: string;
  image: string | null;
  /** A package drops ONE map's sticker; a crafted souvenir picks any. */
  fixedMap: boolean;
  event: number[];
  maps: number[];
  teams: { id: number; sticker: number; autographs: number[] }[];
  /** Highlight packages (Austin 2025, Budapest 2025): picking a highlight
   *  fixes the two teams and hangs its charm on the gun. */
  highlights: HighlightOption[];
}

/** "Sticker | MOUZ (Gold) | Austin 2025" -> "MOUZ": the team, without the
 *  finish the event printed its logo in. */
const teamOfSticker = (name: string) => (name.split(" | ")[1] ?? name).replace(/\s*\([^)]*\)$/, "");

function highlightOption(h: (typeof items)[number]): HighlightOption {
  const teams = (h.teamStickerIds ?? []).map((id) => {
    try {
      return teamOfSticker(CS2Economy.getById(id).name);
    } catch {
      return null;
    }
  });
  return {
    id: h.id,
    name: h.name,
    description: (h.description as string | undefined) ?? null,
    video: typeof h.videoUrl === "string" ? h.videoUrl : null,
    matchup: teams.length === 2 && teams.every(Boolean) ? `${teams[0]} vs ${teams[1]}` : null,
    charmId: h.parentId as number,
  };
}

/**
 * Everything the souvenir editor offers for one finish, or null when it cannot
 * be a souvenir. Stickers are sent ONCE, by id, beside sources that name them:
 * the Dragon Lore has eleven sources and about a thousand sticker references,
 * most of them the same few hundred stickers.
 *
 * Newest event first — that is the one the editor opens on.
 */
export function getSouvenirOptions(itemId: number): { sources: SouvenirSource[]; stickers: Record<number, SouvenirSticker> } | null {
  let item;
  try {
    item = CS2Economy.getById(itemId);
  } catch {
    return null;
  }
  if (item.type !== "weapon" || !item.hasSouvenir()) return null;
  const stickers: Record<number, SouvenirSticker> = {};
  const take = (s: (typeof items)[number]) => {
    stickers[s.id] ??= { id: s.id, name: s.name, image: img(s.imagePath) };
    return s.id;
  };
  const sources = item.getSouvenirSources().map((source): SouvenirSource => {
    const first = source.teams[0]?.sticker;
    return {
      eventId: source.eventId,
      name: source.container
        ? source.container.name.replace(/^Container \| /, "")
        : ((first?.categoryName as string | undefined) ?? `Event ${source.eventId}`),
      image: img((source.container ?? first)?.imagePath),
      fixedMap: source.container !== undefined,
      event: source.eventStickers.map(take),
      maps: source.mapStickers.map(take),
      teams: source.teams.map((team) => ({ id: team.id, sticker: take(team.sticker), autographs: team.autographs.map(take) })),
      highlights: source.highlights.map((h) => ({
        ...highlightOption(h),
        teams: (h.teamStickerIds ?? [])
          .map((sid) => source.teams.find((team) => team.sticker.id === sid)?.id)
          .filter((id): id is number => id != null),
      })),
    };
  });
  sources.sort((a, b) => b.eventId - a.eventId);
  return { sources, stickers };
}

/** A highlight charm's highlights, or null for any other item. */
export function getCharmHighlights(charmId: number): HighlightOption[] | null {
  try {
    const charm = CS2Economy.getById(charmId);
    if (!charm.isKeychain() || !charm.hasHighlights()) return null;
    return charm.getHighlights().map(highlightOption);
  } catch {
    return null;
  }
}

/**
 * The highlight a charm actually carries: the stored one when it is the charm's
 * own, else the charm's FIRST highlight, else undefined for an ordinary charm.
 *
 * The fallback is not a nicety. cs2-lib 9.10 made a highlight REQUIRED on these
 * charms, and its repairInventoryItem now deletes a highlight charm that has
 * none — so every Austin 2025 / Cologne 2026 Highlight charm saved before the
 * bump would silently fall off its gun's inspect link.
 */
export function highlightFor(charmId: number, stored: unknown): number | undefined {
  try {
    const charm = CS2Economy.getById(charmId);
    if (!charm.isKeychain() || !charm.hasHighlights()) return undefined;
    if (typeof stored === "number" && CS2Economy.safeValidateHighlight(stored, charm)) return stored;
    return charm.getHighlights()[0]?.id;
  } catch {
    return undefined;
  }
}

/** A highlight's variant index — the number the plugin writes as the
 *  "keychain slot N highlight" attribute. */
export function highlightIndex(highlightId: number): number | undefined {
  try {
    return CS2Economy.getById(highlightId).variantIndex as number | undefined;
  } catch {
    return undefined;
  }
}

/**
 * A highlight by the name Steam prints after its charm — "flameZ Double Dust
 * II Kill" in "Austin 2025 Highlight | flameZ Double Dust II Kill". cs2-lib
 * carries those names verbatim, unique within a charm.
 */
export function highlightIdByName(charmId: number, name: string): number | undefined {
  return getCharmHighlights(charmId)?.find((h) => h.name === name)?.id;
}

/**
 * Truncate to an attribute's stored PRECISION.
 *
 * Named for what cs2-lib's `truncateToFactor` actually does, which is not what
 * "factor" suggests: it counts the factor's decimal places and cuts the value's
 * string there. `truncateToFactor(37.24, 0.5)` is 37.2, NOT 37.0 — a 0.5 factor
 * means "one decimal place", not "a multiple of a half". Its companion
 * `isFactorPrecise`, which the validators use, likewise only asks whether the
 * value has no more decimals than the factor.
 *
 * That is the right rule to match: it is exactly what upstream stores and
 * transmits, so a placement round-trips through an inspect link identically.
 */
export const truncateToPrecision = (v: number, factor: number) => truncateToFactor(v, factor);

/**
 * A sticker's in-plane rotation, folded into the range the game stores.
 *
 * WRAPPED into ±180, not clamped. A rotation is an ANGLE: 286.5° and -73.5° are
 * the same placement and only the second is representable. This used to clamp,
 * which pinned everything past a half turn to a flat 180 — a sticker rotated to
 * 286.5 in the viewer arrived in game at 180, and typing the negative did not
 * help either, because -286.5 clamped to -180. cs2-lib does the same wrap in
 * `healBaseInventoryItem` (`if (v > 180) v -= 360`), so this now agrees with the
 * only other implementation of the rule.
 *
 * Truncated to ONE DECIMAL PLACE, which is what cs2-lib's 0.5 "step" actually
 * means (see truncateToPrecision above). That single decimal is the whole reason
 * the equipped feed is v5 rather than v4: upstream widened the plugin's rotation
 * field from int to float for it, so rounding to a whole degree here would throw
 * away the precision the version bump exists to carry.
 *
 * Here rather than in main.ts — which is where every other norm* lives — because
 * main.ts boots a server on import, and this is the one of them with arithmetic
 * worth testing directly. tools/inspect-roundtrip.ts imports it from here.
 */
export function normStickerRotation(r: number): number {
  const { rotationMin: lo, rotationMax: hi, rotationStep } = STICKER_LIMITS;
  const span = hi - lo;
  // Only what is actually outside gets wrapped: an in-range value must come back
  // untouched, or a legitimate 180 would fold to -180 on every single save.
  const wrapped = r >= lo && r <= hi ? r : ((((r - lo) % span) + span) % span) + lo;
  // Truncated AFTER the wrap, not before — the modulo lands on values like
  // -159.70000000000005, and cs2-lib's isFactorPrecise rejects that outright.
  return truncateToPrecision(wrapped, rotationStep);
}

// The loadout slot an item belongs to: a weapon model ("ak47"), or one of the
// special slots for melee/gloves/agents. Returns null for non-loadout items.
export function slotForItem(id: number): string | null {
  const i = getItem(id);
  if (!i) {
    return null;
  }
  if (i.type === "melee") {
    return "knife";
  }
  if (i.type === "glove") {
    return "gloves";
  }
  if (i.type === "agent") {
    return "agent";
  }
  if (i.type === "musickit") {
    return "musickit";
  }
  if (i.type === "graffiti") {
    return "graffiti";
  }
  if (i.type === "collectible") {
    return "collectible";
  }
  if (i.type === "pet") {
    return "pet";
  }
  if (i.type === "weapon" && i.category === "c4") {
    return "c4";
  }
  if (i.type === "weapon" && i.model === "taser") {
    return "zeus";
  }
  if (i.type === "weapon" && i.model) {
    return i.model as string;
  }
  return null;
}

/**
 * The material a sticker's inventory image belongs to, or null.
 *
 * Stickers are looked up BY IMAGE because that is all a placement carries: the
 * viewer is handed `/images/<sticker>.webp` and nothing else. Built once, on
 * first ask — cs2-lib is already in memory, so this is a walk, not a load.
 */
let stickerMaterials: Map<string, string> | null = null;
export function stickerMaterialFor(image: string, patchMaterials?: Record<string, string>): string | null {
  if (!stickerMaterials) {
    stickerMaterials = new Map();
    for (const i of items) {
      if (i.type !== "sticker" && i.type !== "patch") continue;
      if (typeof i.imagePath !== "string" || typeof i.materialPath !== "string") continue;
      stickerMaterials.set(i.imagePath, i.materialPath);
    }
  }
  const direct = stickerMaterials.get(image);
  if (direct) return direct;
  // A PATCH NEVER HAS ONE. cs2-lib gives 0 of 112 patches a `paintMaterial`, so
  // the loop above cannot see them and every patch resolved to null — which is
  // why patches rendered from their inventory icon while stickers got the real
  // game art. The extraction already resolves them from the econ schema's
  // `patch_material` into models/patch-materials.json, keyed by the same kit
  // index cs2-lib exposes as `index`, so the answer only ever needed joining up.
  if (!patchMaterials) return null;
  for (const i of items) {
    if (i.type !== "patch" || i.imagePath !== image) continue;
    const hit = patchMaterials[String(i.variantIndex)];
    if (hit) {
      stickerMaterials.set(image, hit);
      return hit;
    }
  }
  return null;
}

export interface CodeCraft {
  model: string;
  name: string;
  legacy: boolean;
  stickers: { id: number; name: string; image: string | null; slot: number; x: number; y: number; r: number; w: number }[];
  skipped: number;
}

let stickersByKit: Map<number, (typeof items)[number]> | null = null;

/**
 * As cs2-lib's parseStickers, but a sticker the catalog lacks or with a place
 * that isn't a number is left out and counted instead of failing the code. A
 * code carries float32s, so each is rounded to its rule's step before the rule
 * truncates it: 0.02 arrives as 0.0199999995 and must not become 0.0199.
 */
export function craftFromCode(code: InspectCode): CodeCraft | null {
  const base = items.find((i) => i.type === "weapon" && i.definitionIndex === code.def && !i.variantIndex);
  if (!base?.hasStickers()) {
    return null;
  }
  const finish = code.paint ? items.find((i) => i.type === "weapon" && i.definitionIndex === code.def && i.variantIndex === code.paint) : undefined;
  const gun = finish ?? base;
  if (!stickersByKit) {
    stickersByKit = new Map();
    for (const i of items) {
      if (i.isSticker() && i.variantIndex != null && !stickersByKit.has(i.variantIndex)) {
        stickersByKit.set(i.variantIndex, i);
      }
    }
  }
  const rules = CS2_INVENTORY_RULES;
  const step = (v: number | null, factor: number) => (v === null ? undefined : roundToFactor(v, factor));
  const stickers: CodeCraft["stickers"] = [];
  let skipped = 0;
  for (const s of code.stickers) {
    const item = stickersByKit.get(s.kit);
    const placed = [s.x, s.y, s.r].every((v) => v === null || Number.isFinite(v));
    if (!item || !placed || stickers.length >= CS2_MAX_STICKERS) {
      skipped++;
      continue;
    }
    const wanted = s.slot ?? stickers.length;
    const slot = rules.stickerSchema.check(wanted, gun)
      ? wanted
      : getNextStickerSchema(stickers.map((st) => ({ id: st.id, schema: st.slot })), gun.getStickerSchemaCount());
    stickers.push({
      id: item.id,
      name: item.name,
      image: img(item.imagePath),
      slot,
      x: rules.stickerX.repair(step(s.x, CS2_STICKER_OFFSET_FACTOR), gun) ?? 0,
      y: rules.stickerY.repair(step(s.y, CS2_STICKER_OFFSET_FACTOR), gun) ?? 0,
      r: s.r === null ? 0 : normStickerRotation(roundToFactor(s.r, CS2_STICKER_ROTATION_STEP)),
      w: rules.stickerWear.repair(step(s.wear, CS2_STICKER_WEAR_FACTOR), gun) ?? 0,
    });
  }
  return {
    model: base.modelKey as string,
    name: finish?.name ?? base.name,
    legacy: !!finish?.isLegacyModel && !!finish.materialPath,
    stickers,
    skipped,
  };
}
