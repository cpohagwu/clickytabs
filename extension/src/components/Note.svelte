<script lang="ts">
  import { type NoteLine, type NoteState } from '@/lib/notes/store';
  import { roughArrow, seedOf } from '@/lib/notes/rough';
  import { texToMathML } from '@/lib/notes/texlite';

  interface Props {
    note: NoteState;
    onClose: () => void;
    onPin: () => void;
    onMove: (x: number, y: number) => void;
    onMeasure: (height: number) => void;
  }

  let { note, onClose, onPin, onMove, onMeasure }: Props = $props();

  type Block = { kind: 'line'; line: NoteLine } | { kind: 'table'; rows: NoteLine[] };

  // Consecutive rows form one table; its first row is the header.
  const blocks = $derived.by((): Block[] => {
    const out: Block[] = [];
    for (const line of note.lines) {
      const last = out.at(-1);
      if (line.style === 'row' && last?.kind === 'table') last.rows.push(line);
      else if (line.style === 'row') out.push({ kind: 'table', rows: [line] });
      else out.push({ kind: 'line', line });
    }
    return out;
  });

  let height = $state(0);
  $effect(() => {
    if (height) onMeasure(height);
  });

  /** A formula wider than the note shrinks to fit (down to 11 px) instead of being cut off at the edge. */
  function math(node: HTMLElement, tex: string) {
    const fit = (): void => {
      node.style.fontSize = '';
      const room = node.clientWidth;
      const needed = node.scrollWidth;
      if (room === 0 || needed <= room) return;
      const base = parseFloat(getComputedStyle(node).fontSize) || 17;
      node.style.fontSize = `${Math.max(11, Math.floor((base * room) / needed))}px`;
    };
    const render = (value: string): void => {
      node.replaceChildren(texToMathML(value, node.ownerDocument));
      requestAnimationFrame(fit);
    };
    render(tex);
    return { update: render };
  }

  let drag: { id: number; dx: number; dy: number } | null = null;
  function onPointerDown(event: PointerEvent): void {
    if ((event.target as HTMLElement).closest('button')) return;
    drag = { id: event.pointerId, dx: event.clientX - note.x, dy: event.clientY - note.y };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function onPointerMove(event: PointerEvent): void {
    if (drag && event.pointerId === drag.id) onMove(event.clientX - drag.dx, event.clientY - drag.dy);
  }
  function onPointerUp(event: PointerEvent): void {
    if (drag && event.pointerId === drag.id) drag = null;
  }

  const timing = (line: NoteLine): string => `--cc-delay:${line.delayMs}ms;--cc-reveal:${line.revealMs}ms`;
</script>

<div
  class="cc-note"
  data-color={note.color}
  data-pinned={note.pinned}
  role="note"
  aria-label={note.title || 'Note'}
  style:left={`${note.x}px`}
  style:top={`${note.y}px`}
  style:--cc-tilt={`${note.rotate}deg`}
  bind:clientHeight={height}
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={onPointerUp}
  onpointercancel={onPointerUp}
>
  <div class="cc-note-controls">
    <button type="button" class="cc-note-button" aria-pressed={note.pinned} title={note.pinned ? 'Unpin' : 'Pin'}
      onclick={onPin}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2h4l-.6 4 2.6 2.4v1.1H8.6V14L8 15l-.6-1V9.5H4V8.4L6.6 6 6 2z" /></svg>
    </button>
    <button type="button" class="cc-note-button" title="Close" onclick={onClose}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
    </button>
  </div>
  {#if note.title}
    <div class="cc-note-title">{note.title}</div>
  {/if}
  {#each blocks as block, b (block.kind === 'line' ? block.line.id : `t${block.rows[0]!.id}-${b}`)}
    {#if block.kind === 'table'}
      <table class="cc-note-table">
        <tbody>
          {#each block.rows as row, r (row.id)}
            <tr>
              {#each row.cells as cell, c (c)}
                {#if r === 0}<th class="cc-write" style={timing(row)}>{cell}</th>{:else}<td class="cc-write" style={timing(row)}>{cell}</td>{/if}
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    {:else if block.line.style === 'math'}
      <div class="cc-write cc-note-math" style={timing(block.line)} use:math={block.line.text}></div>
    {:else if block.line.style === 'flow'}
      <div class="cc-write cc-note-flow" style={timing(block.line)}>
        {#each block.line.cells as box, i (i)}
          {#if i > 0}
            <svg class="cc-flow-arrow" viewBox="0 0 30 16" aria-hidden="true">
              <path d={roughArrow(3, 8, 27, 8, seedOf(`${note.id}:${block.line.id}:${i}`))} />
            </svg>
          {/if}
          <span class="cc-flow-box">{box}</span>
        {/each}
      </div>
    {:else}
      <div class="cc-write cc-note-line" data-style={block.line.style} style={timing(block.line)}>{block.line.text}</div>
    {/if}
  {/each}
</div>

<style>
  .cc-note {
    --cc-paper: #fff4a8;
    --cc-paper-edge: #f1dd73;
    --cc-ink: #26282e;
    position: fixed;
    box-sizing: border-box;
    width: 270px;
    min-height: 120px;
    max-height: calc(100vh - 32px);
    overflow: hidden;
    padding: 14px 16px 16px;
    color: var(--cc-ink);
    background:
      linear-gradient(180deg, rgba(255, 255, 255, 0.35), rgba(255, 255, 255, 0) 38%),
      linear-gradient(0deg, var(--cc-paper-edge), var(--cc-paper) 18%);
    border-radius: 3px 3px 10px 4px;
    box-shadow:
      0 1px 1px rgba(0, 0, 0, 0.08),
      0 10px 22px -6px rgba(20, 22, 30, 0.38),
      inset 0 -10px 18px -14px rgba(120, 90, 0, 0.35);
    font-family: 'Segoe Print', 'Ink Free', 'Bradley Hand', 'Chalkboard SE', 'Comic Sans MS', cursive;
    font-size: 15px;
    line-height: 1.35;
    transform: rotate(var(--cc-tilt));
    pointer-events: auto;
    cursor: grab;
    user-select: none;
    animation: cc-note-in 0.32s cubic-bezier(0.2, 0.9, 0.3, 1.2);
  }
  .cc-note:active {
    cursor: grabbing;
  }
  .cc-note[data-color='blue'] {
    --cc-paper: #d3e9ff;
    --cc-paper-edge: #b4d4f6;
  }
  .cc-note[data-color='green'] {
    --cc-paper: #d8f6d2;
    --cc-paper-edge: #b6e4ad;
  }
  .cc-note[data-color='pink'] {
    --cc-paper: #ffdbe6;
    --cc-paper-edge: #f6bccd;
  }
  .cc-note[data-pinned='true'] {
    box-shadow:
      0 1px 1px rgba(0, 0, 0, 0.08),
      0 10px 22px -6px rgba(20, 22, 30, 0.38),
      0 0 0 2px rgba(47, 111, 214, 0.55);
  }
  .cc-note-controls {
    position: absolute;
    top: 6px;
    right: 6px;
    display: flex;
    gap: 2px;
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .cc-note:hover .cc-note-controls,
  .cc-note:focus-within .cc-note-controls,
  .cc-note[data-pinned='true'] .cc-note-controls {
    opacity: 1;
  }
  .cc-note-button {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.55);
    color: var(--cc-ink);
    cursor: pointer;
  }
  .cc-note-button:hover,
  .cc-note-button[aria-pressed='true'] {
    background: rgba(255, 255, 255, 0.9);
  }
  .cc-note-button svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
  }
  .cc-note-button[aria-pressed='true'] svg {
    fill: currentColor;
  }
  .cc-note-title {
    margin: 0 30px 8px 0;
    font-size: 18px;
    font-weight: 700;
    line-height: 1.2;
  }
  .cc-note-line {
    margin: 2px 0 4px;
    overflow-wrap: anywhere;
  }
  .cc-note-line[data-style='title'] {
    margin-top: 6px;
    font-size: 16.5px;
    font-weight: 700;
    text-decoration: underline;
    text-decoration-thickness: 1.5px;
    text-underline-offset: 3px;
  }
  .cc-note-math {
    margin: 6px 0 8px;
    font-size: 17px;
    overflow-x: auto;
  }
  .cc-note-math :global(math) {
    font-family: 'Cambria Math', 'STIX Two Math', math, serif;
  }
  .cc-note-table {
    width: 100%;
    margin: 6px 0 8px;
    border-collapse: collapse;
    font-size: 14px;
  }
  .cc-note-table th,
  .cc-note-table td {
    padding: 2px 6px;
    border-bottom: 1.5px solid rgba(38, 40, 46, 0.35);
    text-align: left;
    vertical-align: top;
  }
  .cc-note-table th {
    border-bottom-width: 2px;
    border-bottom-color: rgba(38, 40, 46, 0.7);
  }
  .cc-note-flow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    margin: 8px 0;
  }
  .cc-flow-box {
    padding: 3px 9px;
    border: 2px solid rgba(38, 40, 46, 0.85);
    border-radius: 255px 15px 225px 15px / 15px 225px 15px 255px;
    background: rgba(255, 255, 255, 0.4);
    font-size: 14px;
  }
  .cc-flow-arrow {
    flex: none;
    width: 28px;
    height: 16px;
    fill: none;
    stroke: rgba(38, 40, 46, 0.85);
    stroke-width: 1.8;
    stroke-linecap: round;
  }
  /* Writing: each line is revealed left to right, after the line before it. */
  .cc-write {
    animation: cc-write var(--cc-reveal, 600ms) linear var(--cc-delay, 0ms) both;
  }
  @keyframes cc-write {
    from {
      clip-path: inset(0 100% 0 0);
    }
    to {
      clip-path: inset(0 0 0 0);
    }
  }
  @keyframes cc-note-in {
    from {
      opacity: 0;
      transform: rotate(var(--cc-tilt)) translateY(-8px) scale(0.96);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .cc-note,
    .cc-write {
      animation: none;
    }
  }
</style>
