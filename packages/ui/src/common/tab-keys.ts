/** The tab a tablist key moves to: arrows wrap, Home and End jump to the ends; null for any other key. */
export function nextTabKey<K>(key: string, tabs: readonly K[], current: K): K | null {
  const index = tabs.indexOf(current);
  if (index === -1 || tabs.length === 0) return null;
  switch (key) {
    case "ArrowRight":
      return tabs[(index + 1) % tabs.length];
    case "ArrowLeft":
      return tabs[(index - 1 + tabs.length) % tabs.length];
    case "Home":
      return tabs[0];
    case "End":
      return tabs[tabs.length - 1];
    default:
      return null;
  }
}
