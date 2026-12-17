/**
 * Part labels for kit models: numbered paper chips beside the model, each joined to its part by a leader line.
 * Drawn as DOM in the sandbox page (crisp text at any size) from the anchors the Worker projects every other frame.
 * Built with createElement and inline styles only: no markup strings, no stylesheet needed.
 */
import type { KitLabel } from './types';

const SVG = 'http://www.w3.org/2000/svg';
const PUSH_X = 46;
const PUSH_Y = 30;
const EDGE = 6;
const GAP = 4;

interface Chip {
  root: HTMLDivElement;
  text: HTMLSpanElement;
  line: SVGLineElement;
  dot: SVGCircleElement;
}

/** Where the chip goes: pushed out from the model's center, kept inside the frame (pure; unit-tested). */
export function chipPosition(label: Pick<KitLabel, 'x' | 'y'>, cx: number, cy: number, size: { w: number; h: number },
  frame: { width: number; height: number }): { left: number; top: number; side: 'left' | 'right' } {
  let dx = label.x - cx;
  let dy = label.y - cy;
  const length = Math.hypot(dx, dy);
  if (length < 1) {
    dx = 1;
    dy = -0.3;
  } else {
    dx /= length;
    dy /= length;
  }
  const side = dx >= 0 ? 'right' : 'left';
  const px = label.x + dx * PUSH_X;
  const py = label.y + dy * PUSH_Y;
  let left = side === 'right' ? px : px - size.w;
  let top = py - size.h / 2;
  left = Math.min(Math.max(left, EDGE), frame.width - size.w - EDGE);
  top = Math.min(Math.max(top, EDGE), frame.height - size.h - EDGE);
  return { left, top, side };
}

export class LabelLayer {
  private readonly svg: SVGSVGElement;
  private readonly chips = new Map<number, Chip>();

  constructor(private readonly container: HTMLElement) {
    this.svg = document.createElementNS(SVG, 'svg');
    this.svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none';
    container.append(this.svg);
  }

  private chip(label: KitLabel): Chip {
    let chip = this.chips.get(label.n);
    if (chip) return chip;
    const root = document.createElement('div');
    root.style.cssText = [
      'position:absolute', 'left:0', 'top:0', 'display:flex', 'align-items:center', 'gap:6px', 'max-width:180px',
      'padding:3px 9px 3px 4px', 'border-radius:8px', 'background:#fffdf5', 'color:#25272d',
      'border:1px solid rgba(40,44,52,0.14)', 'box-shadow:0 2px 8px rgba(20,24,40,0.22)',
      'font:600 12.5px/1.25 system-ui,"Segoe UI",sans-serif', 'white-space:nowrap', 'pointer-events:none',
      'opacity:0', 'transform:scale(0.85)', 'transition:opacity 0.25s ease, transform 0.25s ease',
    ].join(';');
    const badge = document.createElement('span');
    badge.textContent = String(label.n);
    badge.style.cssText = 'display:inline-grid;place-items:center;min-width:18px;height:18px;border-radius:9px;'
      + 'background:#2f6fd6;color:#fff;font:700 11px/1 system-ui,sans-serif';
    const text = document.createElement('span');
    text.style.cssText = 'overflow:hidden;text-overflow:ellipsis';
    root.append(badge, text);
    const line = document.createElementNS(SVG, 'line');
    line.setAttribute('stroke', 'rgba(255,253,245,0.95)');
    line.setAttribute('stroke-width', '1.6');
    line.style.filter = 'drop-shadow(0 0 1.5px rgba(20,24,40,0.8))';
    const dot = document.createElementNS(SVG, 'circle');
    dot.setAttribute('r', '3');
    dot.setAttribute('fill', '#2f6fd6');
    dot.setAttribute('stroke', '#fff');
    dot.setAttribute('stroke-width', '1.2');
    this.svg.append(line, dot);
    this.container.append(root);
    requestAnimationFrame(() => {
      root.style.opacity = '1';
      root.style.transform = 'scale(1)';
    });
    chip = { root, text, line, dot };
    this.chips.set(label.n, chip);
    return chip;
  }

  update(labels: readonly KitLabel[], cx: number, cy: number): void {
    const frame = { width: this.container.clientWidth, height: this.container.clientHeight };
    const placed: { label: KitLabel; chip: Chip; left: number; top: number; w: number; h: number; side: string }[] = [];
    const seen = new Set<number>();
    for (const label of labels) {
      seen.add(label.n);
      const chip = this.chip(label);
      if (chip.text.textContent !== label.text) chip.text.textContent = label.text;
      const show = label.visible;
      chip.root.style.visibility = show ? 'visible' : 'hidden';
      chip.line.style.visibility = show ? 'visible' : 'hidden';
      chip.dot.style.visibility = show ? 'visible' : 'hidden';
      if (!show) continue;
      const w = chip.root.offsetWidth || 90;
      const h = chip.root.offsetHeight || 24;
      placed.push({ label, chip, w, h, ...chipPosition(label, cx, cy, { w, h }, frame) });
    }
    // Keep chips on the same side from overlapping: walk them top to bottom and push each below the last.
    for (const side of ['left', 'right']) {
      const column = placed.filter((p) => p.side === side).sort((a, b) => a.top - b.top);
      for (let i = 1; i < column.length; i += 1) {
        const above = column[i - 1]!;
        const item = column[i]!;
        const overlapsX = item.left < above.left + above.w && above.left < item.left + item.w;
        if (overlapsX && item.top < above.top + above.h + GAP) item.top = above.top + above.h + GAP;
      }
    }
    for (const p of placed) {
      p.chip.root.style.left = `${Math.round(p.left)}px`;
      p.chip.root.style.top = `${Math.round(p.top)}px`;
      const endX = p.side === 'right' ? p.left : p.left + p.w;
      const endY = p.top + p.h / 2;
      p.chip.line.setAttribute('x1', String(p.label.x));
      p.chip.line.setAttribute('y1', String(p.label.y));
      p.chip.line.setAttribute('x2', String(endX));
      p.chip.line.setAttribute('y2', String(endY));
      p.chip.dot.setAttribute('cx', String(p.label.x));
      p.chip.dot.setAttribute('cy', String(p.label.y));
    }
    for (const [n, chip] of this.chips) {
      if (seen.has(n)) continue;
      chip.root.remove();
      chip.line.remove();
      chip.dot.remove();
      this.chips.delete(n);
    }
  }

  clear(): void {
    this.update([], 0, 0);
  }
}
