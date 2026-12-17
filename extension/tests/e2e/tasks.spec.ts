/**
 * E2E on the fake profile: the tab agent. The fake brain proposes a browser task ("[task] ..."), the real consent
 * window opens (clicked here like a user would), and the fake agent model plays a shopping run in THIS tab through
 * the extension's executor: chrome.debugger types into the search box and clicks "Add to cart" (the page records that
 * the events are trusted), the agent asks before "Place order", and the tracker reports. Also: the ClickyTabs tab
 * group, the debugger let go afterwards, declining, "Always allow" (the next task skips the window), and forgetting
 * that grant in the options.
 */
import type { BrowserContext, Page } from '@playwright/test';

import { DEV_ID } from '../../playwright.config';
import { debugState, expect, openFixture, pair, popup, test } from './fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const chrome: any;

const SHOP = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mug shop</title></head>
<body style="margin:0;font:16px sans-serif">
<h1 style="margin:20px 40px">Mug shop</h1>
<p style="margin:0 40px">Signed in as alice. Cart: <span id="cart">0</span></p>
<form style="margin:20px 40px" onsubmit="return false"><input id="q" type="search" aria-label="Search"></form>
<p style="margin:20px 40px">Blue Mug - $12 <button id="add">Add to cart</button></p>
<p style="margin:20px 40px"><button id="order">Place order</button> <span id="status"></span></p>
<script>
window.trusted = [];
document.getElementById('add').addEventListener('click', (e) => {
  window.trusted.push(e.isTrusted);
  document.getElementById('cart').textContent = String(Number(document.getElementById('cart').textContent) + 1);
});
document.getElementById('order').addEventListener('click', (e) => {
  window.trusted.push(e.isTrusted);
  document.getElementById('status').textContent = 'Order placed';
});
</script></body></html>`;

/** Type a question into the HUD (reopened each time, so its input has focus after the consent window took it). */
async function ask(page: Page, ui: Page, tabId: number, text: string): Promise<void> {
  await page.bringToFront();
  const { orb } = (await debugState(ui, tabId)).layout!;
  if ((await debugState(ui, tabId)).hudOpen) {
    await page.mouse.click(orb.x + orb.width / 2, orb.y + orb.height / 2);
    await expect.poll(async () => (await debugState(ui, tabId)).hudOpen).toBe(false);
  }
  await page.mouse.click(orb.x + orb.width / 2, orb.y + orb.height / 2);
  await expect.poll(async () => (await debugState(ui, tabId)).hudOpen).toBe(true);
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await debugState(ui, tabId)).caption, { timeout: 10_000 })
    .toContain('I will ask before anything you cannot undo');
}

function consentWindow(context: BrowserContext): Promise<Page> {
  return context.waitForEvent('page', { predicate: (p) => p.url().includes('/consent.html'), timeout: 15_000 });
}

async function answer(ui: Page, tabId: number, approved: boolean): Promise<void> {
  await ui.evaluate(({ id, yes }) => chrome.runtime.sendMessage({ type: 'debug.taskAnswer', tabId: id, approved: yes }),
    { id: tabId, yes: approved });
}

test('a consented task runs in this tab with real clicks, asks before ordering, and reports back', async ({
  context, sw }) => {
  await pair(context, sw);
  const { page, tabId } = await openFixture(context, { path: 'shop', html: SHOP });
  const ui = await popup(context);
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');

  const opened = consentWindow(context);
  await ask(page, ui, tabId, '[task] add the blue mug to my cart and order it');
  const consent = await opened;
  await expect(consent.getByTestId('consent-goal')).toHaveText('add the blue mug to my cart and order it');
  await expect(consent.getByTestId('consent-tab-site')).toContainText('e2e.test');
  await expect(consent.getByTestId('consent-how')).toContainText('click and type in this tab');
  await expect(consent.getByTestId('consent-allow')).toBeDisabled();            // armed after a moment
  expect((await debugState(ui, tabId)).task).toMatchObject({ status: 'consent', goal: 'add the blue mug to my cart and order it' });
  await expect(consent.getByTestId('consent-allow')).toBeEnabled();
  await consent.getByTestId('consent-allow').click();

  // The agent types and clicks in the page itself, then asks before the irreversible step.
  await expect.poll(async () => (await debugState(ui, tabId)).task?.status, { timeout: 30_000 }).toBe('confirm');
  const running = (await debugState(ui, tabId)).task!;
  expect(running.steps.map((s) => s.text)).toEqual(['Searching the shop for the blue mug',
    'Adding the Blue Mug to the cart']);
  expect(running.confirm?.question).toBe('Place the order for the Blue Mug, $12.00?');
  expect(await page.inputValue('#q')).toBe('blue mug');
  await expect(page.locator('#cart')).toHaveText('1');
  expect(await page.textContent('#status')).toBe('');                           // nothing ordered before the answer
  // The tab joined the ClickyTabs group.
  const group = await sw.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    return tab.groupId >= 0 ? (await chrome.tabGroups.get(tab.groupId)).title : null;
  }, tabId);
  expect(group).toBe('ClickyTabs');

  await answer(ui, tabId, true);
  await expect.poll(async () => (await debugState(ui, tabId)).task?.status, { timeout: 30_000 }).toBe('done');
  expect((await debugState(ui, tabId)).task?.summary)
    .toBe('I added the Blue Mug to your cart and placed the order for $12.00.');
  await expect(page.locator('#status')).toHaveText('Order placed');
  expect(await page.evaluate(() => (window as unknown as { trusted: boolean[] }).trusted)).toEqual([true, true]);
  // The extension lets go of the tab when the task ends: its own debugger session refuses commands. (getTargets()
  // can't tell: Playwright's own CDP connection keeps every page "attached".)
  await expect.poll(() => sw.evaluate(async (id) => {
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Page.getLayoutMetrics', {});
      return 'attached';
    } catch {
      return 'detached';
    }
  }, tabId), { timeout: 10_000 }).toBe('detached');
});

test('declining, "Always allow" for the next task, and forgetting the grant', async ({ context, sw }) => {
  await pair(context, sw);
  const { page, tabId } = await openFixture(context, { path: 'shop', html: SHOP });
  const ui = await popup(context);
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');

  const first = consentWindow(context);
  await ask(page, ui, tabId, '[task] buy ten more');
  await (await first).getByTestId('consent-deny').click();
  await expect.poll(async () => (await debugState(ui, tabId)).task?.summary, { timeout: 15_000 })
    .toBe('You declined the task, so nothing was done.');

  const second = consentWindow(context);
  await ask(page, ui, tabId, '[task] buy a blue mug');
  const always = await second;
  await expect(always.getByTestId('consent-always')).toBeEnabled();
  await always.getByTestId('consent-always').click();
  await expect.poll(async () => (await debugState(ui, tabId)).task?.status, { timeout: 30_000 }).toBe('confirm');
  await answer(ui, tabId, false);
  await expect.poll(async () => (await debugState(ui, tabId)).task?.summary, { timeout: 15_000 })
    .toBe("I added the Blue Mug to your cart and didn't order it, as you asked.");
  await expect(page.locator('#status')).toHaveText('');

  let windows = 0;
  context.on('page', (p) => { if (p.url().includes('/consent.html')) windows += 1; });
  await ask(page, ui, tabId, '[task] buy another blue mug');
  await expect.poll(async () => (await debugState(ui, tabId)).task?.status, { timeout: 30_000 }).toBe('confirm');
  expect((await debugState(ui, tabId)).task?.auto).toBe(true);
  expect(windows).toBe(0);
  await answer(ui, tabId, false);
  await expect.poll(async () => (await debugState(ui, tabId)).task?.status, { timeout: 15_000 }).toBe('done');

  const options = await context.newPage();
  await options.goto(`chrome-extension://${DEV_ID}/options.html`);
  await expect(options.getByTestId('grants')).toContainText('e2e.test');
  await options.getByRole('button', { name: 'Forget', exact: true }).click();
  await expect(options.getByTestId('grants-empty')).toBeVisible();
});

test('a task from a page that is not a website is refused without asking', async ({ context, sw }) => {
  await pair(context, sw);
  const ui = await popup(context);
  // The popup's debug box has no tab: the backend never even proposes it there.
  await ui.getByTestId('turn-input').fill('[task] add the blue mug');
  await ui.getByTestId('turn-input').press('Enter');
  await expect(ui.getByTestId('turn-done')).toHaveAttribute('data-reason', 'end');
  expect(context.pages().some((p) => p.url().includes('/consent.html'))).toBe(false);
});
