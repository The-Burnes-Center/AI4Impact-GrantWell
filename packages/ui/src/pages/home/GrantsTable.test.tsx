import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { NOFO } from "../../common/types/nofo";
import type { AISearchResult } from "../../hooks/use-ai-grant-search";
import { GrantsTable } from "./GrantsTable";

const NOFOS: NOFO[] = [
  { id: 1, name: "Bridge Repair", status: "active", grantType: "state", category: "Transportation" },
  { id: 2, name: "Old Bridge Fund", status: "archived", grantType: "state", category: "Transportation" },
  { id: 3, name: "Bridge Arts", status: "active", grantType: "philanthropic", category: "Arts" },
  { id: 4, name: "Federal Bridges", status: "active", grantType: "federal", category: "Transportation" },
];

const RESULTS: AISearchResult[] = [
  { name: "Old Bridge Fund", score: 0.95, source: "hybrid", reason: "" },
  { name: "Bridge Arts", score: 0.9, source: "hybrid", reason: "" },
  { name: "Federal Bridges", score: 0.5, source: "hybrid", reason: "" },
  { name: "Bridge Repair", score: 0.7, source: "hybrid", reason: "" },
];

const table = (searchResults: AISearchResult[] | null) => (
  <GrantsTable nofos={NOFOS} loading={false} onSelectDocument={() => {}} searchTerm="bridge" searchResults={searchResults} />
);

const rowNames = () =>
  within(screen.getByRole("table", { name: "Grants" }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0].textContent?.trim());

describe("GrantsTable with AI search results", () => {
  it("keeps the user's filters, leaves out expired grants, and ranks the rest by score", async () => {
    const user = userEvent.setup();
    const { rerender } = render(table(null));
    await user.selectOptions(screen.getByLabelText("Category"), "Transportation");

    rerender(table(RESULTS));

    expect(screen.getByLabelText("Status")).toHaveValue("active");
    expect(screen.getByLabelText("Category")).toHaveValue("Transportation");
    const names = rowNames();
    expect(names).toHaveLength(2);
    expect(names[0]).toContain("Bridge Repair");
    expect(names[1]).toContain("Federal Bridges");
    expect(screen.getByText(/grants? matching/).textContent).toMatch(/^Found 2 grants matching/);

    await user.selectOptions(screen.getByLabelText("Grant type"), "federal");
    expect(rowNames()).toEqual([expect.stringContaining("Federal Bridges")]);
    expect(screen.getByText(/grants? matching/).textContent).toMatch(/^Found 1 grant matching/);
  });

  it("shows expired matches once the user picks All, still in score order", async () => {
    const user = userEvent.setup();
    const { rerender } = render(table(null));
    rerender(table(RESULTS));
    expect(screen.getByText(/grants? matching/).textContent).toMatch(/^Found 3 grants matching/);

    await user.selectOptions(screen.getByLabelText("Status"), "all");
    const names = rowNames();
    expect(names).toHaveLength(4);
    expect(names[0]).toContain("Old Bridge Fund");
    expect(names[1]).toContain("Bridge Arts");
    expect(names[2]).toContain("Bridge Repair");
    expect(names[3]).toContain("Federal Bridges");
    expect(screen.getByText(/grants? matching/).textContent).toMatch(/^Found 4 grants matching/);
  });
});

describe("GrantsTable closed-grant hint", () => {
  const announcement = () =>
    screen.getAllByRole("status").map((el) => el.textContent).find((t) => t?.startsWith("Showing") || t?.startsWith("No grants"));

  it("says one closed grant also matches and shows it on request, keeping focus in the banner", async () => {
    const user = userEvent.setup();
    const { rerender } = render(table(null));
    rerender(table(RESULTS));

    const banner = screen.getByText(/grants? matching/);
    expect(banner.textContent).toBe("Found 3 grants matching your search · 1 closed grant also matches. Show closed grants");
    await waitFor(() => expect(announcement()).toBe("Showing 3 of 3 grants. 1 closed grant also matches."));

    await user.click(screen.getByRole("button", { name: "Show closed grants" }));
    expect(screen.getByLabelText("Status")).toHaveValue("all");
    expect(rowNames()).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Show closed grants" })).toBeNull();
    expect(screen.getByText(/grants? matching/).textContent).toBe("Found 4 grants matching your search");
    expect(screen.getByText(/grants? matching/)).toHaveFocus();
    await waitFor(() => expect(announcement()).toBe("Showing 4 of 4 grants"));
  });

  it("uses the plural for several closed matches, counting only those the other filters keep", async () => {
    const user = userEvent.setup();
    const nofos: NOFO[] = [
      ...NOFOS,
      { id: 5, name: "Bridge Archive", status: "archived", grantType: "federal", category: "Transportation" },
      { id: 6, name: "Arts Archive", status: "archived", grantType: "federal", category: "Arts" },
    ];
    const results = [...RESULTS, { name: "Bridge Archive", score: 0.4, source: "hybrid" as const, reason: "" }, { name: "Arts Archive", score: 0.3, source: "hybrid" as const, reason: "" }];
    const view = (r: AISearchResult[] | null) => <GrantsTable nofos={nofos} loading={false} onSelectDocument={() => {}} searchTerm="bridge" searchResults={r} />;
    const { rerender } = render(view(null));
    rerender(view(results));
    expect(screen.getByText(/grants? matching/).textContent).toContain(" · 3 closed grants also match. Show closed grants");

    await user.selectOptions(screen.getByLabelText("Category"), "Transportation");
    expect(screen.getByText(/grants? matching/).textContent).toContain(" · 2 closed grants also match. ");
  });

  it("is hidden under All or Archived, and when no closed grant matches", async () => {
    const user = userEvent.setup();
    const { rerender } = render(table(null));
    rerender(table(RESULTS));
    await user.selectOptions(screen.getByLabelText("Status"), "all");
    expect(screen.queryByRole("button", { name: "Show closed grants" })).toBeNull();
    await user.selectOptions(screen.getByLabelText("Status"), "archived");
    expect(screen.queryByRole("button", { name: "Show closed grants" })).toBeNull();
    expect(screen.getByText(/grants? matching/).textContent).toBe("Found 1 grant matching your search");

    await user.selectOptions(screen.getByLabelText("Status"), "active");
    rerender(table(RESULTS.filter((r) => r.name !== "Old Bridge Fund")));
    expect(screen.queryByRole("button", { name: "Show closed grants" })).toBeNull();
    expect(screen.getByText(/grants? matching/).textContent).toBe("Found 3 grants matching your search");
    await waitFor(() => expect(announcement()).toBe("Showing 3 of 3 grants"));
  });
});
