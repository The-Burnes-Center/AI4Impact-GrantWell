import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AppContext } from "../common/app-context";
import { setSignedIn } from "../common/session-ended";
import { auth } from "../test/amplify";
import { json, stubFetch } from "../test/fetch-routes";
import { testConfig } from "../test/render";
import { useAIGrantSearch } from "./use-ai-grant-search";

const wrapper = ({ children }: { children: ReactNode }) => <AppContext.Provider value={testConfig}>{children}</AppContext.Provider>;
const RESULT = { name: "Road Fund", score: 0.9, source: "hybrid" as const, reason: "Roads" };

describe("useAIGrantSearch", () => {
  it("searches through the API client and keeps the results", async () => {
    const net = stubFetch({ "POST /ai-grant-search": json({ results: [RESULT], query: "rural roads", searchTimeMs: 40 }) });
    const { result } = renderHook(() => useAIGrantSearch(), { wrapper });

    await act(() => result.current.search("rural roads", true));

    expect(result.current.results).toEqual([RESULT]);
    expect(result.current.searchTimeMs).toBe(40);
    expect(net.last("POST /ai-grant-search").body).toEqual({ query: "rural roads", committed: true });
    expect(net.last("POST /ai-grant-search").headers.get("Authorization")).toBe("Bearer test-id-token");
  });

  it("ends the session, like every other call, when there is no sign-in token", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    auth.fetchAuthSession.mockResolvedValue({ tokens: undefined });
    const net = stubFetch({});
    setSignedIn(true);
    try {
      const { result } = renderHook(() => useAIGrantSearch(), { wrapper });
      await act(() => result.current.search("rural roads"));

      expect(result.current.error).toBe("Authentication failed");
      expect(net.calls).toHaveLength(0);
      await waitFor(() => expect(auth.signOut).toHaveBeenCalled());
      expect(assign).toHaveBeenCalledWith("/login");
    } finally {
      setSignedIn(false);
      vi.unstubAllGlobals();
    }
  });
});
