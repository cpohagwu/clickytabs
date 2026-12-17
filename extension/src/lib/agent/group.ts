/**
 * The "ClickyTabs" tab group (service worker): the tabs the companion was used in and the tabs a task works in, one
 * group per window. Presentation only, not a security boundary (the task's own tab list is, executor.ts).
 *
 * The group id per window is kept in chrome.storage.session and re-checked with chrome.tabGroups.get, because the
 * user can close or ungroup it at any time. A tab already in one of the user's own groups is left where it is.
 */
import type { TabRef } from '../protocol.gen';
import { sanitizeUrl } from '../page-context/snapshot';
import type { SessionStore } from './debugger';

export const GROUP_TITLE = 'ClickyTabs';
export const GROUP_COLOR = 'purple';
export const GROUPS_KEY = 'tabGroups';
/** chrome.tabGroups.TAB_GROUP_ID_NONE */
export const NO_GROUP = -1;
export const MAX_TAB_REFS = 20;

export interface GroupTab {
  id?: number;
  windowId: number;
  groupId?: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active: boolean;
}

/** The parts of chrome.tabs and chrome.tabGroups this module uses. */
export interface GroupDeps {
  tabs: {
    get(tabId: number): Promise<GroupTab>;
    group(options: { tabIds: number[]; groupId?: number; createProperties?: { windowId: number } }): Promise<number>;
    query(query: { groupId: number }): Promise<GroupTab[]>;
  };
  tabGroups: {
    get(groupId: number): Promise<{ id: number; windowId: number }>;
    update(groupId: number, props: { title?: string; color?: string }): Promise<unknown>;
  };
  store: SessionStore;
}

async function storedGroups(store: SessionStore): Promise<Record<string, number>> {
  const raw = (await store.get(GROUPS_KEY).catch(() => ({} as Record<string, unknown>)))[GROUPS_KEY];
  if (typeof raw !== 'object' || raw === null) return {};
  return Object.fromEntries(Object.entries(raw).filter(([, id]) => Number.isInteger(id) && (id as number) >= 0)) as
    Record<string, number>;
}

/** The window's ClickyTabs group if it still exists there, else null. */
export async function groupOfWindow(deps: GroupDeps, windowId: number): Promise<number | null> {
  const groupId = (await storedGroups(deps.store))[String(windowId)];
  if (groupId === undefined) return null;
  const group = await deps.tabGroups.get(groupId).catch(() => null);
  return group && group.windowId === windowId ? groupId : null;
}

/**
 * Puts the tab in its window's ClickyTabs group, creating the group the first time. Returns the group id, or null
 * when the tab stays out (it is in one of the user's groups, or its window can't have groups, like a popup).
 */
export async function ensureGroup(deps: GroupDeps, tabId: number): Promise<number | null> {
  const tab = await deps.tabs.get(tabId).catch(() => null);
  if (!tab) return null;
  const existing = await groupOfWindow(deps, tab.windowId);
  const current = tab.groupId ?? NO_GROUP;
  if (existing !== null && current === existing) return existing;
  if (current !== NO_GROUP) return null;                         // the user's own group: leave it there
  try {
    if (existing !== null) return await deps.tabs.group({ tabIds: [tabId], groupId: existing });
    const groupId = await deps.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    await deps.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
    const groups = await storedGroups(deps.store);
    await deps.store.set({ [GROUPS_KEY]: { ...groups, [String(tab.windowId)]: groupId } });
    return groupId;
  } catch {
    return null;
  }
}

/** One tab for the brain or the agent, its URL redacted like the page URL. */
export function toTabRef(tab: GroupTab): TabRef | null {
  if (tab.id === undefined) return null;
  return {
    tab_id: tab.id,
    url: sanitizeUrl(tab.url || tab.pendingUrl || '') || 'about:blank',
    title: (tab.title ?? '').slice(0, 200),
    active: tab.active,
  };
}

/** The tabs of the group in this tab's window (at most 20), so the brain can talk about them. */
export async function groupTabRefs(deps: GroupDeps, windowId: number): Promise<TabRef[]> {
  const groupId = await groupOfWindow(deps, windowId);
  if (groupId === null) return [];
  const tabs = await deps.tabs.query({ groupId }).catch(() => [] as GroupTab[]);
  return tabs.map(toTabRef).filter((ref): ref is TabRef => ref !== null).slice(0, MAX_TAB_REFS);
}
