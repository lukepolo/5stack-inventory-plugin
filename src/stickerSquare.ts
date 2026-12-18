export interface InkBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * The square a sticker's art is drawn in, in source pixels: x/y/w/h is the part of the
 * source kept, sx/sy/side the square it is centred in (it may hang past the source),
 * and inkW/inkH how much of that square, centred, the ink reaches.
 *
 * The game draws g_tSticker0 whole over the sticker's square, margin and all, as it
 * does g_tPatch0. The inventory icon's padding is arbitrary, so it is cut to its ink.
 */
export function stickerSquare(width: number, height: number, ink: InkBox, realStickerArt: boolean) {
  const x = realStickerArt ? 0 : ink.minX;
  const y = realStickerArt ? 0 : ink.minY;
  const w = realStickerArt ? width : ink.maxX - ink.minX + 1;
  const h = realStickerArt ? height : ink.maxY - ink.minY + 1;
  const side = Math.max(w, h);
  const sx = x - (((side - w) / 2) | 0);
  const sy = y - (((side - h) / 2) | 0);
  if (!realStickerArt) {
    return { x, y, w, h, sx, sy, side, inkW: w / side, inkH: h / side };
  }
  const cx = sx + side / 2;
  const cy = sy + side / 2;
  const inkW = (2 * Math.max(cx - ink.minX, ink.maxX + 1 - cx)) / side;
  const inkH = (2 * Math.max(cy - ink.minY, ink.maxY + 1 - cy)) / side;
  return { x, y, w, h, sx, sy, side, inkW: Math.min(1, inkW), inkH: Math.min(1, inkH) };
}

/**
 * The backing card under a sticker: the ink's size, floored so a sliver of ink still
 * gets a card, and the middle of the card's print at those proportions.
 */
export function backingCard(inkW: number, inkH: number) {
  const w = Math.max(inkW, 0.01);
  const h = Math.max(inkH, 0.01);
  return { w, h, offsetX: (1 - w) / 2, offsetY: (1 - h) / 2 };
}
