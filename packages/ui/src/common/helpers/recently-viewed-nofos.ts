import type { RecentlyViewedItem, UserProfileClient } from "../api-client/user-profile-client";
import type { GrantOption } from "../types/nofo";
import { STORAGE_KEYS } from "../storage-keys";

/** Where the list is kept for the user across devices: `apiClient.userProfile`. */
export type RecentlyViewedStore = Pick<UserProfileClient, "getRecentlyViewed" | "putRecentlyViewed">;

// Must match MAX_RECENTLY_VIEWED in the user-profile Lambda.
export const MAX_RECENTLY_VIEWED = 6;
const STORAGE_KEY = STORAGE_KEYS.recentlyViewed;

function readLocal(): RecentlyViewedItem[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocal(items: RecentlyViewedItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    /* storage unavailable */
  }
}

function timestamp(): string {
  return new Date().toISOString();
}

function sortKey(item: RecentlyViewedItem): number {
  const parsed = Date.parse(item.lastViewed);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function mergeLists(...lists: RecentlyViewedItem[][]): RecentlyViewedItem[] {
  const byValue = new Map<string, RecentlyViewedItem>();
  for (const item of lists.flat()) {
    if (!item?.label || !item?.value) continue;
    const existing = byValue.get(item.value);
    if (!existing || sortKey(item) > sortKey(existing)) {
      byValue.set(item.value, item);
    }
  }
  return [...byValue.values()]
    .sort((a, b) => sortKey(b) - sortKey(a))
    .slice(0, MAX_RECENTLY_VIEWED);
}

async function sync(
  store: RecentlyViewedStore,
  items: RecentlyViewedItem[],
  mode: "merge" | "replace"
): Promise<RecentlyViewedItem[] | null> {
  try {
    return await store.putRecentlyViewed(items, mode);
  } catch {
    return null;
  }
}

export const addToRecentlyViewed = (store: RecentlyViewedStore, grant: GrantOption): RecentlyViewedItem[] => {
  const entry: RecentlyViewedItem = { label: grant.label, value: grant.value, lastViewed: timestamp() };
  const updated = mergeLists([entry], readLocal());
  writeLocal(updated);
  void sync(store, [entry], "merge").then((serverItems) => {
    if (serverItems) writeLocal(serverItems);
  });
  return updated;
};

export const getRecentlyViewed = (): RecentlyViewedItem[] => readLocal();

export const fetchRecentlyViewed = async (store: RecentlyViewedStore): Promise<RecentlyViewedItem[]> => {
  const local = readLocal();
  try {
    const remote = await store.getRecentlyViewed();
    const merged = mergeLists(local, remote);
    writeLocal(merged);
    if (local.length > 0 && merged.some((item) => !remote.some((r) => r.value === item.value))) {
      void sync(store, merged, "merge");
    }
    return merged;
  } catch {
    return local;
  }
};

export const cleanupRecentlyViewed = (store: RecentlyViewedStore, activeNofoNames: string[]): RecentlyViewedItem[] => {
  const currentHistory = readLocal();

  const filteredHistory = currentHistory.filter((historyItem) =>
    activeNofoNames.includes(historyItem.label)
  );

  if (JSON.stringify(filteredHistory) !== JSON.stringify(currentHistory)) {
    writeLocal(filteredHistory);
    void sync(store, filteredHistory, "replace");
  }

  return filteredHistory;
};

export const formatLastViewed = (lastViewed: string): string => {
  const parsed = Date.parse(lastViewed);
  if (Number.isNaN(parsed) || !/^\d{4}-\d{2}-\d{2}T/.test(lastViewed)) {
    return lastViewed;
  }
  return new Date(parsed).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
};
