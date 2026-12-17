/**
 * Where a new note goes (pure, unit-tested): in a column from the right edge of the viewport, top to bottom, clear of
 * the bubble, the panel and the model; beside a page element when the brain asked for that. Null when nothing fits:
 * the board then fades out its oldest unpinned note and asks again.
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const NOTE_WIDTH = 270;
export const NOTE_MIN_HEIGHT = 190;
const MARGIN = 16;
const GAP = 14;
const TOP = 64;
const STEP = 12;
const MAX_COLUMNS = 3;

export function overlaps(a: Rect, b: Rect, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

function fits(rect: Rect, viewport: { width: number; height: number }, blocked: readonly Rect[]): boolean {
  if (rect.x < MARGIN || rect.y < MARGIN / 2 || rect.x + rect.w > viewport.width - MARGIN
    || rect.y + rect.h > viewport.height - MARGIN) {
    return false;
  }
  return blocked.every((other) => !overlaps(rect, other, GAP / 2));
}

export function placeNote(size: { w: number; h: number }, viewport: { width: number; height: number },
  notes: readonly Rect[], avoid: readonly Rect[], near?: Rect | null): { x: number; y: number } | null {
  const blocked = [...notes, ...avoid];
  if (near) {
    const candidates = [
      { x: near.x + near.w + GAP, y: near.y },
      { x: near.x - size.w - GAP, y: near.y },
      { x: near.x, y: near.y + near.h + GAP },
      { x: near.x, y: near.y - size.h - GAP },
    ];
    for (const at of candidates) {
      const rect = { ...at, ...size };
      if (fits(rect, viewport, blocked)) return at;
    }
  }
  for (let column = 0; column < MAX_COLUMNS; column += 1) {
    const x = viewport.width - MARGIN - size.w - column * (size.w + GAP);
    for (let y = TOP; y + size.h <= viewport.height - MARGIN; y += STEP) {
      const rect = { x, y, ...size };
      if (fits(rect, viewport, blocked)) return { x, y };
    }
  }
  return null;
}
