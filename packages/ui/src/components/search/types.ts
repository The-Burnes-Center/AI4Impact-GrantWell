export interface IntegratedSearchBarProps {
  /** The search was cleared: drop the search and any grant it selected. */
  onClear: () => void;
  isLoading: boolean;
  searchTerm?: string;
  onSearchTermChange?: (term: string) => void;
  // `committed` marks a deliberate search (Enter / result selection) vs a debounced
  // as-you-type call; drives whether the search is logged for analytics.
  onSearch?: (query: string, committed?: boolean) => void;
  isSearching?: boolean;
  onSearchPendingChange?: (isPending: boolean) => void;
  searchPlaceholder?: string;
}
