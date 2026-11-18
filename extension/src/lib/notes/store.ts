/**
 * The note board: sticky notes the companion writes on while it talks (`note`, `write` and `erase` directives).
 *
 * Lines are written one after another: each line starts once the one before it has finished writing, so a burst of
 * lines (a typed turn, or several tags at one spot in the speech) still writes out. Notes are placed by layout.ts and
 * can be dragged, pinned and closed; when the screen is full, the oldest unpinned note makes room.
 */
import { get, writable } from 'svelte/store';

import type { NoteDirective, OpenNote, WriteDirective } from '../protocol.gen';
import { NOTE_MIN_HEIGHT, NOTE_WIDTH, placeNote, type Rect } from './layout';
import { seedOf } from './rough';

export type LineStyle = WriteDirective['style'];
export type NoteColor = 'yellow' | 'blue' | 'green' | 'pink';

export interface NoteLine {
  id: number;
  style: NonNullable<LineStyle>;
  text: string;
  cells: string[];
  /** When the line starts writing (ms after it was added) and how long writing takes. */
  delayMs: number;
  revealMs: number;
}

export interface NoteState {
  id: string;
  title: string;
  color: NoteColor;
  rotate: number;
  x: number;
  y: number;
  pinned: boolean;
  lines: NoteLine[];
}

export interface NoteDebug {
  id: string;
  title: string;
  lines: string[];
  x: number;
  y: number;
}

export interface BoardDeps {
  viewport(): { width: number; height: number };
  /** Rects the notes must stay clear of: the bubble, the panel, the model. */
  avoid(): Rect[];
  /** A page element's rect, for notes placed beside one. */
  rectOf(ref: string): Rect | null;
  now?(): number;
  reducedMotion?(): boolean;
}

const COLORS: NoteColor[] = ['yellow', 'blue', 'green', 'pink'];
const MAX_NOTES = 6;
const MAX_LINES = 40;
const MS_PER_CHAR = 28;
const MAX_REVEAL_MS = 1200;
const SUMMARY_CHARS = 300;

export const notesStore = writable<NoteState[]>([]);

export function revealMs(style: NonNullable<LineStyle>, text: string, cells: readonly string[]): number {
  if (style === 'math') return 650;
  if (style === 'flow') return Math.min(300 * Math.max(cells.length, 1), 1800);
  return Math.min(Math.max(text.length * MS_PER_CHAR, 250), MAX_REVEAL_MS);
}

export class NoteBoard {
  private notes: NoteState[] = [];
  private lineIds = 0;
  private colors = 0;
  /** When the current writing finishes (performance.now() ms): the next line starts there. */
  private busyUntil = 0;
  /** Sizes the rendered notes reported (placement uses them; a new note is assumed NOTE_MIN_HEIGHT tall). */
  private readonly heights = new Map<string, number>();

  constructor(private readonly deps: BoardDeps) {}

  private now(): number {
    return this.deps.now?.() ?? performance.now();
  }

  private publish(): void {
    notesStore.set(this.notes.map((note) => ({ ...note, lines: [...note.lines] })));
  }

  private rect(note: NoteState): Rect {
    return { x: note.x, y: note.y, w: NOTE_WIDTH, h: this.heights.get(note.id) ?? NOTE_MIN_HEIGHT };
  }

  /** The rendered size of a note (its lines grow it). */
  measured(id: string, height: number): void {
    this.heights.set(id, Math.max(height, 60));
  }

  open(directive: Pick<NoteDirective, 'note_id' | 'title' | 'near'>): void {
    if (this.notes.some((note) => note.id === directive.note_id)) return;
    const size = { w: NOTE_WIDTH, h: NOTE_MIN_HEIGHT };
    const near = directive.near ? this.deps.rectOf(directive.near) : null;
    let at = placeNote(size, this.deps.viewport(), this.notes.map((n) => this.rect(n)), this.deps.avoid(), near);
    while (!at) {
      const oldest = this.notes.find((note) => !note.pinned);
      if (!oldest) break;
      this.remove(oldest.id, false);
      at = placeNote(size, this.deps.viewport(), this.notes.map((n) => this.rect(n)), this.deps.avoid(), near);
    }
    const viewport = this.deps.viewport();
    const fallback = { x: Math.max(16, viewport.width - NOTE_WIDTH - 16), y: 64 };
    if (this.notes.length >= MAX_NOTES) {
      const oldest = this.notes.find((note) => !note.pinned) ?? this.notes[0]!;
      this.remove(oldest.id, false);
    }
    const seed = seedOf(directive.note_id);
    this.notes.push({
      id: directive.note_id,
      title: directive.title ?? '',
      color: COLORS[this.colors++ % COLORS.length]!,
      rotate: ((seed % 1000) / 1000 - 0.5) * 3,            // -1.5 .. 1.5 degrees
      ...(at ?? fallback),
      pinned: false,
      lines: [],
    });
    this.publish();
  }

  write(directive: WriteDirective): void {
    let note = this.notes.find((n) => n.id === directive.note_id);
    if (!note) {
      this.open({ note_id: directive.note_id });            // a line for a note we never saw starts it
      note = this.notes.find((n) => n.id === directive.note_id);
      if (!note) return;
    }
    if (note.lines.length >= MAX_LINES) return;
    const style = directive.style ?? 'text';
    const cells = directive.cells ?? [];
    const text = directive.text ?? '';
    const now = this.now();
    const reveal = this.deps.reducedMotion?.() ? 0 : revealMs(style, text, cells);
    const delay = Math.max(0, this.busyUntil - now);
    this.busyUntil = now + delay + reveal;
    note.lines = [...note.lines, { id: ++this.lineIds, style, text, cells, delayMs: delay, revealMs: reveal }];
    this.publish();
  }

  erase(): void {
    this.notes = [];
    this.busyUntil = 0;
    this.heights.clear();
    this.publish();
  }

  private remove(id: string, publish = true): void {
    this.notes = this.notes.filter((note) => note.id !== id);
    this.heights.delete(id);
    if (publish) this.publish();
  }

  close(id: string): void {
    this.remove(id);
  }

  /** Esc: the newest note goes. True if one did. */
  closeNewest(): boolean {
    const newest = this.notes.at(-1);
    if (!newest) return false;
    this.remove(newest.id);
    return true;
  }

  togglePin(id: string): void {
    this.notes = this.notes.map((note) => (note.id === id ? { ...note, pinned: !note.pinned } : note));
    this.publish();
  }

  move(id: string, x: number, y: number): void {
    const viewport = this.deps.viewport();
    this.notes = this.notes.map((note) => (note.id === id
      ? { ...note, x: Math.min(Math.max(x, 0), viewport.width - 60), y: Math.min(Math.max(y, 0), viewport.height - 40) }
      : note));
    this.publish();
  }

  get count(): number {
    return this.notes.length;
  }

  /** What the next turn's page context says about the notes (oldest first: the last is the current note). */
  openNotes(): OpenNote[] {
    return this.notes.map((note) => ({
      note_id: note.id,
      title: note.title.slice(0, 80),
      text: note.lines.map((line) => line.text).join(' / ').slice(0, SUMMARY_CHARS),
    }));
  }

  rects(): Rect[] {
    return this.notes.map((note) => this.rect(note));
  }

  debug(): NoteDebug[] {
    return get(notesStore).map((note) => ({
      id: note.id, title: note.title, lines: note.lines.map((line) => line.text), x: note.x, y: note.y,
    }));
  }
}
