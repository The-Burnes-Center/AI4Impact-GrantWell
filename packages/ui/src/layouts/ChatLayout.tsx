import React, { useState, useEffect, useLayoutEffect } from "react";
import UnifiedNavigation from "../components/navigation/UnifiedNavigation";
import { useInert } from "../hooks/use-inert";
import { useNavigationChrome } from "../components/navigation/navigation-context";

const DRAWER_NAVBAR_HEIGHT = 60;

/** How far below the page top the app body starts: whatever banner, header or tabs the deployment shows. */
const useTopChromeHeight = (fallback: number) => {
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const body = document.querySelector(".marketing__app-body");
    if (!body) return;
    const measure = () => setTop(Math.max(0, Math.round(body.getBoundingClientRect().top + window.scrollY)));
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(document.body);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return top ?? fallback;
};
const MIN_CONTENT_HEIGHT = 360;

const useViewportSize = () => {
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });

  useEffect(() => {
    const handleResize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  return size;
};

interface ChatLayoutProps {
  content: React.ReactNode;
  documentIdentifier?: string;
  modalOpen?: boolean;
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    display: "flex",
    flexDirection: "column",
    height: "100vh",
    width: "100%",
    overflow: "hidden",
    position: "relative",
  },
  mainContainer: {
    display: "flex",
    flex: 1,
    overflow: "hidden",
    minWidth: 0,
    minHeight: 0,
  },
  contentArea: {
    flex: 1,
    overflow: "hidden",
    minHeight: 0,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
  },
};

export default function ChatLayout({
  content,
  documentIdentifier,
  modalOpen = false,
}: ChatLayoutProps) {
  const { width: viewportWidth, height: viewportHeight } = useViewportSize();
  const isNarrowViewport = viewportWidth <= 320;
  // Callers render their modals as siblings of this layout, so everything the
  // layout owns is background while one is open.
  const inertRootRef = useInert<HTMLDivElement>(modalOpen);
  const topChromeHeight = useTopChromeHeight(useNavigationChrome()?.isDocked === false ? DRAWER_NAVBAR_HEIGHT : 0);
  const availableHeight = `calc(100vh - ${topChromeHeight}px)`;
  // Zoomed or short windows: the page scrolls and the chat gets a viewport of its own.
  const scrollPage = viewportHeight - topChromeHeight < MIN_CONTENT_HEIGHT;

  return (
    <div
      ref={inertRootRef}
      aria-hidden={modalOpen || undefined}
      style={{
        ...styles.container,
        ...(scrollPage
          ? { height: "auto", minHeight: availableHeight, overflow: "visible" }
          : { height: availableHeight, maxHeight: availableHeight }),
        width: "100%",
        margin: 0,
        padding: 0,
      }}
    >
      <div
        style={{
          display: "flex",
          flex: 1,
          overflow: scrollPage ? "visible" : "hidden",
          alignItems: "stretch",
          flexDirection: isNarrowViewport ? "column" : "row",
          minHeight: 0,
        }}
      >
        <UnifiedNavigation documentIdentifier={documentIdentifier} />

        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            overflow: scrollPage ? "visible" : "hidden",
            margin: 0,
            padding: 0,
            minHeight: 0,
            minWidth: 0,
            width: isNarrowViewport ? '100%' : 'auto',
          }}
        >
          <div style={{
            ...styles.mainContainer,
            flexDirection: isNarrowViewport ? 'column' : 'row',
            ...(scrollPage && { flex: "none", height: availableHeight, minHeight: MIN_CONTENT_HEIGHT }),
          }}>
            <div style={{
              ...styles.contentArea,
              width: isNarrowViewport ? '100%' : 'auto',
            }}>
              {content}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
