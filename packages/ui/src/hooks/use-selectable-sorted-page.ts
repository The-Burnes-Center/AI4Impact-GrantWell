import { useCallback, useMemo, useState } from "react";

export type SortDirection = "asc" | "desc";

interface Options<T, F extends string> {
  initialSort: { field: NoInfer<F>; direction: SortDirection };
  /** Ascending order for each sortable field. */
  compare: Record<F, (a: T, b: T) => number>;
  initialPageSize?: number;
}

/** Sort, paginate and select rows of a list page. Select all picks the rows on the current page. */
export function useSelectableSortedPage<T, F extends string>(
  items: T[],
  key: (item: T) => string,
  { initialSort, compare, initialPageSize = 20 }: Options<T, F>
) {
  const [sortField, setSortField] = useState<F>(initialSort.field);
  const [sortDirection, setSortDirection] = useState<SortDirection>(initialSort.direction);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(initialPageSize);
  const [selected, setSelected] = useState<T[]>([]);

  const sorted = useMemo(() => {
    const sign = sortDirection === "asc" ? 1 : -1;
    return [...items].sort((a, b) => sign * compare[sortField](a, b));
  }, [items, sortField, sortDirection, compare]);

  const pageItems = useMemo(() => sorted.slice((page - 1) * pageSize, page * pageSize), [sorted, page, pageSize]);

  const isSelected = useCallback((item: T) => selected.some((s) => key(s) === key(item)), [selected, key]);

  const setItemSelected = (item: T, checked: boolean) =>
    setSelected((prev) => (checked ? [...prev.filter((s) => key(s) !== key(item)), item] : prev.filter((s) => key(s) !== key(item))));

  const toggleSort = (field: F) => {
    setSortDirection((prev) => (sortField === field ? (prev === "asc" ? "desc" : "asc") : "asc"));
    setSortField(field);
  };

  return {
    sorted,
    pageItems,
    page,
    setPage,
    pageSize,
    setPageSize: (size: number) => {
      setPageSizeState(size);
      setPage(1);
    },
    totalPages: Math.ceil(sorted.length / pageSize),
    toggleSort,
    sortDirectionFor: (field: F) =>
      sortField !== field ? null : sortDirection === "asc" ? ("ascending" as const) : ("descending" as const),
    sortValue: `${sortField}:${sortDirection}`,
    setSortValue: (value: string) => {
      const [field, direction] = value.split(":") as [F, SortDirection];
      setSortField(field);
      setSortDirection(direction);
    },
    selected,
    isSelected,
    setItemSelected,
    pageAllSelected: pageItems.length > 0 && pageItems.every(isSelected),
    selectPage: (checked: boolean) => setSelected(checked ? pageItems : []),
    clearSelection: () => setSelected([]),
  };
}
