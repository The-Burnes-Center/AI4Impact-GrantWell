import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { formatDate } from "./format-date";

describe("formatDate", () => {
  beforeAll(() => {
    vi.stubEnv("TZ", "America/Denver");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("shows a calendar date as written, with no zone shift", () => {
    expect(formatDate("2026-12-15")).toBe("Dec 15, 2026");
    expect(formatDate("2027-01-01")).toBe("Jan 1, 2027");
  });

  it("shows a timestamp as its date in the viewer's time zone", () => {
    expect(formatDate("2026-12-15T12:00:00Z")).toBe("Dec 15, 2026");
    expect(formatDate("2026-12-16T05:30:00Z")).toBe("Dec 15, 2026");
    expect(formatDate("2026-12-16T06:59:00.000Z")).toBe("Dec 15, 2026");
    expect(formatDate("2026-12-16T07:30:00Z")).toBe("Dec 16, 2026");
  });

  it("returns text that is not a date unchanged, and nothing as empty", () => {
    expect(formatDate("Rolling")).toBe("Rolling");
    expect(formatDate(null)).toBe("");
    expect(formatDate(undefined)).toBe("");
  });
});
