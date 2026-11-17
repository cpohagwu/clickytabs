<script lang="ts">
  import { APP_NAME } from '@/lib/brand';
  import { ORB_STATE_LABELS } from '@/lib/companion';
  import { CONN_LABELS, type ConnState } from '@/lib/conn';
  import type { OrbState } from '@/lib/messages';

  interface Props {
    state: OrbState;
    conn: ConnState | 'unknown';
    hint: string;
    size?: number;
    /** 0..1 voice envelope (audio-reactive glow). */
    level?: number;
    /** Which side of the screen the orb rests on: the hover tip opens toward the page. */
    side?: 'left' | 'right';
    showTip?: boolean;
  }

  let { state, conn, hint, size = 56, level = 0, side = 'right', showTip = true }: Props = $props();

  const connLabel = $derived(conn === 'unknown' ? 'Starting…' : CONN_LABELS[conn]);
  const title = $derived(state === 'idle' ? connLabel : ORB_STATE_LABELS[state]);
  const tone = $derived(
    conn === 'connected' ? 'ok' : conn === 'connecting' || conn === 'unknown' ? 'busy' : 'attention',
  );
</script>

<div
  class="cc-orb"
  data-state={state}
  data-conn={conn}
  data-side={side}
  style:--cc-orb-size={`${size}px`}
  style:--cc-level={level.toFixed(3)}
  role="status"
  aria-live="polite"
  aria-label={`${APP_NAME}: ${connLabel}${state === 'idle' ? '' : `, ${ORB_STATE_LABELS[state].toLowerCase()}`}`}
