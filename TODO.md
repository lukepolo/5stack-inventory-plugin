# Open follow-ups

Parked work with enough context to pick up cold. Not a backlog of ideas — only
things that are half-done, blocked on a specific check, or deliberately deferred.

---

## Sticker rotation: confirm the flip in game, then apply the per-slot base angle

**Status: code landed, one in-game check outstanding.**

### What was wrong, and what changed

A craft that looked right in the panel came out of the in-game inspect rotated
the *other way*; the workaround was typing a `-` in front of every ROT value.
Two separate defects were behind it, both fixed 2026-08-05:

1. **The viewer turned stickers the wrong way.** The stored number is CS2's — it
   rides the equipped v5 feed and `buildInspectLink` straight to the game — so the
   fix is in the render, not the value: `STICKER_ROT_SIGN = -1` in `viewer3d.ts`,
   applied at both the UV cut and the legacy projector, with the drag delta
   negated so the gesture still turns a sticker the same way on screen.

   Proven to be *exactly* a negation: rendering the same sticker at ±45 on HEAD
   and on the fix, `HEAD(-45)` came back **pixel-identical** to `NEW(+45)` and
   `HEAD(+45)` to `NEW(-45)`, while `HEAD(+45)` vs `NEW(+45)` differed by 1885 px.

2. **Rotation was CLAMPED where an angle must be WRAPPED.** `normRotation` did
   `min(180, max(-180, r))`, so a sticker rotated to 286.5 reached the game as a
   flat `180` — and typing `-286.5` did not help either, because that clamped to
   `-180`. Now `normStickerRotation` in `catalog.ts` (moved there so
   `tools/inspect-roundtrip.ts` can test it without booting Fastify, which
   `main.ts` does on import). cs2-lib does the same wrap in
   `healBaseInventoryItem`. Covered by 9 cases in the round-trip harness.

### THE CHECK (this is the blocking bit)

Equip an item with stickers, **with the minus signs removed** — the panel and the
game should now agree on the same number. Confirm in the in-game inspect.

Two things to know while checking:

- Any sticker the old clamp pinned to exactly `180` has lost its original angle
  and needs re-setting by hand. The information is gone, not recoverable.
- Reload the panel first. `PluginRemote` only cache-busts on page load, so an
  already-open tab keeps running the old bundle through any number of rebuilds.

### THEN: check `StickerSlot.rotation` in game

The model's own per-slot base rotation is now applied: `uvCut.rot` is `r` plus
`anchorTurn(mk)` (`src/stickerAngle.ts`), and a sticker that changes slot keeps
its angle on the gun. It is read as TURNS (x 360), as ValveResourceFormat does
(`ModelExtract.Markup.cs`, `Rotation * 360`), which puts the Glock's fourth anchor
about 22.7° over on the unwrap, as DEAFCS measured; this file used to guess
radians. The sign has not been checked in game here.

Verify it the same way as the flip: one asymmetric sticker on the Glock's slot 4
at ROT 0, in game and in the panel. Off by about 45° means the sign (subtract it
instead).

Then the craft path, as it writes saved items: on the Sticker Crafts mat, drop an
upright craft onto the Glock's slot 4, save, and inspect it in game. Seating it
(`seat`), reading a group back off the gun (`groupFromForm`) and showing a gun's
stickers on the mat (`gunOnMat`) all count the anchor's turn now, so the craft
should stand upright in game as it did on the mat. Leaning about 22.7° means the
turn is counted twice or not at all.

---

## Loadout presets: sharing, and the delete that reaches builds you can't see

**Status: presets landed; two follow-ups deliberately left out of that change.**

### Share a preset

`ideas/inventory-loadout-presets.md` asks for it and it is the half that makes a
preset "a shareable thing in a way *my current loadout* is not". Not built,
because sharing needs a decision this change had no business making: the public
endpoints (`/api/loadout/:steamId`, `/api/equipped/v5/:steamId`) serve the build
a player is *wearing*, and a shared preset is one they are not. So either

- a preset gets its own public flag and `/api/loadout/:steamId?preset=<id>`
  starts serving drafts, which is a visibility decision about a thing that is
  currently, by construction, private; or
- share links stay "what I am wearing" and the switcher is purely a private
  convenience.

Whichever way it goes, the link format is `src/routes.ts`' existing vocabulary —
the spec is explicit that this must not become a second link format. It also
collides with `[[inventory-public-showcase]]`: *which* preset is the public one
is the same question asked twice.

### Deleting an owned item silently empties slots in presets you aren't looking at

