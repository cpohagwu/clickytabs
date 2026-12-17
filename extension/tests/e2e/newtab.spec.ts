/**
 * E2E: ClickyTabs' new tab page. Content scripts can't run there, so the page mounts the companion itself and gets the
 * worker's messages over the `companion-page` port; debug.state reaches it the same way, which is what these tests use.
 */
import type { BrowserContext, Page } from '@playwright/test';

import { DEV_ID } from '../../playwright.config';
import { debugState, expect, pair, popup, test, voiceTurns } from './fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const chrome: any;

async function openNewTab(context: BrowserContext): Promise<{ page: Page; tabId: number }> {
  const page = await context.newPage();
  await page.goto('chrome://newtab/');
  await expect(page.getByTestId('newtab-search')).toBeVisible();
  const tabId = await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id as number | undefined);
  expect(tabId).toBeDefined();
  return { page, tabId: tabId! };
}

async function clickBubble(page: Page, ui: Page, tabId: number): Promise<void> {
  const { orb } = (await debugState(ui, tabId)).layout!;
  await page.mouse.click(orb.x + orb.width / 2, orb.y + orb.height / 2);
}

test('a new tab shows the bubble and answers a typed question about the page', async ({ context, sw }, testInfo) => {
  await pair(context, sw);
  const { page, tabId } = await openNewTab(context);
  const ui = await popup(context);
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');
  await expect(page.getByTestId('newtab-help')).toContainText(/bubble\. \S/);   // the shortcut sentence keeps its space
  await page.screenshot({ path: testInfo.outputPath('newtab.png') });

  await clickBubble(page, ui, tabId);
  await expect.poll(async () => (await debugState(ui, tabId)).hudOpen).toBe(true);
  await page.keyboard.type('[page] what is here?');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await debugState(ui, tabId)).caption, { timeout: 20_000 })
    .toMatch(/^Page 'New tab' with [1-9]\d* elements and 0 screenshot\(s\)/);  // chrome://newtab can't be captured
  await expect(page.getByTestId('newtab-search')).toHaveValue('');           // the HUD's keystrokes stayed in the HUD
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await debugState(ui, tabId)).hudOpen).toBe(false);
});

test('pressing and holding the bubble talks', async ({ context, sw }) => {
  await pair(context, sw);
  const { page, tabId } = await openNewTab(context);
  const ui = await popup(context);
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');

  const { orb } = (await debugState(ui, tabId)).layout!;
  await page.mouse.move(orb.x + orb.width / 2, orb.y + orb.height / 2);
  await page.mouse.down();
  await expect.poll(async () => (await debugState(ui, tabId)).orbState).toBe('listening');
  await page.waitForTimeout(1200);
  await page.mouse.up();

  await expect.poll(async () => (await voiceTurns(ui)).at(-1)?.outcome, { timeout: 20_000 }).toBe('end');
  expect((await voiceTurns(ui)).at(-1)!.transcript).toBe('hello from the fake microphone');
  await expect.poll(async () => (await debugState(ui, tabId)).caption, { timeout: 15_000 })
    .toBe('You said: hello from the fake microphone. This is the fake brain streaming a scripted reply.');
  expect((await debugState(ui, tabId)).hudOpen).toBe(false);                  // a hold is not a click
});

test('two new tabs: each answers for itself, and nothing answers for the worker', async ({ context, sw }) => {
  await pair(context, sw);
  const first = await openNewTab(context);
  const second = await openNewTab(context);
  const ui = await popup(context);
  await first.page.bringToFront();
  await expect.poll(async () => (await debugState(ui, first.tabId)).conn).toBe('connected');
  await clickBubble(first.page, ui, first.tabId);
  await expect.poll(async () => (await debugState(ui, first.tabId)).hudOpen).toBe(true);
  expect((await debugState(ui, second.tabId)).hudOpen).toBe(false);
  // A request only the worker can answer (a new tab page answering would reply with something else, or nothing).
  const settings = await ui.evaluate(() => chrome.runtime.sendMessage({ type: 'settings.read' }));
  expect(settings).toMatchObject({ newTabPage: true });
});

test('the search box searches with the default search engine', async ({ context }) => {
  await context.route((url) => url.searchParams.get('q') === 'clickytabs e2e',
    (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Results</title>results' }));
  const { page } = await openNewTab(context);
  await page.getByTestId('newtab-search').fill('clickytabs e2e');
  await page.getByTestId('newtab-search').press('Enter');
  await expect(page).toHaveTitle('Results');
  expect(new URL(page.url()).searchParams.get('q')).toBe('clickytabs e2e');
});

test('with the setting off, new tabs open Chrome\'s own page, once', async ({ context }) => {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${DEV_ID}/options.html`);
  await options.getByTestId('new-tab-page').uncheck();
  await options.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => options.evaluate(async () =>
    (await chrome.runtime.sendMessage({ type: 'settings.read' })).newTabPage)).toBe(false);

  const page = await context.newPage();
  const urls: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) urls.push(frame.url());
  });
  await page.goto('chrome://newtab/');
  await expect.poll(() => page.url()).toBe('chrome://new-tab-page/');
  await page.waitForTimeout(1500);
  expect(page.url()).toBe('chrome://new-tab-page/');                          // no loop back to ours
  expect(urls.filter((url) => url === 'chrome://new-tab-page/').length).toBe(1);
});