>
  <div class="cc-orb-body">
    <div class="cc-orb-halo"></div>
    <div class="cc-orb-ring"></div>
    <div class="cc-orb-film"></div>
    <div class="cc-orb-rim"></div>
    <div class="cc-orb-shine"></div>
    <div class="cc-orb-orbit"><span></span></div>
  </div>
  <span class="cc-orb-dot" data-tone={tone}></span>
  {#if showTip}
    <div class="cc-orb-tip" aria-hidden="true">
      <strong>{title}</strong>
      <span>{hint}</span>
    </div>
  {/if}
</div>

<style>
  /*
   * A soap bubble: a clear film that softens the page behind it, an iridescent rim (the brand's cyan, violet and
   * magenta) that carries the colour, and two highlights. The rim stays wide enough to read on any page.
   */
  .cc-orb {
    --cc-level: 0;
    position: relative;
    width: var(--cc-orb-size);
    height: var(--cc-orb-size);
    border-radius: 50%;
    isolation: isolate;
    animation: cc-wobble 5.6s ease-in-out infinite;
  }

  /* audio-reactive scale lives on its own element so it composes with the breathing animation */
  .cc-orb-body {
    position: absolute;
    inset: 0;
    transform: scale(calc(1 + var(--cc-level) * 0.14));
    transition: transform 90ms linear;
  }

  .cc-orb-halo {
    position: absolute;
    inset: -10px;
    border-radius: 50%;
    background: radial-gradient(circle, rgb(0 240 255 / 0.35), rgb(124 92 255 / 0.12) 55%, transparent 70%);
    filter: blur(6px);
    opacity: calc(0.75 + var(--cc-level) * 0.25);
    transform: scale(calc(1 + var(--cc-level) * 0.45));
    transition:
      background 0.4s var(--cc-ease),
      transform 90ms linear;
    z-index: -1;
  }

  .cc-orb-ring {
    position: absolute;
    inset: -5px;
    border-radius: 50%;
    border: 2px solid transparent;
    opacity: 0;
    transition: opacity 0.3s var(--cc-ease);
  }

  /* the film: nearly clear, a faint tint, the page softly blurred through it */
  .cc-orb-film {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background:
      radial-gradient(circle at 50% 58%, rgb(124 92 255 / 0.1), rgb(0 240 255 / 0.08) 55%, transparent 70%),
      rgb(255 255 255 / 0.06);
    backdrop-filter: blur(2px) saturate(1.2);
    box-shadow:
      0 6px 16px rgb(10 12 24 / 0.22),
      var(--cc-glow-cyan);
    transition: box-shadow 0.3s var(--cc-ease), filter 0.3s var(--cc-ease);
  }

  /* the iridescent rim: a turning conic gradient masked to the outer ring */
  .cc-orb-rim {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: conic-gradient(from 0deg, var(--cc-cyan), var(--cc-violet), var(--cc-magenta), #ff9ad8,
        var(--cc-violet), var(--cc-cyan));
    -webkit-mask: radial-gradient(circle, transparent 50%, #000 64%);
    mask: radial-gradient(circle, transparent 50%, #000 64%);
    animation: cc-spin 9s linear infinite;
    transition: filter 0.3s var(--cc-ease);
  }

  /* highlights: a crisp one at the top left, a small one at the bottom right */
  .cc-orb-shine {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background:
      radial-gradient(ellipse 22% 14% at 32% 26%, rgb(255 255 255 / 0.95), rgb(255 255 255 / 0.4) 60%, transparent 100%),
      radial-gradient(circle at 72% 76%, rgb(255 255 255 / 0.55), transparent 9%);
    pointer-events: none;
  }

  /* acting: a small dot orbits the bubble */
  .cc-orb-orbit {
    position: absolute;
    inset: -6px;
    opacity: 0;
    transition: opacity 0.3s var(--cc-ease);
  }
  .cc-orb-orbit span {
    position: absolute;
    top: 0;
    left: 50%;
    width: 7px;
    height: 7px;
    margin-left: -3.5px;
    border-radius: 50%;
    background: var(--cc-green);
    box-shadow: 0 0 8px var(--cc-green);
  }

  .cc-orb-dot {
    position: absolute;
    right: 1px;
    bottom: 1px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    border: 2px solid var(--cc-bg-strong);
    background: var(--cc-amber);
  }
  .cc-orb-dot[data-tone='ok'] {
    background: var(--cc-green);
    box-shadow: 0 0 8px var(--cc-green);
  }
  .cc-orb-dot[data-tone='attention'] {
    background: var(--cc-red);
    box-shadow: 0 0 8px var(--cc-red);
  }

  /* ---------------------------------------------------------------------------------------------- states */

  .cc-orb[data-state='listening'] {
    animation: cc-pulse 0.9s var(--cc-ease) infinite;
  }
  .cc-orb[data-state='listening'] .cc-orb-film {
    box-shadow: 0 6px 16px rgb(10 12 24 / 0.22), var(--cc-glow-magenta);
  }
  .cc-orb[data-state='listening'] .cc-orb-rim {
    animation-duration: 2.4s;
  }
  .cc-orb[data-state='listening'] .cc-orb-halo {
    background: radial-gradient(circle, rgb(255 43 214 / 0.5), rgb(124 92 255 / 0.18) 55%, transparent 72%);
  }

  .cc-orb[data-state='thinking'] .cc-orb-rim {
    animation-duration: 1.2s;
  }
  .cc-orb[data-state='thinking'] .cc-orb-ring {
    opacity: 1;
    border-top-color: var(--cc-cyan);
    border-right-color: rgb(124 92 255 / 0.6);
    animation: cc-spin 0.9s linear infinite;
  }

  .cc-orb[data-state='speaking'] .cc-orb-rim {
    animation-duration: 3.2s;
  }
  .cc-orb[data-state='speaking'] .cc-orb-film {
    box-shadow:
      0 6px 16px rgb(10 12 24 / 0.22),
      0 0 calc(14px + var(--cc-level) * 26px) rgb(0 240 255 / 0.6),
      0 0 calc(30px + var(--cc-level) * 40px) rgb(124 92 255 / 0.4);
  }
  .cc-orb[data-state='speaking'] .cc-orb-halo {
    background: radial-gradient(circle, rgb(0 240 255 / 0.5), rgb(124 92 255 / 0.22) 55%, transparent 72%);
  }

  .cc-orb[data-state='acting'] .cc-orb-orbit {
    opacity: 1;
    animation: cc-spin 1.6s linear infinite;
  }
  .cc-orb[data-state='acting'] .cc-orb-rim {
    animation-duration: 4s;
  }

  .cc-orb[data-state='error'] {
    animation: cc-shake 0.42s ease-in-out 1;
  }
  .cc-orb[data-state='error'] .cc-orb-rim {
    filter: hue-rotate(-60deg) saturate(1.3);
  }
  .cc-orb[data-state='error'] .cc-orb-film {
    box-shadow: 0 6px 16px rgb(10 12 24 / 0.22), 0 0 18px rgb(255 77 109 / 0.65);
  }
  .cc-orb[data-state='error'] .cc-orb-halo {
    background: radial-gradient(circle, rgb(255 77 109 / 0.45), transparent 70%);
  }

  .cc-orb[data-conn='unauthorized'] .cc-orb-rim,
  .cc-orb[data-conn='unpaired'] .cc-orb-rim,
  .cc-orb[data-conn='disconnected'] .cc-orb-rim {
    filter: saturate(0.35) brightness(0.8);
  }

  /* ---------------------------------------------------------------------------------------------- tip */

  .cc-orb-tip {
    position: absolute;
    right: calc(100% + 12px);
    bottom: 4px;
    display: grid;
    gap: 2px;
    min-width: 180px;
    max-width: 260px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--cc-bg-strong);
    backdrop-filter: blur(var(--cc-blur)) saturate(140%);
    box-shadow: var(--cc-shadow);
    color: var(--cc-text);
    font: 12px/1.35 var(--cc-font);
    opacity: 0;
    transform: translateX(6px);
    pointer-events: none;
    transition:
      opacity 0.2s var(--cc-ease),
      transform 0.2s var(--cc-ease);
  }
  .cc-orb[data-side='left'] .cc-orb-tip {
    right: auto;
    left: calc(100% + 12px);
    transform: translateX(-6px);
  }
  .cc-orb-tip span {
    color: var(--cc-text-dim);
  }
  .cc-orb:hover .cc-orb-tip {
    opacity: 1;
    transform: none;
  }

  @keyframes cc-spin {
    to {
      transform: rotate(360deg);
    }
  }
  /* a bubble breathes unevenly: a slight squash one way, then the other */
  @keyframes cc-wobble {
    0%,
    100% {
      transform: scale(1, 1);
    }
    33% {
      transform: scale(1.02, 0.985);
    }
    66% {
      transform: scale(0.985, 1.02);
    }
  }
  @keyframes cc-pulse {
    0%,
    100% {
      transform: scale(1);
    }
    50% {
      transform: scale(1.12);
    }
  }
  @keyframes cc-shake {
    0%,
    100% {
      transform: translateX(0);
    }
    25% {
      transform: translateX(-4px);
    }
    75% {
      transform: translateX(4px);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .cc-orb,
    .cc-orb-rim,
    .cc-orb-ring,
    .cc-orb-orbit {
      animation: none !important;
    }
    .cc-orb-body,
    .cc-orb-halo {
      transform: none;
    }
  }
</style>
