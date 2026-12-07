import type { DraftVersionMeta } from "../api-client/drafts-client";

export const UNSAVED_BEFORE_RESTORE =
  "Your latest changes could not be saved, so nothing was restored. Check your connection and try again.";
export const CONFLICT_ON_SWAP =
  "This application was changed in another tab or window, so the text wasn't switched. The latest text is now shown.";
export const CONFLICT_ON_RESTORE =
  "This application was changed in another tab or window, so nothing was restored. The latest text is now shown.";

/** Whether two section maps hold the same text, a missing section counting as empty. */
export function sameSections(a: Record<string, string> | null | undefined, b: Record<string, string> | null | undefined) {
  if (!a || !b) return false;
  return [...Object.keys(a), ...Object.keys(b)].every((id) => (a[id] ?? "") === (b[id] ?? ""));
}

const SETTLE_DELAYS_MS = [250, 500, 1000, 1500, 1750];

/**
 * Version rows are written by a stream consumer after the draft changes, so a
 * list read straight after a write can miss the newest one. Re-reads with
 * backoff, for about 5 s at most, until `settled` holds or `live` turns false.
 */
export async function listVersionsSettled(
  list: () => Promise<DraftVersionMeta[]>,
  settled: (versions: DraftVersionMeta[]) => boolean | Promise<boolean>,
  live: () => boolean,
  onUpdate?: (versions: DraftVersionMeta[]) => void
): Promise<DraftVersionMeta[]> {
  let versions = await list();
  for (const delay of SETTLE_DELAYS_MS) {
    if (!live() || (await settled(versions))) break;
    onUpdate?.(versions);
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!live()) break;
    versions = await list();
  }
  return versions;
}
