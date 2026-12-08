// A sticker's r is counted from its anchor's own turn on the unwrap (the Glock's fourth
// is about 22.7 degrees over), which the sticker markup gives in turns: the angle on
// the gun is r plus the anchor's turn.
export const anchorTurn = (anchor?: { rotation?: number } | null) => (anchor?.rotation ?? 0) * 360;

/** ±180, in the game's half-degree steps. */
export const wrapDeg = (d: number) => Math.round(((((d + 180) % 360) + 360) % 360 - 180) * 2) / 2;

/** `r` on anchor `from` as it must read on anchor `to` to keep its angle on the gun. */
export function turnBetween(r: number | null | undefined, from?: { rotation?: number } | null, to?: { rotation?: number } | null) {
  const d = anchorTurn(from) - anchorTurn(to);
  if (!d) {
    return r;
  }
  return wrapDeg((r ?? 0) + d);
}
