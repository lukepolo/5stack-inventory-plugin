/**
 * csgo_customglove.vfx — the glove paint compositor.
 *
 * A SIBLING of paintComposite.ts, not an extension of it. Gloves are composited
 * by a different shader with a different parameter namespace: four material
 * layers blended by a mask, each with its own textile (detail), grunge, detail
 * normal and damage normal, plus per-layer curvature / damage / roughness
 * scalars. Sharing code with the weapon compositor would mean one file trying to
 * be two shaders.
 *
 * Transcribed from the decompiled shader (VCS 71,
 * csgo_customglove_vulkan_50_ps.vcs static combo 0 — 6 combos total, so one
 * dump covers the ordinary case). Kept at
 * tools/shadertest/groundtruth/customglove.glsl.
 *
 * WHY MULTI-PASS
 * --------------
 * The shader samples 21 distinct textures. WebGL2 guarantees only 16 texture
 * units, and this codebase has already been bitten by that — a 17th sampler in
 * the weapon compositor made every skin render black with a single console line.
 *
 * So the four-layer blend is split out. Every per-layer TEXTURE in the original
 * is resolved by the same nested mix over the layer mask:
 *
 *     blend4(a,b,c,d) = mix(mix(mix(a, b, mask.r), c, mask.g), d, mask.b)
 *
 * which means each family can be collapsed to one texture in its own pass
 * without changing the result. Four resolve passes (5 samplers each) reduce
 * detail / grunge / detailNormal / damageNormal to one RT apiece; the shading
 * pass then needs 9. The per-layer SCALARS stay inline — they are cheap and
 * blend by the same mask, which the shading pass still has.
 *
 * WHAT IS EXACT
 *   The layer blend, the detail black-point remap, the curvature power, the
 *   detail roughness contrast/brightness curve, the 2-channel normal decode and
 *   the grunge luma. All read straight off the decompile.
 *
 *   The albedo levels refit — see albedoLevels below. Its constants ARE
 *   recoverable: they are Expression constants in the .vcs variable table, not
 *   engine state, and decoding them is what took gloves from flat tan to their
 *   actual finish colour.
 *
 * COLOUR — TWO PATHS, BOTH IMPLEMENTED
 *   This is where a glove's colour actually lives, and neither path is obvious:
 *
 *   1. PALETTE ACCUMULATION. The layer mask's RGB are the layer weights every
 *      scalar blends by — but its ALPHA is a colour INDEX. floor(a*8) picks one
 *      of eight g_vColorTint slots, and a 9-tap kernel accumulates fractional
 *      weight per slot so region boundaries are soft rather than stair-stepped.
 *      The blur is not a detail to skip; it IS the colour. Result is sRGB.
 *
 *   2. PATTERN PALETTE, which most finishes take (F_PATTERN). The pattern's RGB
 *      blends FOUR palette entries chosen by g_vPatternPaletteIndices. Modes 1/3
 *      print over everything; 0/2 REPLACE one palette slot, and that slot's
 *      accumulated weight is the coverage — which is why paletteColour has to
 *      hand its weights back out.
 *
 *   Then a LUMINANCE RETARGET: the palette gives the hue, the detail texture
 *   gives the value, and the colour is renormalised so its luma matches. That is
 *   the glove's equivalent of the weapon compositor's "albedo levels", and
 *   without it the palette renders flat.
 *
 * STILL APPROXIMATE — the surface, not the colour
 *   1. The NORMAL blend is a guess: `n + detailNormal*0.7 + damageNormal*damage`,
 *      and g_fDetailNormalContrast (1.6 on Jade, per layer) is not applied at
 *      all. This is why a glove reads flatter than the game — the leather grain
 *      and the shading around studs live here. Next thing to fix.
 *   2. The wear chain skips the 4-tap damage-edge search, so high floats read
 *      softer than the game. Shape right, edge detail not.
 *   3. The resolve pass uses layer 1's g_fDetailScale for the whole family. On
 *      the finishes measured they agree closely (2.0-2.8), so this is cheap and
 *      near-exact — but it IS a consequence of the multi-pass split, since a
 *      per-texel scale cannot be resolved ahead of the blend.
 */
import type * as ThreeNS from "three";
import { paintFetch, paintTextureUrl, texXform } from "./paintComposite";
import { gloveRolled, gloveRolls, passMaterial, type GloveRoll } from "./gloveCompositeModern";

type Three = typeof ThreeNS;

/** One glove finish, as the shader wants it. Per-layer values are 4-vectors in
 *  layer order so the GLSL can blend them with the same mask it blends textures. */
export interface GlovePaintDef {
  /** Texture paths under /textures, by shader param name. */
  tex: Record<string, string>;
  /** Per-layer scalars, layer 1..4. Missing layers inherit layer 1. */
  layer: Record<string, [number, number, number, number]>;
  /** Whole-material scalars. */
  scalar: Record<string, number>;
  /** Whole-material vectors (colour tints, texcoord transforms). */
  vec: Record<string, number[]>;
  cloth: boolean;
  anisoGloss: boolean;
  pattern: boolean;
  patternMode: number;
  patternReplaceIndex: number;
  /** What the pattern number draws — the print's offset and rotation among
   *  them. See compositeGlove's placement. */
  rolls: GloveRoll[];
}

/**
 * Per-parameter defaults, straight off the shader's variable table.
 *
 * Dumped with the shaderdump harness (`vars` mode) rather than guessed — most
 * glove finishes set only a handful of these, so the defaults ARE the look for
 * everything else. Jade, for instance, defines none of them.
 */
