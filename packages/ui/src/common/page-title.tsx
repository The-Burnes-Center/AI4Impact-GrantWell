import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

interface PageTitleState {
  label: string | null;
  setLabel: (label: string | null) => void;
  detail: string | null;
  setDetail: (detail: string | null) => void;
}

const PageTitleContext = createContext<PageTitleState>({
  label: null,
  setLabel: () => {},
  detail: null,
  setDetail: () => {},
});

export function PageTitleProvider({ children }: { children: ReactNode }) {
  const [label, setLabel] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  return (
    <PageTitleContext.Provider value={{ label, setLabel, detail, setDetail }}>{children}</PageTitleContext.Provider>
  );
}

export function usePageTitleOverride(): string | null {
  return useContext(PageTitleContext).label;
}

export function usePageTitleDetail(): string | null {
  return useContext(PageTitleContext).detail;
}

/**
 * Replaces the route's page label in document.title while the caller is mounted, for pages the
 * route alone can't name (not found). App's RouteChangeEffects still builds the title, so it survives
 * search and hash changes.
 */
export function usePageTitle(label: string | null) {
  const { setLabel } = useContext(PageTitleContext);
  useEffect(() => {
    if (!label) return;
    setLabel(label);
    return () => setLabel(null);
  }, [label, setLabel]);
}

/** Adds what the page is about (a grant's name) before the route's page label in document.title. */
export function useTitleDetail(detail: string | null) {
  const { setDetail } = useContext(PageTitleContext);
  useEffect(() => {
    if (!detail) return;
    setDetail(detail);
    return () => setDetail(null);
  }, [detail, setDetail]);
}