`ON DELETE CASCADE` on `loadout_preset_slots.item_instance_id` is the right
default and was chosen on purpose (see the comment in `schema.sql`), but the
delete confirmation still says only "anything they're equipped on falls back to
the default" — which now understates it, because "equipped on" no longer means
"visible on this screen". The honest version needs a count of the *parked* slots
about to be emptied, which `DELETE /api/inventory/:id` does not currently
compute. Cheap to add; left out so the cascade decision could be reviewed on its
own rather than bundled with a copy change.

---

## Charm | Butane Buddy

Not parked — see `tools/shadertest/BUTANE-BUDDY.md`, which carries the full
status, the ruled-out table and the open leads in priority order.

The one thing that needs a human: a **camera-matched reference render**.
csgoskins.gg sits behind a Cloudflare "verify you are human" challenge, so it
cannot be captured programmatically, and the inventory icon is at a different
camera — fine for colour, useless for silhouette or brightness. Everything
shape-related stays unfalsifiable until someone grabs the charm in game or in a
browser at a known angle.

---

## Inspect animation: confirm the clip, then decide about moving parts

**Status: check 1 ANSWERED 2026-08-20 — there is no weapon inspect clip, and
there never was.** Checks 2 and 3 are moot on weapons as a result, and stay open
only for whatever plays a clip next.

Parsing the GLB JSON chunk of every weapon and knife on the `/cs2-models` mount,
the AK ships exactly five clips and every other weapon matches:

| clip | duration | keys |
|---|---|---|
| `dropped` | 0.000s | 1 |
| `reload` | 2.433s | 74 |
| `shoot` | 0.267s | 9 |
| `inventory_inspect` | **0.000s** | **1** |
| `inventory_icon` | 0.000s | 1 |

`inventory_inspect` is a POSE. It could never have passed `INSPECT_MIN_DEGREES`,
so the transport has never once appeared on a weapon — which is the measurement
gate doing its job rather than a bug. `--gltf_export_animations` is already
passed to VRF, so this is the `.vmdl_c`'s own declaration and not an export gap:
CS2 keeps the real first-person sequences in an anim graph the export does not
reach.

**The real inspect animation is in the GLOVE tree.** Every glove family ships
`inspect_loop` — 6.167s, 186 keys, 156 channels over a 52-joint arm skeleton —
and it animates the hands, not the weapon. See the first-person work: the arms
are what move, so `bakePose` is not in the way after all.

The rest of this section is the original note, kept for the reasoning in "THEN:
moving parts", which still stands for the weapon's own slide and magazine.

### What landed

The viewer plays the model's own inspect clip by turning the CAMERA and the
whole light rig, rather than the weapon — which is exactly equivalent to turning
the weapon under a fixed rig, and is the only version available: a weapon's
geometry is CPU-skinned into a static mesh at mount (`bakePose`), and its
stickers, charm pivot, collision grid and game-space offsets are all stated in
world coordinates and measured once. The full reasoning is in the `Inspect
motion` block in `viewer3d.ts`.

Clip choice is `PRESENTATION.inspectClips` — an explicit per-tree list with no
generic fallback — and every candidate then has to MEASURE as moving the body
bone by more than `INSPECT_MIN_DEGREES` before it is accepted. A model that
matches nothing, or matches a single-key pose, stays exactly as static as it is
today.

### THE CHECKS (1 is answered above; 2 and 3 await something that moves)

1. ~~**Which clip actually gets picked.**~~ Answered: none. Open a rifle in the 3D viewer with
   `?perf=1` and read the `inspect` line: it prints the chosen clip, the play
   head, the current turn in degrees, and — the important half — every clip the
   GLB shipped. `inspectClips` currently names `inspect_loop` and
   `inventory_inspect` on the strength of the elite measurement in `bakePose`
   ("icon/inspect/dropped" vs "shoot/reload") and of the glove tree's clip
   names. If the real names are different, that HUD line is where they are read
   off, and `?inspectclip=<name>` tries any one of them without a rebuild.
2. **Which way the environment turns.** The three lamps and the environment map
   are rotated by the same quaternion; the lamps are unambiguous, but the env
   goes through `scene.environmentRotation`, whose sign was derived from three's
   shader (`envMapRotation` is the inverse of the Euler you set) rather than
   observed. On a mirror-finish skin — Doppler, a chrome knife — the reflection
   should sweep the SAME way as the specular highlight. If it sweeps the other
   way, invert `envQuat` in `applyInspect` and nothing else changes.
3. **What the charm does.** Gravity is already camera-relative, so a charm
   swings under this for free and by the physics that was here. An inspect clip
   turns several times faster than the 0.9 turntable it replaces, though, so
   watch `charm … substeps/f` and `contacts/f` on `?perf=1` and watch for the
   charm passing through the body (`reseatIfBehind` is the existing guard and
   runs every awake frame). If it flails, the lever is the playback rate, not
   the solver — nothing about the clip requires it to play at game speed.

