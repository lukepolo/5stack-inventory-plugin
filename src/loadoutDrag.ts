export interface DragCell {
  contains(node: unknown): boolean;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number };
}

// dragleave also fires on a move onto one of the cell's own children. A browser that
// sends it without a relatedTarget leaves the pointer to decide.
export function dragLeftCell(cell: DragCell, to: unknown, x: number, y: number): boolean {
  if (to) {
    return !cell.contains(to);
  }
  const box = cell.getBoundingClientRect();
  return x < box.left || x >= box.right || y < box.top || y >= box.bottom;
}
