<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';

  import { APP_NAME } from '@/lib/brand';
  import { companion } from '@/lib/companion';
  import { PTT_CHORD_LABELS } from '@/lib/prefs';

  let query = $state('');
  let shortcut = $state<string | null>(null);

  onMount(() => {
    void browser.commands.getAll().then((commands) => {
      shortcut = commands.find((c) => c.name === 'toggle-listen')?.shortcut || null;
    });
  });

  function search(event: SubmitEvent): void {
    event.preventDefault();
    const text = query.trim();
    if (!text) return;
    // The user's own default search engine (Chrome Web Store policy for new tab pages).
    void browser.search.query({ text, disposition: 'CURRENT_TAB' });
  }
</script>

<main>
  <div class="mark" aria-hidden="true"></div>
  <form role="search" onsubmit={search}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.6-3.6" /></svg>
    <input type="search" data-testid="newtab-search" placeholder="Search the web" aria-label="Search the web"
      autocomplete="off" spellcheck="false" bind:value={query} />
  </form>
  <p class="help" data-testid="newtab-help">
    {PTT_CHORD_LABELS[$companion.chord]} and ask {APP_NAME} anything (click the page first), or press and hold the
    bubble.{#if shortcut}{` ${shortcut} starts and stops listening from anywhere.`}{/if}
  </p>
</main>

<style>
  :global(:root) {
    --nt-bg: #f6f7fb;
    --nt-text: #1d2033;
    --nt-dim: #5f6480;
    --nt-field: #ffffff;
    --nt-line: rgb(29 32 51 / 0.12);
  }
  @media (prefers-color-scheme: dark) {
    :global(:root) {
      --nt-bg: #0d0f1c;
      --nt-text: #eef1ff;
      --nt-dim: #a3a9c9;
      --nt-field: #171a2c;
      --nt-line: rgb(255 255 255 / 0.12);
    }
  }
  :global(html),
  :global(body) {
    height: 100%;
    margin: 0;
    background: var(--nt-bg);
    color: var(--nt-text);
    font: 15px/1.5 var(--cc-font);
  }

  main {
    box-sizing: border-box;
    min-height: 100vh;
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 22px;
    padding: 24px 16px 18vh;
  }

  /* the bubble, as on the toolbar (components/Orb.svelte) */
  .mark {
    position: relative;
    width: 64px;
    height: 64px;
    border-radius: 50%;
    background:
      radial-gradient(ellipse 22% 14% at 32% 26%, rgb(255 255 255 / 0.95), rgb(255 255 255 / 0.4) 60%, transparent 100%),
      radial-gradient(circle at 72% 76%, rgb(255 255 255 / 0.55), transparent 9%),
      rgb(150 140 255 / 0.14);
    box-shadow: var(--cc-glow-cyan);
  }
  .mark::before {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: conic-gradient(var(--cc-cyan), var(--cc-violet), var(--cc-magenta), #ff9ad8, var(--cc-violet),
        var(--cc-cyan));
    -webkit-mask: radial-gradient(circle, transparent 50%, #000 64%);
    mask: radial-gradient(circle, transparent 50%, #000 64%);
  }

  form {
    position: relative;
    width: min(560px, calc(100vw - 32px));
  }
  svg {
    position: absolute;
    left: 18px;
    top: 50%;
    width: 20px;
    height: 20px;
    transform: translateY(-50%);
    fill: none;
    stroke: var(--nt-dim);
    stroke-width: 2;
    stroke-linecap: round;
  }
  input {
    box-sizing: border-box;
    width: 100%;
    padding: 14px 18px 14px 50px;
    border: 1px solid var(--nt-line);
    border-radius: 999px;
    background: var(--nt-field);
    color: var(--nt-text);
    font: inherit;
    font-size: 16px;
    box-shadow: 0 2px 10px rgb(10 12 24 / 0.08);
    outline: none;
  }
  input:focus {
    border-color: var(--cc-violet);
    box-shadow: 0 0 0 3px rgb(124 92 255 / 0.25);
  }

  .help {
    max-width: 560px;
    margin: 0;
    color: var(--nt-dim);
    font-size: 13px;
    text-align: center;
  }
</style>