const GLOVE_DEFAULTS: Record<string, number> = {
  g_fDetailScale: 4,
  g_fDetailBlackPoint: 0.047,
  g_fDetailRoughnessContrast: 0,
  g_fDetailRoughnessBrightness: 1,
  g_fDetailNormalContrast: 1,
  g_fDetailMetalness: 0,
  g_fDetailCloth: 0,
  g_fDetailGrunge: 0,
  g_fCurvaturePower: 1,
  g_fCurvatureWearBoost: 0,
  g_fGrungeMax: 1,
  g_fGrungeRoughnessBrightness: 0.8,
  g_fDamageRoughnessContrast: 0,
  g_fDamageRoughnessBrightness: 1,
  g_fDamageMetalness: 0,
  g_fDamageBleaching: 0,
  g_fDamageBrightness: 0,
  g_fDamageSaturation: 0,
  g_fDamageCloth: 0,
  g_fDamageEdgeRoughness: 0.8,
  g_fDamageEdgeMetalness: 0,
  g_fDamageNormalEdgeWidth: 0,
  g_fWearBleaching: 0.25,
  g_fGrimeSaturation: 0,
  g_fGrimeBrightness: 0,
};

/** Whole-material scalars, same source as GLOVE_DEFAULTS above. */
const MATERIAL_DEFAULTS: Record<string, number> = {
  g_fColorMaskBlur: 2,
  g_fPaintThickness: 1,
  g_fPaintDurability: 0.5,
  g_fPaintShadowPower: 0,
  g_fPatternRoughnessBrightness: 1,
  g_fPatternMetalness: 0,
  g_fPatternDetailInfluence: 0,
  g_flSheenScale: 0.667,
  g_fPatternTexCoordScale: 1,
  g_fPatternTexCoordRotation: 0,
  g_fGrungeTexCoordScale: 1,
  g_fGrungeTexCoordRotation: 0,
};

