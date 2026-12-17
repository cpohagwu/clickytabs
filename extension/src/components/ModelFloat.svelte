<script lang="ts">
  import { onMount } from 'svelte';

  import { type KitController, kitStore, modelRect } from '@/lib/kit/controller';

  interface Props {
    kit: KitController;
    /** Receives the element the kit frame (a sandboxed iframe) lives in; it is never moved afterwards. */
    onBody: (body: HTMLElement) => void;
  }

  let { kit, onBody }: Props = $props();

  const MIN_SIZE = 220;
  let body: HTMLElement;
  let viewport = $state({ width: innerWidth, height: innerHeight });
  let custom = $state<{ x: number; y: number; size: number } | null>(null);

  // Right of center, square, clear of the bubble in the bottom-right corner.
  const box = $derived.by(() => {
    const { width, height } = viewport;
    const size = custom?.size ?? Math.round(Math.max(MIN_SIZE, Math.min(520, width * 0.45, height * 0.7)));
    const x = custom?.x ?? Math.min(Math.round(width / 2 + 16), width - size - 16);
    const y = custom?.y ?? Math.max(56, Math.round((height - size) / 2 - 40));
    return { x: Math.max(0, Math.min(x, width - 80)), y: Math.max(0, Math.min(y, height - 80)), size };
  });

  $effect(() => {
    modelRect.set($kitStore.open ? { x: box.x, y: box.y, w: box.size, h: box.size } : null);
  });

  onMount(() => {
    onBody(body);
    const onResize = (): void => {
      viewport = { width: innerWidth, height: innerHeight };
    };
    addEventListener('resize', onResize);
    return () => removeEventListener('resize', onResize);
  });

  let drag: { id: number; mode: 'move' | 'resize'; x0: number; y0: number; start: { x: number; y: number; size: number } } | null = null;
  function begin(event: PointerEvent, mode: 'move' | 'resize'): void {
    if ((event.target as HTMLElement).closest('button')) return;
    drag = { id: event.pointerId, mode, x0: event.clientX, y0: event.clientY, start: { ...box } };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }
  function moved(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x0;
    const dy = event.clientY - drag.y0;
    custom = drag.mode === 'move'
      ? { ...drag.start, x: drag.start.x + dx, y: drag.start.y + dy }
      : { ...drag.start, size: Math.max(MIN_SIZE, Math.min(drag.start.size + Math.max(dx, dy), viewport.width * 0.9)) };
  }
  function ended(event: PointerEvent): void {
    if (drag && event.pointerId === drag.id) drag = null;
  }
</script>

<div
  class="cc-model"
  data-open={$kitStore.open}
  data-status={$kitStore.status}
  aria-hidden={!$kitStore.open}
  style:left={`${box.x}px`}
  style:top={`${box.y}px`}
  style:width={`${box.size}px`}
  style:height={`${box.size}px`}
>
  <div bind:this={body} class="cc-model-body"></div>
  {#if $kitStore.open}
    <div
      class="cc-model-pill"
      role="toolbar"
      aria-label={$kitStore.title || 'Model'}
      tabindex="-1"
      onpointerdown={(event) => begin(event, 'move')}
      onpointermove={moved}
      onpointerup={ended}
      onpointercancel={ended}
    >
      <svg class="cc-model-grab" viewBox="0 0 12 12" aria-hidden="true">
        <circle cx="3" cy="3" r="1.2" /><circle cx="9" cy="3" r="1.2" /><circle cx="3" cy="9" r="1.2" /><circle cx="9" cy="9" r="1.2" />
      </svg>
      <span class="cc-model-title">
        {$kitStore.status === 'building' ? `Building ${$kitStore.title || 'a model'}...` : $kitStore.title}
      </span>
      <button type="button" class="cc-model-close" title="Close" onclick={() => kit.close()}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
      </button>
    </div>
    {#if $kitStore.status === 'failed' && $kitStore.error}
      <div class="cc-model-error" role="status">{$kitStore.error}</div>
    {/if}
    <div
      class="cc-model-grip"
      role="separator"
      aria-label="Resize"
      onpointerdown={(event) => begin(event, 'resize')}
      onpointermove={moved}
      onpointerup={ended}
      onpointercancel={ended}
    ></div>
  {/if}
</div>

<style>
  .cc-model {
    position: fixed;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.35s ease;
  }
  .cc-model[data-open='true'] {
    opacity: 1;
  }
  .cc-model-body {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  /* The kit frame: transparent over the page. Its color-scheme matches scene.html's, or Chrome paints it opaque. */
  .cc-model-body :global(.cc-scene-frame) {
    display: block;
    width: 100%;
    height: 100%;
    border: 0;
    background: transparent;
    color-scheme: light;
  }
  .cc-model-pill {
    position: absolute;
    top: 6px;
    left: 50%;
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: calc(100% - 24px);
    padding: 3px 4px 3px 8px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.78);
    color: #25272d;
    box-shadow: 0 2px 10px rgba(16, 20, 34, 0.18);
    font: 600 12px/1.2 var(--cc-font, system-ui, sans-serif);
    transform: translateX(-50%);
    opacity: 0.4;
    pointer-events: auto;
    cursor: grab;
    transition: opacity 0.15s ease;
    backdrop-filter: blur(6px);
  }
  .cc-model-pill:hover,
  .cc-model-pill:focus-within,
  .cc-model[data-status='building'] .cc-model-pill {
    opacity: 1;
  }
  .cc-model-pill:active {
    cursor: grabbing;
  }
  .cc-model-grab {
    flex: none;
    width: 11px;
    height: 11px;
    fill: currentColor;
    opacity: 0.55;
  }
  .cc-model-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-model-close {
    display: grid;
    flex: none;
    place-items: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .cc-model-close:hover {
    background: rgba(0, 0, 0, 0.08);
  }
  .cc-model-close svg {
    width: 12px;
    height: 12px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
  }
  .cc-model-error {
    position: absolute;
    left: 50%;
    bottom: 12px;
    max-width: 80%;
    padding: 6px 10px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.9);
    color: #8a1c1c;
    font: 12px/1.3 var(--cc-font, system-ui, sans-serif);
    transform: translateX(-50%);
  }
  .cc-model-grip {
    position: absolute;
    right: 2px;
    bottom: 2px;
    width: 16px;
    height: 16px;
    border-right: 2px solid rgba(120, 128, 150, 0.55);
    border-bottom: 2px solid rgba(120, 128, 150, 0.55);
    border-radius: 0 0 6px 0;
    pointer-events: auto;
    cursor: nwse-resize;
    opacity: 0.5;
  }
  .cc-model-grip:hover {
    opacity: 1;
  }
</style>
