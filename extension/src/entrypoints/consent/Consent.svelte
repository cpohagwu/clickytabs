<script lang="ts">
  /**
   * The consent window for a task. An extension popup window (not part of the page, so a page can't overlay or
   * clickjack it). It shows the goal verbatim and the site(s); the buttons arm after a short delay and only accept
   * real clicks. "Always" is offered only for a task that stays on the site of the user's own tab. In "site" mode it
   * asks whether a running task may use one more site.
   */
  import { onMount } from 'svelte';

  import { APP_NAME } from '@/lib/brand';
  import type { ConsentMode, ConsentView } from '@/lib/messages';
  import { request } from '@/lib/sw-client';

  const ARM_MS = 1500;
  const params = new URLSearchParams(location.search);
  const taskId = params.get('task') ?? '';
  const mode: ConsentMode = params.get('mode') === 'site' ? 'site' : 'task';

  let view = $state<ConsentView | null>(null);
  let error = $state<string | null>(null);
  let armed = $state(false);
  let sending = $state(false);

  onMount(() => {
    void request({ type: 'consent.get', taskId, mode }).then((reply) => {
      if (!reply || 'ok' in reply) error = reply && 'error' in reply ? reply.error : 'This request is no longer open.';
      else view = reply;
    });
    const timer = setTimeout(() => (armed = true), ARM_MS);
    return () => clearTimeout(timer);
  });

  async function decide(event: MouseEvent, decision: 'allow_once' | 'always' | 'deny'): Promise<void> {
    if (!event.isTrusted || (!armed && decision !== 'deny') || sending) return;
    sending = true;
    await request({ type: 'consent.decide', taskId, mode, decision });
    window.close();
  }
</script>

<main class="consent">
  <h1>
    {mode === 'site' ? `Let ${APP_NAME} use one more site?`
      : view?.newTab ? `Let ${APP_NAME} do this in a new tab?` : `Let ${APP_NAME} do this in your tab?`}
  </h1>
  {#if error}
    <p class="error">{error}</p>
    <button type="button" class="btn" onclick={() => window.close()}>Close</button>
  {:else if view}
    <section class="goal" aria-label="The task, as the assistant wrote it">
      <p class="label">The task</p>
      <blockquote data-testid="consent-goal">{view.goal}</blockquote>
    </section>

    <dl class="facts">
      {#if view.mode === 'site'}
        <dt>It wants</dt>
        <dd class="warn" data-testid="consent-site">{view.site}</dd>
        <dt>Allowed so far</dt>
        <dd data-testid="consent-tab-site">{view.tabSite}</dd>
      {:else if view.newTab}
        <dt>Opens</dt>
        <dd data-testid="consent-tab-site">{view.tabSite}{view.startUrl ? ` · ${view.startUrl}` : ''}</dd>
      {:else}
        <dt>Your tab</dt>
        <dd data-testid="consent-tab-site">{view.tabSite}{view.tabTitle ? ` · ${view.tabTitle}` : ''}</dd>
        {#if view.crossSite}
          <dt>Acts on</dt>
          <dd class="warn" data-testid="consent-task-site">{view.taskSite} (a different site)</dd>
        {/if}
      {/if}
    </dl>

    <p class="how" data-testid="consent-how">
      {#if view.mode === 'site'}
        The task asks to go to {view.site} too. {APP_NAME} will click and type there as you, and asks before anything
        that can't be undone.
      {:else if view.newTab}
        {APP_NAME} will open {view.tabSite} in a new tab and click and type there as you. It asks before anything that
        can't be undone.
      {:else}
        {APP_NAME} will click and type in this tab as you. It asks before anything that can't be undone.
      {/if}
      You can stop it at any time from the tab.
    </p>
    {#if view.mode === 'site' || view.crossSite}
      <p class="warn-box">This goes to a different site from the one you're on. Check that you asked for this.</p>
    {/if}

    <div class="actions">
      <button type="button" class="btn deny" data-testid="consent-deny" onclick={(e) => decide(e, 'deny')}>Don't allow</button>
      {#if view.canAlways}
        <button type="button" class="btn" data-testid="consent-always" disabled={!armed || sending}
          onclick={(e) => decide(e, 'always')}>Always allow on {view.tabSite}</button>
      {/if}
      <button type="button" class="btn allow" data-testid="consent-allow" disabled={!armed || sending}
        onclick={(e) => decide(e, 'allow_once')}>{view.mode === 'site' ? 'Allow' : 'Allow once'}</button>
    </div>
  {:else}
    <p>Loading…</p>
  {/if}
</main>

<style>
  .consent {
    display: grid;
    gap: 14px;
    max-width: 520px;
    margin: 0 auto;
    padding: 22px 24px 24px;
  }
  h1 {
    margin: 0;
    font-size: 18px;
  }
  .label {
    margin: 0 0 4px;
    color: var(--cc-text-dim);
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  blockquote {
    margin: 0;
    padding: 10px 12px;
    border-left: 3px solid var(--cc-cyan);
    border-radius: 8px;
    background: rgb(255 255 255 / 0.06);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 6px 14px;
    margin: 0;
  }
  dt {
    color: var(--cc-text-dim);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .how {
    margin: 0;
    color: var(--cc-text-dim);
    font-size: 13px;
  }
  .warn {
    color: var(--cc-amber);
  }
  .warn-box,
  .error {
    margin: 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: rgb(245 165 36 / 0.14);
    color: #ffd79a;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    justify-content: flex-end;
  }
  .btn {
    padding: 7px 14px;
    border-radius: 999px;
    border: 1px solid var(--cc-border);
    background: rgb(255 255 255 / 0.07);
    color: inherit;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .allow {
    border-color: rgb(57 245 160 / 0.6);
    background: rgb(57 245 160 / 0.16);
  }
  .deny {
    border-color: rgb(255 77 109 / 0.5);
  }
</style>