const NUM = (v: unknown, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/**
 * Read a glove finish from the mount.
 *
 * The glove paint vmat is SELF-CONTAINED — unlike a weapon, whose vcompmat
 * points at a template and whose inputs come from a per-weapon `.inputs` bundle,
 * a glove's material names all 21 textures itself, including the layer mask and
 * the surface map. So there is no second fetch and no bundle to match.
 */
export async function loadGlovePaintDef(material: string): Promise<GlovePaintDef | null> {
  // cs2-lib gives a glove finish its VCOMPMAT, the composite document — the same
  // indirection weapons have. Resolve it to the actual paint vmat.
  //
  // There are TWO shapes in the archive and the second is easy to miss:
  //
  //   1459 finishes  container aliased "paint", material in
  //                  m_strSpecificContainerMaterial
  //     22 finishes  container aliased "paint_compositor" holds a SHARED
  //                  compositor material, and the finish's own vmat is a LOOSE
  //                  VARIABLE (m_strResourceMaterial) on the "paint" container
  //
  // Handling only the first left those 22 resolving to null, which means no
  // composite, which means the raw base mesh — and a paintable glove's base is
  // near-black. That was "Sport Gloves | Ultra Violent renders black". Take
  // whichever is present rather than special-casing either.
  let path = material;
  let rolls: GloveRoll[] = [];
  if (/\.vcompmat\.json$/i.test(path)) {
    const fetchJson = (p: string) =>
      paintFetch(p)
        .then((r) => r.json())
        .catch(() => null) as Promise<unknown>;
    const comp = await fetchJson(path);
    let specific: string | null = null;
    let loose: string | null = null;
    const includes: string[] = [];
    const walk = (node: unknown) => {
      if (!node) return;
      if (Array.isArray(node)) return node.forEach(walk);
      if (typeof node !== "object") return;
      const o = node as Record<string, unknown>;
      if (o.m_strAlias === "paint") {
        if (typeof o.m_strSpecificContainerMaterial === "string") specific ??= o.m_strSpecificContainerMaterial;
        for (const v of (o.m_vecLooseVariables as Record<string, unknown>[] | undefined) ?? []) {
          if (typeof v?.m_strResourceMaterial === "string") loose ??= v.m_strResourceMaterial;
        }
      }
      for (const inc of (o.m_vecCompMatIncludes as unknown[] | undefined) ?? []) {
        if (typeof inc === "string") includes.push(inc);
      }
      Object.values(o).forEach(walk);
    };
    walk(comp);
    const found = specific ?? loose;
    if (!found) return null;
    path = found;
    // The pattern number's rolls are not in the finish's own file: every one of
    // these includes _shared_paint_generic, and the RANDOM_ROLL lives there.
    // The finish only re-declares a range it narrows. Read both, include first.
    rolls = gloveRolls([...(await Promise.all(includes.map(fetchJson))), comp]);
  }
  const doc = (await paintFetch(path)
    .then((r) => r.json())
    .catch(() => null)) as {
    m_shaderName?: string;
    m_textureParams?: { m_name?: string; m_pValue?: string }[];
    m_floatParams?: { m_name?: string; m_flValue?: unknown }[];
    m_intParams?: { m_name?: string; m_nValue?: unknown }[];
    m_vectorParams?: { m_name?: string; m_value?: unknown[] }[];
  } | null;
  // Legacy input generation ONLY — see groundtruth/customglove.glsl.
  //
  // csgo_customglove.vfx carries TWO parameter generations, picked by the
  // S_BACKWARDS_COMPATIBILITY static combo, and 22 finishes use the other one:
  // g_tSubstrate1..4 + g_tSurface1..4 (each with its own Normal/Properties),
  // g_tLayerId, g_tDamage/g_tGrime, g_tObjectProperties, g_tTintId. Only
  // g_tNormal and g_tPattern overlap with the set below. Mapping those names
  // onto ours would render something plausible and wrong, which is worse than
  // rendering nothing — so they answer null and the caller falls back to 2D.
  //
  // Porting it is a separate job, and the groundwork is done:
  // groundtruth/customglove_tint.glsl is the right combo (5 — BACKWARDS_
  // COMPATIBILITY + TINT_ID; NOT combo 1, which compiles the tint palette out
  // entirely and would give a colourless glove). Their textures are already on
  // the mount, so it is pure client-side work. See memory glove-compositor-shape
  // for the decoded layer-weight and tint-palette maths.
  //
  // Note the finish vmat names csgo_customglove_preview.vfx as its shader while
  // the SHARED glove_compositor.vmat it pairs with names csgo_customglove.vfx —
  // the preview vfx is a forward renderer, not a compositor. Detect the
  // generation by its parameters, not by m_shaderName.
  if (!doc || doc.m_shaderName !== "csgo_customglove.vfx") return null;
  if (doc.m_textureParams?.some((t) => t.m_name === "g_tSubstrate1")) return null;

  const tex: Record<string, string> = {};
  for (const t of doc.m_textureParams ?? []) {
    if (t.m_name && typeof t.m_pValue === "string" && t.m_pValue.startsWith("/textures/")) tex[t.m_name] = t.m_pValue;
  }
  const floats = new Map((doc.m_floatParams ?? []).map((p) => [p.m_name ?? "", p.m_flValue]));
  const ints = new Map((doc.m_intParams ?? []).map((p) => [p.m_name ?? "", p.m_nValue]));

  // Per-layer params are named <base>1..<base>4. Layers a material does not
  // define fall back to layer 1, which is what an unused layer resolves to
  // anyway — its mask channel is zero.
  const layer: Record<string, [number, number, number, number]> = {};
  for (const base of LAYERED) {
    // REAL defaults, read from the shader's own variable table (FloatDefs in
    // VariableDescriptions), not guessed. A "multipliers default to 1" heuristic
    // is WRONG here and expensively so: most of these default to 0, and the ones
    // that don't are not 1 either. Getting DetailScale wrong (4, not 1) made the
    // weave four times too large to read as grain; getting
    // DetailRoughnessContrast wrong (0, not 1) turned leather into glossy
    // plastic. Anything absent here falls back to 0, which is the common case.
    const first = NUM(floats.get(`${base}1`), GLOVE_DEFAULTS[base] ?? 0);
    layer[base] = [1, 2, 3, 4].map((i) => NUM(floats.get(`${base}${i}`), first)) as [number, number, number, number];
  }

  const scalar: Record<string, number> = {};
  for (const k of ["g_fColorMaskBlur", "g_fPaintThickness", "g_fPaintDurability", "g_fPaintShadowPower",
                   "g_fPatternRoughnessBrightness", "g_fPatternMetalness", "g_fPatternDetailInfluence",
                   "g_flSheenScale", "g_fPatternTexCoordScale", "g_fPatternTexCoordRotation",
                   "g_fGrungeTexCoordScale", "g_fGrungeTexCoordRotation"]) {
    scalar[k] = NUM(floats.get(k), MATERIAL_DEFAULTS[k] ?? 0);
  }
  const vec: Record<string, number[]> = {};
  for (const v of doc.m_vectorParams ?? []) {
    if (v.m_name && Array.isArray(v.m_value)) vec[v.m_name] = v.m_value.map((x) => NUM(x, 0));
  }
  return {
    tex,
    layer,
    scalar,
    vec,
    cloth: NUM(ints.get("F_CLOTH_SHADING"), 0) === 1,
    anisoGloss: NUM(ints.get("F_ANISOTROPIC_GLOSS"), 0) === 1,
    // F_PATTERN, the static combo, is what the finishes set: 55 of the 73 say
    // F_PATTERN 1 and none says g_bPattern — the runtime bool the shader reads,
    // which a finish's combo sets. Reading only g_bPattern switched the print
    // off on every glove, so Crimson Web had no web and every DDPAT no camo;
    // the 18 left set neither and name a blank default_tga as their pattern.
    pattern: NUM(ints.get("F_PATTERN"), 0) === 1 || NUM(ints.get("g_bPattern"), 0) === 1,
    patternMode: NUM(ints.get("g_nPatternMode"), 0),
    patternReplaceIndex: NUM(ints.get("g_nPatternReplaceIndex"), 0),
    rolls,
  };
}

/**
 * Does the pattern number change what this compositor draws?
 *
 * Only through the print: of what the include rolls, the print's offset and
 * rotation are what reach the shader here (grunge placement rolls too, and its
 * transform is not wired). So a finish with no print — 18 of the 73, which name
 * a blank default_tga — looks the same at every pattern, as it does here.
 */
export function gloveLegacySeedMoves(def: GlovePaintDef): boolean {
  return (
    def.pattern &&
    def.rolls.some((r) => r.name.startsWith("g_fPatternTexCoord") && r.bounds.some(([lo, hi]) => lo !== hi))
  );
}

// NO explicit #version and NO `uv` attribute — three prepends the directive for
// GLSL3, and a second one is a compile error that renders black with only a
// console line. Same shape paintComposite.ts uses, for the same reason.
const VERT = /* glsl */ `
precision highp float;
in vec3 position;
out vec2 vAt;
void main() {
  // The two hands share one unwrap: the right uses u 0 to 1, the left -1 to 0.
  vAt = vec2(position.x, position.y * 0.5 + 0.5);
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const LAYERED = [
  "g_fDetailScale", "g_fDetailBlackPoint", "g_fDetailRoughnessContrast", "g_fDetailRoughnessBrightness",
  "g_fDetailMetalness", "g_fDetailCloth", "g_fDetailNormalContrast", "g_fDetailGrunge",
  "g_fDamageRoughnessContrast", "g_fDamageRoughnessBrightness", "g_fDamageSaturation", "g_fDamageBrightness",
  "g_fDamageMetalness", "g_fDamageCloth", "g_fDamageBleaching", "g_fDamageNormalEdgeWidth",
  "g_fDamageEdgeRoughness", "g_fDamageEdgeMetalness", "g_fCurvaturePower", "g_fCurvatureWearBoost",
  "g_fGrungeMax", "g_fGrungeRoughnessBrightness", "g_fWearBleaching", "g_fGrimeSaturation",
  "g_fGrimeBrightness",
];
const WHOLE = [
  "g_fColorMaskBlur", "g_fPaintThickness", "g_fPaintDurability", "g_fPaintShadowPower",
  "g_fPatternRoughnessBrightness", "g_fPatternMetalness", "g_fPatternDetailInfluence",
];

const HEAD = /* glsl */ `
precision highp float;
in vec2 vAt;
out vec4 result;
uniform sampler2D uMask;
float layer(vec4 v, vec3 m) { return mix(mix(mix(v.x, v.y, m.r), v.z, m.g), v.w, m.b); }
`;

/**
 * Resolve pass: one family of four per-layer textures into one, since the shader
 * reads 22 and WebGL allows 16. The scale is blended per texel, as the original does.
 */
const RESOLVE_FRAG = /* glsl */ `${HEAD}
uniform sampler2D uOne, uTwo, uThree, uFour;
uniform vec4 uScale, uPlaceX, uPlaceY;
uniform vec4 uBlack;
void main() {
  vec3 m = texture(uMask, vAt).rgb;
  vec2 at = vAt * layer(uScale, m);
  at = vec2(dot(at, uPlaceX.xy) + uPlaceX.w, dot(at, uPlaceY.xy) + uPlaceY.w);
  vec4 a = texture(uOne, at), b = texture(uTwo, at), c = texture(uThree, at), d = texture(uFour, at);
  a.xy = uBlack.x + a.xy * (1.0 - uBlack.x);
  b.xy = uBlack.y + b.xy * (1.0 - uBlack.y);
  c.xy = uBlack.z + c.xy * (1.0 - uBlack.z);
  d.xy = uBlack.w + d.xy * (1.0 - uBlack.w);
  result = mix(mix(mix(a, b, m.r), c, m.g), d, m.b);
}
`;

/**
 * Shading pass, following groundtruth/customglove.glsl statement by statement.
 * tools/shadertest/README.md says how to hold it against Valve's own pictures.
 */
const SHADE_FRAG = /* glsl */ `${HEAD}
uniform sampler2D uSurface, uNormal, uNoise, uPattern, uDetail, uGrunge, uDetailNormal, uDamageNormal;
uniform float uWear;
uniform int uMode;          // 0 albedo, 1 ao/rough/metal/cloth, 2 normal
${LAYERED.map((name) => `uniform vec4 u${name.slice(3)};`).join("\n")}
${WHOLE.map((name) => `uniform float u${name.slice(3)};`).join("\n")}
uniform vec3 uTint[8];
uniform vec4 uDamageStart, uDamageEnd, uPatternX, uPatternY, uGrungeX, uGrungeY, uPatternTurn;
uniform ivec4 uPalette;
uniform int uReplaces, uPatternMode;
uniform bool uPrinted;

const vec3 LUMA = vec3(0.2125, 0.7154, 0.0721);
const float TEXEL = 1.0 / 1024.0;
const vec2 CORNERS[4] = vec2[](vec2(-1.0), vec2(-1.0, 1.0), vec2(1.0), vec2(1.0, -1.0));

/** The resolved textures cover u from -1 to 1, like what this pass draws. */
vec2 onSheet(vec2 at) { return vec2(at.x * 0.5 + 0.5, at.y); }
vec3 fromScreen(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
/** The game packs these normals into two channels; the export has already unpacked them. */
vec3 bump(vec3 t) { return normalize(t * 2.0 - 1.0); }
/** Pulls a color towards the purest version of the hue in "hue", at the same brightness; below zero it grays it. */
vec3 vivid(vec3 color, vec3 hue, float bright, float amount) {
  if (amount <= 0.0) {
    return mix(color, vec3(dot(color, LUMA)), -amount);
  }
  vec3 away = normalize(max(hue, vec3(1e-6))) - 0.577;
  float far = length(away);
  if (far < 1e-4) {
    return color;
  }
  vec3 pure = clamp(away / far * 2.0 + 1.0, 0.0, 1.0);
  return mix(color, pure * bright / max(dot(pure, LUMA), 1e-4), clamp(amount * pow(abs(dot(away, vec3(0.577))), 0.2), 0.0, 1.0));
}
float edge(float v) {
  float x = abs(dFdx(v)), y = abs(dFdy(v));
  return (1.0 - x) * (1.0 - y) * clamp(x + y, 0.0, 1.0);
}
vec3 fitted(vec3 color, vec3 fabric, vec3 levels) {
  vec3 n = normalize(max(vec3(0.0003), color));
  float most = max(color.r, max(color.g, color.b));
  return n * mix(min(levels.x, dot(fabric, LUMA)), levels.z, clamp(pow(most, levels.y), 0.0, 1.0)) / max(n.r, max(n.g, n.b));
}

void main() {
  vec3 m = texture(uMask, vAt).rgb;
  vec4 surface = texture(uSurface, vAt);
  vec4 detail = texture(uDetail, onSheet(vAt));
  vec4 grunge = texture(uGrunge, onSheet(vAt));
  vec4 noise = texture(uNoise, vAt * 2.0);
  vec2 damageRange = vec2(layer(uDamageStart, m), layer(uDamageEnd, m));
  float curve = pow(max(surface.x, 1e-4), layer(uCurvaturePower, m));
  float grungeLuma = dot(grunge.rgb, LUMA);
  // The game lifts the blacks once for each layer and once more here.
  vec2 value = uDetailBlackPoint.x + detail.xy * (1.0 - uDetailBlackPoint.x);
  float worn = value.x;
  float whole = value.y;

  float weights[8] = float[](0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  for (int x = -1; x <= 1; x++) {
    for (int y = -1; y <= 1; y++) {
      int slot = clamp(int(texture(uMask, vAt + vec2(x, y) * TEXEL * uColorMaskBlur).a * 8.0), 0, 7);
      weights[slot] += x == 0 && y == 0 ? 0.3197279 : x == 0 || y == 0 ? 0.11904762 : 0.05102041;
    }
  }
  vec3 base = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    base += uTint[i] * weights[i];
  }
  base = fromScreen(base);

  float rough1 = 1.0 - detail.w;
  float roughness = clamp((layer(uDetailRoughnessContrast, m) * (rough1 * rough1 * 0.85 - 0.35) + 0.5) * layer(uDetailRoughnessBrightness, m), 0.0, 1.0);
  float metalness = layer(uDetailMetalness, m);
  vec3 weave = bump(texture(uDetailNormal, onSheet(vAt)).xyz);
  float wearable = surface.w;
  float covered = 1.0;
  float height = 1.0;
  float crease = 1.0;
  vec3 print = vec3(0.0);
  vec2 printAt = vec2(dot(vAt, uPatternX.xy) + uPatternX.w, dot(vAt, uPatternY.xy) + uPatternY.w) + (whole * 2.0 - 1.0) * TEXEL * uPatternDetailInfluence;
  float side = vAt.x < 0.0 ? -1.0 : 1.0;
  printAt.x *= side;
  if (uPrinted) {
    covered = uPatternMode == 1 || uPatternMode == 3 ? 1.0 : weights[uReplaces];
    vec3 inks = texture(uPattern, printAt).rgb;
    metalness = mix(metalness, uPatternMetalness, covered);
    if (uPatternMode < 2) {
      float ink = inks.r + inks.g + inks.b;
      if (uPaintThickness > 0.0) {
        vec3 near = pow(max(1.0 - texture(uPattern, printAt, 0.5 + 0.1 * uPaintThickness).rgb, vec3(1e-4)), vec3(uPaintShadowPower));
        vec3 shade = mix(near, vec3(1.0), inks);
        crease = pow(mix(1.0, shade.r * shade.g * shade.b, covered), 0.2);
      }
      float thick = clamp(ink, 0.0, 1.0) * covered * clamp(uPaintThickness - detail.z * pow(uWear, 4.0), 0.0, 1.0);
      float coat = thick * min(1.0, uPaintThickness);
      wearable -= coat * uPaintDurability;
      whole = mix(whole, 0.5, thick);
      weave = mix(weave, vec3(0.0, 0.0, 1.0), coat);
      roughness *= mix(1.0, uPatternRoughnessBrightness, coat);
      height = ink * uPaintThickness;
      print = mix(mix(mix(uTint[uPalette.x], uTint[uPalette.y], inks.r), uTint[uPalette.z], inks.g), uTint[uPalette.w], inks.b);
    } else {
      print = inks;
    }
    print = fromScreen(print);
  }

  float exposed = curve * wearable;
  float boost = layer(uCurvatureWearBoost, m) * curve;
  float reach = clamp(exposed * grunge.w + boost, 0.0, 1.0);
  float damage = smoothstep(damageRange.x, damageRange.y, reach * uWear);
  float rubbed = clamp(damage + smoothstep(damageRange.x, damageRange.y, reach * uWear * 4.0) * (1.0 - damage) * detail.z, 0.0, 1.0);
  vec3 dye = uPrinted ? mix(base, mix(print, base, rubbed), covered) : base;

  float smoothness = surface.x + surface.y + surface.z;
  float ridge = mix(edge(whole * curve), edge(worn * curve), damage) * (1.0 - clamp(abs(dFdx(smoothness)), 0.0, 1.0)) * (1.0 - clamp(abs(dFdy(smoothness)), 0.0, 1.0));
  float bright = min(1.0, mix(whole, worn, rubbed) + ridge);
  vec3 lifted = dye * (1.0 + curve * 0.5);
  vec3 hue = normalize(max(lifted, vec3(0.001)));
  vec3 fabric = clamp(hue * min(bright / dot(hue, LUMA), 3.0 * bright * max(lifted.r, max(lifted.g, lifted.b))), 0.0, 1.0);

  float grime = layer(uDetailGrunge, m);
  vec3 dirty = fabric * grunge.rgb * 2.0;
  float bleached = mix(uWear * surface.z * layer(uWearBleaching, m) * mix(detail.z, 0.0, clamp(height - 1.0, 0.0, 1.0)), layer(uDamageBleaching, m), damage);
  vec3 dust = vivid(grunge.rgb, grunge.rgb, grungeLuma, layer(uGrimeSaturation, m)) * (1.0 + layer(uGrimeBrightness, m)) * bright;
  vec3 color = mix(mix(fabric, dirty, grime * (1.0 + uWear * grime) * (1.0 - damage)), dust, bleached);
  color = mix(color, vivid(color, dye, dot(color, LUMA), layer(uDamageSaturation, m)) * (1.0 + layer(uDamageBrightness, m)), damage);
  float dyeLuma = dot(dye, LUMA);
  float hollow = smoothstep(0.45, 0.75, (1.0 - surface.x * surface.y * surface.y) * uWear) * (1.0 - dyeLuma * 0.5);
  color = mix(color, grunge.rgb * color, hollow * layer(uGrungeMax, m));

  // Old dye shifts a little towards its neighbours on the color wheel, more in the dark.
  float dim = dot(color, LUMA) * 0.5;
  float shift = pow(max(1.0 - dyeLuma, 0.0), 3.5) * 0.3 + length(color - dim) * 0.15 + 0.05;
  vec3 warm = vec3(0.2, 0.6, 1.0), cold = vec3(0.6, 1.0, 0.0);
  if (color.r > color.g && color.r > color.b) {
    warm += color.bgr;
    cold += color.brg;
  } else if (color.g > color.r && color.g > color.b) {
    warm += color.gbr;
    cold += color.brg;
  }
  float open = pow(surface.y, 8.0);
  vec3 aged = mix(vivid(color, warm, dim, shift), vivid(color, cold, dim, shift), clamp(open * noise.x, 0.0, 1.0));
  color = clamp(mix(aged, color, clamp(noise.z * (0.5 + open * 0.5), 0.0, 1.0)), 0.0, 1.0);

  // Where the damage stops there is an edge, found by looking a little to each side.
  float width = layer(uDamageNormalEdgeWidth, m);
  vec2 lip = vec2(0.0);
  float torn = 0.0;
  mat2 grungeTurn = mat2(uGrungeX.x, uGrungeY.x, uGrungeX.y, uGrungeY.y);
  for (int i = 0; i < 4; i++) {
    vec2 aside = inverse(grungeTurn) * (CORNERS[i] * TEXEL * width * (1.0 + height));
    float there = clamp(texture(uGrunge, onSheet(vAt + aside)).w * exposed + boost, 0.0, 1.0) * uWear;
    float change = damage - smoothstep(damageRange.x, damageRange.y, there);
    lip -= CORNERS[i] * change;
    torn += abs(change);
  }
  lip *= width * 0.25;
  float rim = torn * 0.25;

  vec2 relief = vec2(0.0);
  if (uPrinted && uPatternMode < 2) {
    for (int i = 0; i < 4; i++) {
      vec3 t = texture(uPattern, printAt + CORNERS[i] * TEXEL * uPaintThickness * (1.0 - rim) * 2.0).rgb;
      float least = min(min(t.r, t.b - min(t.r, t.g)), t.g - t.r);
      relief -= CORNERS[i] * (height - (t.r + t.g + t.b) * uPaintThickness) * (1.0 - damage) * covered * (1.0 - least) * 0.5;
    }
    relief = vec2(dot(relief, uPatternTurn.xy) * -side, dot(relief, uPatternTurn.zw));
  }
  vec3 cloth = mix(weave, bump(texture(uDamageNormal, onSheet(vAt)).xyz), damage);
  vec3 shape = bump(texture(uNormal, vAt).xyz);
  vec2 grungeWay = normalize(uGrungeX.xy);
  vec2 lipWay = vec2(-dot(lip, grungeWay), dot(lip, normalize(uGrungeY.xy)));
  vec3 normal = normalize(vec3(shape.xy + cloth.xy * layer(uDetailNormalContrast, m) - lipWay + relief, shape.z));

  metalness = mix(mix(metalness, layer(uDamageMetalness, m), damage), layer(uDamageEdgeMetalness, m), rim);
  float woven = mix(layer(uDetailCloth, m), layer(uDamageCloth, m), max(rubbed, rim)) * (1.0 - metalness);
  roughness = mix(min(1.0, roughness), 1.0 - grungeLuma + layer(uGrungeRoughnessBrightness, m), bleached);
  float dull = 1.0 - worn;
  roughness = mix(roughness, clamp((layer(uDamageRoughnessContrast, m) * (dull * dull * 0.85 - 0.35) + 0.5) * layer(uDamageRoughnessBrightness, m), 0.0, 1.0), damage);
  roughness = mix(roughness, layer(uDamageEdgeRoughness, m), rim);
  float shade = surface.y * pow(cloth.z, 0.2) * (1.0 - torn * 0.05) * mix(crease, 1.0, damage);

  vec3 levels = mix(vec3(0.045, 1.32193, 1.0), vec3(0.08, 1.32193, 0.92), metalness);
  vec4 albedo = vec4(mix(color, fitted(color, mix(fabric, dirty, grime), levels), uWear), 1.0);
  vec4 rm = vec4(shade, roughness, metalness, max(woven, 0.0));
  vec4 bumps = vec4(vec3(normal.x, -normal.y, normal.z) * 0.5 + 0.5, 1.0);
  result = uMode == 0 ? albedo : uMode == 1 ? rm : bumps;
}
`;

export interface GloveComposite {
  albedo: ThreeNS.Texture;
  rm: ThreeNS.Texture;
  normal: ThreeNS.Texture;
  /** The four resolve targets, kept only with `debug`, for tools/shadertest's flat-map view. Looking at
   *  these is how you tell "the composite maths is wrong" from "its inputs
   *  were" — they are the boundary between the two. */
  debug: { detail: ThreeNS.Texture; grunge: ThreeNS.Texture; detailNormal: ThreeNS.Texture; damageNormal: ThreeNS.Texture };
  /** A texture this finish NAMES failed to load, so this is not the real glove
   *  — the same flag a weapon composite carries, and what stops a card bake
   *  storing it. */
  incomplete: boolean;
  dispose: () => void;
}

const texCache = new Map<string, Promise<ThreeNS.Texture | null>>();
/**
 * Which inputs the shader sRGB-DECODES on read.
 *
 * Read off the .vcs variable table (`SrgbRead`), not assumed: masks, normals,
 * the surface map and the detail/textile maps are raw data and must stay raw,
 * but the grunge and noise maps are authored as colour and Valve decodes them.
 * Reading those raw makes them ~2x too bright, which shifts every grime and
 * wear term that multiplies through them.
 */
const SRGB_READ = new Set(["g_tGrunge1", "g_tGrunge2", "g_tGrunge3", "g_tGrunge4", "g_tNoise"]);

function loadTex(THREE: Three, path: string, srgb = false): Promise<ThreeNS.Texture | null> {
  const key = `${path}|${srgb ? "s" : "l"}`;
  let hit = texCache.get(key);
  if (!hit) {
    hit = new THREE.TextureLoader()
      .loadAsync(paintTextureUrl(path))
      .then((t) => {
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.flipY = false;
        return t;
      })
      .catch(() => null);
    texCache.set(key, hit);
  }
  return hit;
}

/**
 * Composite one glove finish into albedo + rough/metal + normal.
 *
 * Seven passes: four resolves collapsing the per-layer texture families, then
 * three shading passes (one per output). See the header for why it is not one.
 */
export async function compositeGlove(
  THREE: Three,
  renderer: ThreeNS.WebGLRenderer,
  def: GlovePaintDef,
  opts: { wear: number; size?: number; seed?: number | null; debug?: boolean },
): Promise<GloveComposite | null> {
  const size = opts.size ?? 2048;
  const need = (n: string) => def.tex[n];
  if (!need("g_tLayerMask") || !need("g_tSurface")) return null;

  const names = [
    "g_tLayerMask", "g_tSurface", "g_tNormal", "g_tNoise", "g_tPattern",
    ...[1, 2, 3, 4].flatMap((i) => [`g_tDetail${i}`, `g_tGrunge${i}`, `g_tDetailNormal${i}`, `g_tDamageNormal${i}`]),
  ];
  const loaded = new Map<string, ThreeNS.Texture | null>();
  await Promise.all(
    names.map(async (n) => {
      if (def.tex[n]) loaded.set(n, await loadTex(THREE, def.tex[n], SRGB_READ.has(n)));
    }),
  );
  const mask = loaded.get("g_tLayerMask");
  const surface = loaded.get("g_tSurface");
  if (!mask || !surface) return null;
  const incomplete = names.some((n) => !!def.tex[n] && !loaded.get(n));

  const scene = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  // One oversized triangle rather than a quad: no seam down the diagonal, and
  // it is what the weapon compositor already uses.
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const quad = new THREE.Mesh(geom);
  scene.add(quad);
  const targets: ThreeNS.WebGLRenderTarget[] = [];
  const makeRT = (srgb: boolean) => {
    const rt = new THREE.WebGLRenderTarget(size * 2, size, {
      colorSpace: srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: true,
    });
    // REPEAT, matching how the source textures are addressed. A render target
    // defaults to ClampToEdge, which smeared the u=0 edge across the whole hand
    // whose coordinates are negative — that was the "one glove is untextured"
    // bug, and neither mirroring nor a second bake was ever the answer.
    rt.texture.wrapS = THREE.RepeatWrapping;
    rt.texture.wrapT = THREE.RepeatWrapping;
    rt.texture.repeat.set(0.5, 1);
    rt.texture.offset.set(0.5, 0);
    targets.push(rt);
    return rt;
  };
  const prevTarget = renderer.getRenderTarget();

  const runPass = (mat: ThreeNS.ShaderMaterial, rt: ThreeNS.WebGLRenderTarget) => {
    quad.material = mat;
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
  };

  // Where the print sits. The shader reads g_vPatternTexCoordXform0/1, which no
  // finish stores — the engine bakes them from scale, rotation and offset with
  // the same Expression a weapon's pattern uses (texXform). Rotation and offset
  // are what the pattern number rolls, and a rolled value REPLACES the authored
  // one; without a pattern number the finish's own values stand. The rotation
  // alone, unscaled, turns the print's relief normals with it.
  const rolled = opts.seed != null && def.rolls.length ? gloveRolled(def, opts.seed) : null;
  const place = (name: "Pattern" | "Grunge") => {
    const rotation = rolled?.get(`g_f${name}TexCoordRotation`)?.[0] ?? def.scalar[`g_f${name}TexCoordRotation`];
    const offset = rolled?.get(`g_f${name}TexCoordOffset`) ?? def.vec[`g_f${name}TexCoordOffset`] ?? [0, 0];
    const rows = texXform(rotation, def.scalar[`g_f${name}TexCoordScale`], offset[0] ?? 0, offset[1] ?? 0);
    return { rotation, rows: rows.map((r) => new THREE.Vector4(r[0], r[1], r[2], r[3])) };
  };
  const pattern = place("Pattern");
  const grungeAt = place("Grunge");
  const [turnX, turnY] = texXform(pattern.rotation, 1, 0, 0);
  const v4 = (k: string) => new THREE.Vector4(...def.layer[k]);

  // ---- 1..4: resolve the per-layer families -----------------------------------
  const blank = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  blank.needsUpdate = true;
  const still = [new THREE.Vector4(1, 0, 0, 0), new THREE.Vector4(0, 1, 0, 0)];
  const resolve = (prefix: string, scale: ThreeNS.Vector4, [x, y] = still, black = new THREE.Vector4(0, 0, 0, 0)) => {
    const rt = makeRT(false);
    const at = (i: number) => loaded.get(`${prefix}${i}`) ?? blank;
    const mat = passMaterial(THREE, VERT, RESOLVE_FRAG, {
      uMask: { value: mask },
      uOne: { value: at(1) },
      uTwo: { value: at(2) },
      uThree: { value: at(3) },
      uFour: { value: at(4) },
      uScale: { value: scale },
      uPlaceX: { value: x },
      uPlaceY: { value: y },
      uBlack: { value: black },
    });
    runPass(mat, rt);
    return rt.texture;
  };
  const detail = resolve("g_tDetail", v4("g_fDetailScale"), still, v4("g_fDetailBlackPoint"));
  const grunge = resolve("g_tGrunge", new THREE.Vector4(1, 1, 1, 1), grungeAt.rows);
  const detailNormal = resolve("g_tDetailNormal", v4("g_fDetailScale"));
  const damageNormal = resolve("g_tDamageNormal", v4("g_fDetailScale"));
  const resolves = targets.splice(0);

  // ---- 5..7: shade ------------------------------------------------------------
  // EIGHT, not four — the palette the mask's alpha indexes into.
  const tints = Array.from({ length: 8 }, (_, i) => {
    const t = def.vec[`g_vColorTint${i + 1}`] ?? [1, 1, 1];
    return new THREE.Vector3(t[0] ?? 1, t[1] ?? 1, t[2] ?? 1);
  });
  // 1-based in the vmat. Defaulted so a material
  // with no indices still addresses real slots rather than reading out of range.
  const pi = def.vec.g_vPatternPaletteIndices ?? [1, 2, 3, 4];
  const paletteIdx = new THREE.Vector4(
    Math.min(7, Math.max(0, (pi[0] ?? 1) - 1)),
    Math.min(7, Math.max(0, (pi[1] ?? 2) - 1)),
    Math.min(7, Math.max(0, (pi[2] ?? 3) - 1)),
    Math.min(7, Math.max(0, (pi[3] ?? 4) - 1)),
  );
  const levels = (end: 0 | 1) =>
    new THREE.Vector4(...([1, 2, 3, 4].map((i) => def.vec[`g_vDamageLevels${i}`]?.[end] ?? end) as [number, number, number, number]));
  const shade = (mode: number, srgb: boolean) => {
    const rt = makeRT(srgb);
    const mat = passMaterial(THREE, VERT, SHADE_FRAG, {
      uMask: { value: mask },
      uSurface: { value: surface },
      uNormal: { value: loaded.get("g_tNormal") ?? blank },
      uNoise: { value: loaded.get("g_tNoise") ?? blank },
      uPattern: { value: loaded.get("g_tPattern") ?? blank },
      uDetail: { value: detail },
      uGrunge: { value: grunge },
      uDetailNormal: { value: detailNormal },
      uDamageNormal: { value: damageNormal },
      uMode: { value: mode },
      uWear: { value: opts.wear },
      ...Object.fromEntries(LAYERED.map((k) => [`u${k.slice(3)}`, { value: v4(k) }])),
      ...Object.fromEntries(WHOLE.map((k) => [`u${k.slice(3)}`, { value: def.scalar[k] }])),
      uTint: { value: tints },
      uDamageStart: { value: levels(0) },
      uDamageEnd: { value: levels(1) },
      uPatternX: { value: pattern.rows[0] },
      uPatternY: { value: pattern.rows[1] },
      uPatternTurn: { value: new THREE.Vector4(turnX[0], turnX[1], turnY[0], turnY[1]) },
      uGrungeX: { value: grungeAt.rows[0] },
      uGrungeY: { value: grungeAt.rows[1] },
      uPalette: { value: paletteIdx },
      // 1-based in the vmat: read raw, Crimson Web printed its web over the red
      // strap (slot 2) instead of the grey back (slot 1).
      uReplaces: { value: Math.min(7, Math.max(0, def.patternReplaceIndex - 1)) },
      uPatternMode: { value: def.patternMode },
      uPrinted: { value: def.pattern && !!loaded.get("g_tPattern") },
    });
    runPass(mat, rt);
    return rt.texture;
  };
  const albedo = shade(0, true);
  const rm = shade(1, false);
  const normal = shade(2, false);

  renderer.setRenderTarget(prevTarget);
  quad.geometry.dispose();
  if (opts.debug) targets.push(...resolves);
  else resolves.forEach((t) => t.dispose());
  return {
    albedo,
    rm,
    normal,
    debug: { detail, grunge, detailNormal, damageNormal },
    incomplete,
    dispose: () => {
      targets.forEach((t) => t.dispose());
      blank.dispose();
    },
  };
}
