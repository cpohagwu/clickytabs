// @vitest-environment happy-dom
/** Notes: the TeX subset, where notes go, the hand-drawn strokes and the board. */
import { get } from 'svelte/store';
import { describe, expect, it } from 'vitest';

import { NOTE_MIN_HEIGHT, NOTE_WIDTH, overlaps, placeNote, type Rect } from '@/lib/notes/layout';
import { roughArrow, roughRect, seeded } from '@/lib/notes/rough';
import { NoteBoard, notesStore, revealMs } from '@/lib/notes/store';
import { texToMathML } from '@/lib/notes/texlite';

const tags = (element: Element): string => {
  const children = [...element.children].map(tags).join('');
  return children ? `<${element.localName}>${children}</${element.localName}>`
    : `<${element.localName}>${element.textContent}</${element.localName}>`;
};

describe('texlite', () => {
  it('writes fractions, roots, scripts and big operators as MathML', () => {
    const math = texToMathML('\\frac{a}{b} = \\sqrt{x^2 + y_1^2}');
    expect(math.namespaceURI).toBe('http://www.w3.org/1998/Math/MathML');
    expect(math.getAttribute('display')).toBe('block');
    expect(tags(math)).toBe('<math><mrow><mfrac><mrow><mi>a</mi></mrow><mrow><mi>b</mi></mrow></mfrac><mo>=</mo>'
      + '<msqrt><mrow><msup><mi>x</mi><mn>2</mn></msup><mo>+</mo><msubsup><mi>y</mi><mn>1</mn><mn>2</mn></msubsup></mrow>'
      + '</msqrt></mrow></math>');
    expect(tags(texToMathML('\\sum_{i=1}^{n} i'))).toContain('<munderover><mo>∑</mo>');
    expect(tags(texToMathML('\\sqrt[3]{8}'))).toContain('<mroot>');
  });

  it('knows Greek letters and symbols, keeps words, and shows unknown commands by name', () => {
    expect(texToMathML('\\alpha \\cdot \\Omega \\le \\infty').textContent).toBe('α·Ω≤∞');
    expect(texToMathML('\\text{speed} = 3').textContent).toBe('speed=3');
    expect(texToMathML('\\left( x \\right)').textContent).toBe('(x)');
    expect(texToMathML('\\weird{x}').textContent).toBe('weirdx');
    expect(texToMathML('f\'(x)').textContent).toBe('f′(x)');
  });

  it('never builds markup from the text and survives broken input', () => {
    const math = texToMathML('<img src=x onerror=alert(1)> {{{{ \\frac{ ^ _');
    expect(math.querySelector('img')).toBeNull();
    expect(math.textContent).toContain('<');
    expect(() => texToMathML('{'.repeat(200) + 'x' + '}'.repeat(200))).not.toThrow();
  });
});

describe('note layout', () => {
  const viewport = { width: 1280, height: 800 };
  const size = { w: NOTE_WIDTH, h: NOTE_MIN_HEIGHT };

  it('stacks notes from the right edge, clear of each other and of what to avoid', () => {
    const orb: Rect = { x: 1190, y: 710, w: 70, h: 70 };
    const first = placeNote(size, viewport, [], [orb])!;
    expect(first.x + NOTE_WIDTH).toBeLessThanOrEqual(viewport.width - 16);
    const placed: Rect[] = [{ ...first, ...size }];
    const second = placeNote(size, viewport, placed, [orb])!;
    expect(overlaps({ ...second, ...size }, placed[0]!)).toBe(false);
    const model: Rect = { x: 900, y: 0, w: 380, h: 800 };
    const third = placeNote(size, viewport, [], [model])!;
    expect(overlaps({ ...third, ...size }, model)).toBe(false);
  });

  it('goes beside an element when asked, and gives up when nothing fits', () => {
    const near = placeNote(size, viewport, [], [], { x: 100, y: 200, w: 200, h: 40 })!;
    expect(near).toEqual({ x: 314, y: 200 });
    expect(placeNote(size, { width: 300, height: 150 }, [], [])).toBeNull();
  });
});

describe('rough strokes', () => {
  it('are deterministic per seed and stay near their box', () => {
    expect(roughRect(100, 40, 7)).toBe(roughRect(100, 40, 7));
    expect(roughRect(100, 40, 7)).not.toBe(roughRect(100, 40, 8));
    const numbers = roughRect(100, 40, 3).match(/-?\d+(\.\d+)?/g)!.map(Number);
    expect(Math.min(...numbers)).toBeGreaterThan(-8);
    expect(Math.max(...numbers)).toBeLessThan(108);
    expect(roughArrow(0, 8, 30, 8, 1)).toMatch(/^M.* L.* L/);
    const random = seeded(42);
    expect(random()).not.toBe(random());
  });
});

describe('note board', () => {
  const board = (now: () => number) => new NoteBoard({
    viewport: () => ({ width: 1280, height: 800 }), avoid: () => [], rectOf: () => null, now,
  });

  it('writes lines one after another, starts a note for an unknown id, and summarizes notes for the brain', () => {
    let now = 1_000;
    const notes = board(() => now);
    notes.erase();
    notes.open({ note_id: 't-n1', title: 'Chain rule' });
    notes.write({ kind: 'write', note_id: 't-n1', style: 'text', text: 'outside first' });
    notes.write({ kind: 'write', note_id: 't-n1', style: 'math', text: 'f(g(x))' });
    const [first, second] = get(notesStore)[0]!.lines;
    expect(first!.delayMs).toBe(0);
    expect(second!.delayMs).toBe(revealMs('text', 'outside first', []));
    now += 5_000;                                          // long after: no wait
    notes.write({ kind: 'write', note_id: 't-n2', style: 'row', text: 'A | B', cells: ['A', 'B'] });
    expect(get(notesStore).map((n) => n.id)).toEqual(['t-n1', 't-n2']);
    expect(get(notesStore)[1]!.lines[0]!.delayMs).toBe(0);
    expect(notes.openNotes()).toEqual([
      { note_id: 't-n1', title: 'Chain rule', text: 'outside first / f(g(x))' },
      { note_id: 't-n2', title: '', text: 'A | B' },
    ]);
    expect(notes.closeNewest()).toBe(true);
    expect(notes.debug().map((n) => n.id)).toEqual(['t-n1']);
    notes.erase();
    expect(notes.count).toBe(0);
  });

  it('makes room by dropping the oldest unpinned note', () => {
    const notes = board(() => 0);
    notes.erase();
    for (let i = 1; i <= 7; i += 1) notes.open({ note_id: `n${i}`, title: `Note ${i}` });
    const ids = get(notesStore).map((n) => n.id);
    expect(ids.length).toBeLessThanOrEqual(6);
    expect(ids).toContain('n7');
    expect(ids).not.toContain('n1');
    notes.erase();
  });
});
