<script setup lang="ts">
// THE hover action cluster for an owned item — the Inventory grid's tiles and
// the loadout rail's equipment tiles both render it, so "what can I do with
// this item" is answered identically wherever the item shows up. It lived
// inline in ItemTile until the rail needed it too; duplicating it there would
// have let the two drift the way the tile chrome already had once.
//
// Emits rather than acts: the host owns the item and the handlers.
//
// Rendered as <span>s, not <button>s, on purpose — every host puts this INSIDE
// a <button> (tile, slot), and a nested button is invalid HTML that browsers
// silently reparent, which drops the click handlers.
import { computed, inject } from "vue";
import { Copy, Crosshair, ExternalLink, Maximize2, Pencil, Trash2 } from "lucide-vue-next";
import type { InventoryItem } from "../api";
import { canInspect, caseWonText, isCustomizable, isReadOnly } from "../itemVisuals";
import { resolveViewerModelSync } from "../viewerModel";
import { isCoarse } from "../responsive";

const props = withDefaults(
  defineProps<{
    /**
     * Nullable because a loadout slot can hold a DEFAULT — a model, not an item
     * anyone owns. There is nothing to inspect, edit or delete there, but the
     * slot can still be focused, so `focus` is the only action that survives.
     */
    inst: InventoryItem | null;
    /** Tighter padding for the small square gear tiles (Zeus, C4, Music Kit…). */
    compact?: boolean;
    /**
     * Lead with a "Focus" action — only the loadout's weapon cells have somewhere
     * to focus TO, so it is opt-in.
     *
     * This is the one thing the weapon column's hand-rolled copy of this cluster
     * had that the component didn't, and it was the excuse for the copy existing.
     */
    focus?: boolean;
    /** The Spotlight head's size: the 2D / 3D tabs' height, always shown. */
    stage?: boolean;
  }>(),
  { compact: false, focus: false, stage: false },
);

const emit = defineEmits<{ (e: "focus" | "view3d" | "inspect" | "edit" | "duplicate" | "remove"): void }>();

// Steam-synced items are read-only server-side, so they get Duplicate where
// crafted items get Edit — never both.
const tr = inject<(k: string, f: string, vars?: Record<string, unknown>) => string>("tr", (_k, f) => f);

const readOnly = computed(() => !!props.inst && isReadOnly(props.inst));
// Hidden, not disabled, for types we have no models for.
//
// Asks the RESOLVER, not the type set: `supports3d` answers per TYPE, and the
// per-ITEM answer is narrower — a painted glove is a glove we cannot composite
// yet. Offering the button and landing on the flat image is exactly the "reads
// as broken" the type gate was written to avoid, so it has to be the same
// question the mount site will ask. `undefined` means "a charm, needs a lookup",
// which is still a yes.
const can3d = computed(() => !!props.inst && resolveViewerModelSync(props.inst.item) !== null);
// Same treatment for Edit: a graffiti has no float, pattern, StatTrak, name tag
// or attachment slots, so the pencil opened an empty form. See isCustomizable.
const canEditItem = computed(() => !!props.inst && isCustomizable(props.inst.item));
// Not every economy item has a defindex to build a steam:// link around — see
// canInspect. Hidden rather than left to fail with a toast on click.
const canInspectItem = computed(() => !!props.inst && canInspect(props.inst.item));

// `tac-action` carries the hover (tactical amber border + foreground icon) and
// the transition — see style.css. It's the same treatment the header tools and
// the modal actions wear, which is the point: an action looks like an action
// wherever it turns up.
const BTN = computed(() =>
  props.stage
    ? "flex h-full aspect-square items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground"
    : `tac-action rounded border border-border/60 bg-background/70 text-muted-foreground ${props.compact ? "p-0.5" : "p-1"}`,
);
const ICON = computed(() => (props.stage ? "h-3.5 w-3.5" : props.compact ? "h-2.5 w-2.5" : "h-3 w-3"));
</script>

<template>
  <!-- Hidden on touch outright: 20px targets are unusable there, and tap /
       long-press both open the action menu, which has every one of these. -->
  <!-- The cluster carries its own surface. What sits behind it differs per cell
       — artwork, a truncated name, a price, a status chip — so there is no one
       thing to fade and no contrast that can be assumed. A translucent plate is
       the only fix that holds for all of them, and it costs less room than
       plating each button.

       backdrop-blur, not more opacity: at 80% the plate still shows enough of
       what is under it to read as sitting ON the cell rather than punched out of
       it, and blurring the backdrop kills the detail that was competing with the
       glyphs without darkening the cell further. -->
  <span
    v-if="!isCoarse && (inst || focus)"
    :class="stage ? 'inline-flex h-8 items-center gap-0.5 rounded-lg bg-muted p-1' : ['absolute z-[3] flex rounded-md border border-border/50 bg-background/80 opacity-0 backdrop-blur-[2px] transition-opacity duration-100 group-hover:opacity-100', compact ? 'right-1 top-1 gap-0.5 p-0.5' : 'right-1.5 top-1.5 gap-1 p-1']"
  >
    <span v-if="focus" :class="BTN" :title="tr('inventory.actions.focus', 'Focus')" @click.stop="emit('focus')"><Crosshair :class="ICON" /></span>
    <span v-if="can3d" :class="BTN" :title="tr('inventory.actions.fullscreen', 'Open full screen')" @click.stop="emit('view3d')"><Maximize2 :class="ICON" /></span>
    <!-- steam:// can't launch CS2 from a phone — hide the dead-end on touch. -->
    <span v-if="canInspectItem" :class="BTN" :title="tr('inventory.actions.inspect', 'Inspect in game')" @click.stop="emit('inspect')"><ExternalLink :class="ICON" /></span>
    <span
      v-if="readOnly && !stage"
      :class="BTN"
      :title="inst?.origin === 'case' ? tr('inventory.editor.case_read_only_tip', '{won}, read-only: craft your own copy of it', { won: caseWonText(inst, tr) }) : tr('inventory.actions.duplicate', 'Synced from Steam and read-only — craft your own copy of it')"
      @click.stop="emit('duplicate')"
    ><Copy :class="ICON" /></span>
    <span v-else-if="canEditItem && !stage" :class="BTN" :title="tr('inventory.actions.edit', 'Edit item')" @click.stop="emit('edit')"><Pencil :class="ICON" /></span>
    <!-- Guarded like the rest: with no instance there is nothing to delete, and
         a default weapon offering a bin was the one action that used to escape
         the null check. -->
    <span
      v-if="inst"
      :class="[BTN, 'hover:!border-[#e04a3a] hover:!text-[#ff7a6a]']"
      :title="tr('inventory.actions.remove', 'Delete from inventory')"
      @click.stop="emit('remove')"
    ><Trash2 :class="ICON" /></span>
  </span>
</template>
