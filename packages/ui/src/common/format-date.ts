const STYLE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };

/**
 * A date as "Dec 15, 2026". A YYYY-MM-DD calendar date is shown as written; a timestamp as its
 * date in the viewer's time zone. Text that is not a date comes back unchanged, and no date as "".
 */
export function formatDate(value: string | null | undefined): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T12:00:00Z`).toLocaleDateString("en-US", { ...STYLE, timeZone: "UTC" });
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", STYLE);
}
