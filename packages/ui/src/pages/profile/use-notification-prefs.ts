import { useEffect, useMemo, useState } from "react";
import { useApiClient } from "../../hooks/use-api-client";
import { EMAIL_DIGEST } from "../../common/instance";
import { GRANT_CATEGORIES } from "../../common/types/nofo";
import type { DigestFrequency } from "../../common/api-client/notifications-client";

function toList(text: string): string[] {
  return text.split(",").map((s) => s.trim()).filter(Boolean);
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((v) => set.has(v));
}

/** The grant digest preferences: load, edit and save, and the categories to offer. */
export function useNotificationPrefs() {
  const apiClient = useApiClient();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Baseline = last persisted prefs, so we can detect unsaved changes.
  const [baseline, setBaseline] = useState({
    frequency: "off" as DigestFrequency,
    categories: [] as string[],
    keywords: "",
  });
  const [frequency, setFrequency] = useState<DigestFrequency>("off");
  const [categories, setCategories] = useState<string[]>([]);
  const [keywords, setKeywords] = useState("");
  const [categoryQuery, setCategoryQuery] = useState("");
  const [grantCategories, setGrantCategories] = useState<string[] | null>(null);

  useEffect(() => {
    if (!EMAIL_DIGEST) return;
    let active = true;
    apiClient.grants
      .getGrants()
      .then((grants) => {
        if (!active) return;
        setGrantCategories([...new Set(grants.map((n) => n.category).filter((c): c is string => !!c))]);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiClient]);

  // Categories that have grants, plus any already chosen so a saved choice never disappears.
  const offeredCategories = useMemo<string[]>(() => {
    if (!grantCategories) return [...GRANT_CATEGORIES];
    const used = new Set([...grantCategories, ...baseline.categories]);
    const known = GRANT_CATEGORIES.filter((c) => used.has(c));
    const extra = [...used].filter((c) => !(GRANT_CATEGORIES as readonly string[]).includes(c)).sort();
    return [...known, ...extra];
  }, [grantCategories, baseline.categories]);

  useEffect(() => {
    if (!EMAIL_DIGEST) return;
    let active = true;
    (async () => {
      try {
        const prefs = await apiClient.notifications.getPrefs();
        if (!active) return;
        const loaded = {
          frequency: prefs.frequency,
          categories: prefs.categories,
          keywords: prefs.keywords.join(", "),
        };
        setBaseline(loaded);
        setFrequency(loaded.frequency);
        setCategories(loaded.categories);
        setKeywords(loaded.keywords);
      } catch {
        if (active) setError("Could not load your notification preferences.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [apiClient]);

  const dirty = useMemo(
    () =>
      frequency !== baseline.frequency ||
      !sameSet(categories, baseline.categories) ||
      keywords.trim() !== baseline.keywords.trim(),
    [frequency, categories, keywords, baseline]
  );

  const toggle = (list: string[], set: (v: string[]) => void, code: string) => {
    set(list.includes(code) ? list.filter((c) => c !== code) : [...list, code]);
    setSaved(false);
  };

  const visibleCategories = useMemo<string[]>(() => {
    const q = categoryQuery.trim().toLowerCase();
    if (!q) return offeredCategories;
    return offeredCategories.filter((c) => c.toLowerCase().includes(q));
  }, [categoryQuery, offeredCategories]);

  const allVisibleSelected =
    visibleCategories.length > 0 &&
    visibleCategories.every((c) => categories.includes(c));
  const someVisibleSelected = visibleCategories.some((c) =>
    categories.includes(c)
  );

  // Bulk actions apply to the filtered set only, so they never silently touch
  // selections the user can't currently see.
  const setVisibleSelected = (selected: boolean) => {
    setCategories(
      selected
        ? Array.from(new Set([...categories, ...visibleCategories]))
        : categories.filter((c) => !visibleCategories.includes(c))
    );
    setSaved(false);
  };

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dirty) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const payload = {
        frequency,
        categories,
        keywords: toList(keywords),
      };
      await apiClient.notifications.updatePrefs(payload);
      setBaseline({ frequency, categories, keywords });
      setSaved(true);
    } catch {
      setError("Could not save your preferences. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return {
    loading, saving, error, saved, setSaved, frequency, setFrequency, categories, setCategories, keywords, setKeywords,
    categoryQuery, setCategoryQuery, offeredCategories, visibleCategories, allVisibleSelected, someVisibleSelected,
    setVisibleSelected, toggle, dirty, onSave,
  };
}
