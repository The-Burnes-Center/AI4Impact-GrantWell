import { beforeEach, describe, expect, it, vi } from "vitest";
import { addToRecentlyViewed, cleanupRecentlyViewed, fetchRecentlyViewed, getRecentlyViewed, type RecentlyViewedStore } from "./recently-viewed-nofos";
import { stubFetch } from "../../test/fetch-routes";

const store = (remote: { label: string; value: string; lastViewed: string }[] = []) => ({
  getRecentlyViewed: vi.fn(async () => remote),
  putRecentlyViewed: vi.fn(async (items: { label: string; value: string; lastViewed: string }[]) => items),
}) satisfies RecentlyViewedStore;

beforeEach(() => {
  localStorage.clear();
  stubFetch({});
});

describe("recently viewed grants", () => {
  it("saves a viewed grant through the store it is given, keeping only its name and identifier", async () => {
    const profile = store();
    const list = addToRecentlyViewed(profile, { label: "Bridge Grant", value: "Bridge Grant/", status: "active" } as never);
    expect(list.map(({ label, value }) => ({ label, value }))).toEqual([{ label: "Bridge Grant", value: "Bridge Grant/" }]);
    expect(Object.keys(list[0]).sort()).toEqual(["label", "lastViewed", "value"]);
    await vi.waitFor(() => expect(profile.putRecentlyViewed).toHaveBeenCalledWith([list[0]], "merge"));
  });

  it("merges the store's list with this browser's, newest first", async () => {
    localStorage.setItem("recentlyViewedNOFOs", JSON.stringify([{ label: "A", value: "A/", lastViewed: "2026-12-01T00:00:00Z" }]));
    const profile = store([{ label: "B", value: "B/", lastViewed: "2026-12-10T00:00:00Z" }]);
    const merged = await fetchRecentlyViewed(profile);
    expect(merged.map((g) => g.label)).toEqual(["B", "A"]);
    expect(getRecentlyViewed().map((g) => g.label)).toEqual(["B", "A"]);
  });

  it("keeps this browser's list when the store cannot be reached", async () => {
    localStorage.setItem("recentlyViewedNOFOs", JSON.stringify([{ label: "A", value: "A/", lastViewed: "2026-12-01T00:00:00Z" }]));
    const profile = store();
    profile.getRecentlyViewed.mockRejectedValue(new Error("offline"));
    await expect(fetchRecentlyViewed(profile)).resolves.toEqual([{ label: "A", value: "A/", lastViewed: "2026-12-01T00:00:00Z" }]);
  });

  it("drops grants that are no longer listed and replaces the stored list", async () => {
    localStorage.setItem(
      "recentlyViewedNOFOs",
      JSON.stringify([
        { label: "A", value: "A/", lastViewed: "2026-12-01T00:00:00Z" },
        { label: "Gone", value: "Gone/", lastViewed: "2026-12-02T00:00:00Z" },
      ])
    );
    const profile = store();
    expect(cleanupRecentlyViewed(profile, ["A"]).map((g) => g.label)).toEqual(["A"]);
    await vi.waitFor(() => expect(profile.putRecentlyViewed).toHaveBeenCalledWith([expect.objectContaining({ label: "A" })], "replace"));
  });
});
