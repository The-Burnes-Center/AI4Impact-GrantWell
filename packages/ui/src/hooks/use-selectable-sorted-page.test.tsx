import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useSelectableSortedPage } from "./use-selectable-sorted-page";

type Row = { id: string; n: number };
const rows: Row[] = Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, n: i }));
const key = (r: Row) => r.id;
const compare = { n: (a: Row, b: Row) => a.n - b.n, id: (a: Row, b: Row) => a.id.localeCompare(b.id) };

const setup = () =>
  renderHook(() => useSelectableSortedPage(rows, key, { initialSort: { field: "n", direction: "desc" }, compare, initialPageSize: 2 }));

describe("useSelectableSortedPage", () => {
  it("sorts, pages, and flips the direction when the same field is sorted again", () => {
    const { result } = setup();
    expect(result.current.pageItems.map(key)).toEqual(["r4", "r3"]);
    expect(result.current.totalPages).toBe(3);
    expect(result.current.sortDirectionFor("n")).toBe("descending");
    expect(result.current.sortDirectionFor("id")).toBeNull();

    act(() => result.current.toggleSort("n"));
    expect(result.current.pageItems.map(key)).toEqual(["r0", "r1"]);
    act(() => result.current.setPage(3));
    expect(result.current.pageItems.map(key)).toEqual(["r4"]);
    act(() => result.current.setPageSize(10));
    expect(result.current.page).toBe(1);

    act(() => result.current.setSortValue("n:desc"));
    expect(result.current.sortValue).toBe("n:desc");
    expect(result.current.pageItems[0].id).toBe("r4");
  });

  it("selects all on the current page only", () => {
    const { result } = setup();
    act(() => result.current.selectPage(true));
    expect(result.current.selected.map(key)).toEqual(["r4", "r3"]);
    expect(result.current.pageAllSelected).toBe(true);

    act(() => result.current.setPage(2));
    expect(result.current.pageAllSelected).toBe(false);
    act(() => result.current.selectPage(false));
    expect(result.current.selected).toEqual([]);
  });

  it("toggles single rows without duplicates", () => {
    const { result } = setup();
    act(() => result.current.setItemSelected(rows[4], true));
    act(() => result.current.setItemSelected(rows[4], true));
    expect(result.current.selected.map(key)).toEqual(["r4"]);
    expect(result.current.isSelected(rows[4])).toBe(true);
    act(() => result.current.setItemSelected(rows[4], false));
    expect(result.current.selected).toEqual([]);
    act(() => result.current.setItemSelected(rows[1], true));
    act(() => result.current.clearSelection());
    expect(result.current.selected).toEqual([]);
  });
});