### THEN: moving parts

What plays is the body's RIGID motion. A slide pull or a magazine drop lives in
bones that `bakePose` has already resolved into static vertices, so they cannot
move, and the same limitation is why gloves are listed with an empty
`inspectClips` even though they ship `inspect_loop` — a hand's motion is
per-finger and there is no rigid part of it worth playing.

Undoing that for a live viewer means keeping the SkinnedMeshes and skinning on
the GPU, which is cheaper per frame than the bake it replaces — but it moves the
body in world space, and every world-space measurement listed above would have
to move with it. Do not start this as "just don't call bakePose": start by
listing what reads world coordinates after the mount.

---

## Music kit previews: one track per kit, live verification outstanding

**Status: extraction, serving and player all landed (EXTRACT_VERSION 28). Nothing
here is blocking — this is the shape of what was deliberately left out.**

### Only `mainmenu` is extracted

A kit ships 13–22 tracks (`bombplanted`, `deathcam`, `roundmvpanthem`,
`startround`…) and only the menu theme is decoded, because it is the one people
recognise and 101 x 3.5MB is already ~350MB on the mount. The extraction step
resolves the FOLDER per kit, so adding a second track is one more filename in
`wanted` plus a manifest that maps a kit to several files rather than one — the
value side of `music-kits.json` would become a list. Worth doing only alongside a
reason to play more than one, since it multiplies the mount cost directly.

### What still needs a live run

Nothing here can be exercised without a CS2 install, so it is all first-run
verification rather than known breakage:

1. `ONLY_STEPS=music-audio ./scripts/extract-models.sh` — it needs no decompile,
   only the already-cached `items_game.txt`. Expect ~101 folders resolved and
   ~350MB under `<mount>/music`, plus `music-kits.json` beside it.
2. `curl -sI -H 'Range: bytes=0-1000' https://<host>/music/valve_cs2_01.mp3`
   against BOTH the nginx frontend and a hot-swap pod (which runs `serve.mjs` and
   has no nginx at all) — a 206 with `Content-Range` from each, not a 200.
3. The other tracks and the graffiti/pin flat presentation from
   `ideas/inventory-music-kit-preview.md` are untouched and stay parked.

---

## Pets: 3D

**Status: landed 2026-10-03 — models, styles, 109 game clips, the seed's colour
and body, catalog/owned card art. Open items below.**

### What exists

- **Extraction** (`pet-models`, v32): the five `pedestal_display_model`s from
  `pet_definitions`, mirrored at their archive path; every style's maps under
  `models/pets/`; `pet-styles.json` (groups, materials with textures/features/
  float params/dynamic bytecode/palette, and per model `seed` = the vmdl's
  `chicken_metadata`); and `scripts/extract-pet-anims.mjs` -> `models/pets/anims/`.
- **Only the egg has a game icon.** Def 4681 has no `image_inventory`; the
  chick and breeds are rendered live in game. Their craft tiles bake from the
  model into the CATALOG render store (`/api/render/catalog`, `cat-<id>-v<N>`,
  first writer wins); owned pets bake cards like weapons (`CARD_BAKE_KINDS`),
  keyed on coat (`-c`) and stage (`-g`) as well.
- **The seed** (petPattern.ts) is Valve's, recovered from libclient.so and
  verified bit-exact: CUniformRandomStream(seed) -> ten floats -> `matparams`
  -> `$Chicken*` attributes -> each material's dynamic expressions (run by a
  bytecode VM with real branches) -> the charm colour-adjust shader; a second
  stream -> `presets.{adult,adolescent}` weights -> min/max DELTA poses laid
  over the mixer as a reversible layer (PetPoseLayer explains why it has to be).
- **Viewer**: kind `pet`, live style / clip / pattern switches, camera follows
  clips that travel; PetControls (coat swatches, stage track, traits, clips).

### Open

1. **Detail, UV offset, iridescence.** The seed also drives `g_fDetailHueShift`,
   `g_vDetailTexCoordOffset` (which face-detail atlas cell) and
   `$ChickenIridescence`; the face-detail atlas and iridescence masks are
   extracted, the GLB material does not use them.
2. **Stage scale and grounding.** In game a pullet is 0.6x, the chick 0.25x
   (its mesh is hen-sized), and a post-process re-grounds the feet onto the IK
   targets and corrects the neck pitch (libclient 0x1b71e90). The viewer frames
   to fit, so scale shows nothing alone; grounding is unimplemented.
3. **Share cards** for pets still key without coat/stage (`bakedShareRender`).
4. **`matgrps` freq** (style roll weights) is unused — the Game Coordinator's.
