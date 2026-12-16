import { act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDraftSave } from "./use-draft-save";
import { auth } from "../test/amplify";
import { json, stubFetch } from "../test/fetch-routes";
import { renderApp } from "../test/render";

const jwt = (secondsLeft: number) =>
  [
    "e30",
    btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsLeft }))
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_"),
    "sig",
  ].join(".");

const withToken = (token: string) =>
  auth.fetchAuthSession.mockResolvedValue({ tokens: { idToken: { payload: { sub: "user-1" }, toString: () => token } } });

let hook: ReturnType<typeof useDraftSave> | null = null;
function Harness(): null {
  hook = useDraftSave({ sessionId: "s1", documentIdentifier: "Grant A/", fallbackTitle: "Grant A", delay: 60_000 });
  return null;
}

const leaveTab = () => {
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

afterEach(() => {
  delete (document as { visibilityState?: unknown }).visibilityState;
  vi.useRealTimers();
  hook = null;
});

const render = () => renderApp(<Harness />);

describe("useDraftSave exit save", () => {
  it("sends the pending edit with the kept token when the tab is hidden", async () => {
    const token = jwt(600);
    withToken(token);
    const net = stubFetch({ "POST /user-draft": json({}) });
    render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    act(() => {
      void hook!.saveFields({ title: "New title" });
    });
    act(() => leaveTab());

    expect(net.to("POST /user-draft")).toHaveLength(1);
    expect(net.last("POST /user-draft").headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(net.last("POST /user-draft").body).not.toHaveProperty("user_id");
  });

  it("makes the exit save conditional on the last known revision", async () => {
    withToken(jwt(600));
    const net = stubFetch({ "POST /user-draft": json({ rev: 8 }) });
    render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    act(() => hook!.setBaseline({ sessionId: "s1", title: "T", documentIdentifier: "Grant A/", sections: { a: "kept" }, rev: 7 }));
    act(() => {
      void hook!.saveFields({ sections: { a: "kept", b: "typed" } }, { changedSections: ["b"] });
    });
    act(() => leaveTab());

    expect(net.last("POST /user-draft").body).toMatchObject({ expected_rev: 7, sections: { a: "kept", b: "typed" } });
  });

  it("writes only the sections this tab changed over the server's copy", async () => {
    withToken(jwt(600));
    const net = stubFetch({ "POST /user-draft": json({ rev: 8 }) });
    render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    act(() =>
      hook!.setBaseline({ sessionId: "s1", title: "T", documentIdentifier: "Grant A/", sections: { a: "server a", b: "server b" }, rev: 7 })
    );
    await act(() => hook!.saveFields({ sections: { a: "stale a", b: "mine" } }, { changedSections: ["b"], immediate: true }));

    expect(net.last("POST /user-draft").body).toMatchObject({ expected_rev: 7, sections: { a: "server a", b: "mine" } });
  });

  it("waits for a save in flight before the exit save, so leaving the editor doesn't turn it into a conflict", async () => {
    withToken(jwt(600));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let posts = 0;
    const net = stubFetch({
      "POST /user-draft": async () => {
        posts += 1;
        if (posts === 1) {
          await held;
          return json({ rev: 8 });
        }
        return json({ rev: 9 });
      },
    });
    const { unmount } = render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    act(() => hook!.setBaseline({ sessionId: "s1", title: "T", documentIdentifier: "Grant A/", sections: { a: "kept" }, rev: 7 }));
    act(() => {
      void hook!.saveFields({ sections: { a: "first" } }, { changedSections: ["a"], immediate: true });
    });
    await waitFor(() => expect(net.to("POST /user-draft")).toHaveLength(1));
    act(() => {
      void hook!.saveFields({ sections: { a: "first and more" } }, { changedSections: ["a"] });
    });
    unmount();
    expect(net.to("POST /user-draft")).toHaveLength(1);

    await act(async () => release());

    await waitFor(() => expect(net.to("POST /user-draft")).toHaveLength(2));
    expect(net.last("POST /user-draft").body).toMatchObject({ expected_rev: 8, sections: { a: "first and more" } });
  });

  it("re-bases and resends an exit save refused after the editor closed", async () => {
    withToken(jwt(600));
    let posts = 0;
    const net = stubFetch({
      "POST /user-draft": () => {
        posts += 1;
        if (posts <= 2) {
          return json({ error: "conflict", current: { session_id: "s1", sections: { a: "other tab", b: "server b" }, rev: 8 } }, 409);
        }
        return json({ rev: 9 });
      },
    });
    const { unmount } = render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    act(() => hook!.setBaseline({ sessionId: "s1", title: "T", documentIdentifier: "Grant A/", sections: { a: "kept", b: "server b" }, rev: 7 }));
    act(() => {
      void hook!.saveFields({ sections: { a: "kept", b: "mine" } }, { changedSections: ["b"] });
    });
    unmount();

    await waitFor(() => expect(net.to("POST /user-draft")).toHaveLength(3));
    expect(net.last("POST /user-draft").body).toMatchObject({ expected_rev: 8, sections: { a: "other tab", b: "mine" } });
  });

  it("skips the network rather than send a token that has run out, so the session isn't ended", async () => {
    withToken(jwt(-5));
    const net = stubFetch({ "POST /user-draft": json({}) });
    render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    act(() => {
      void hook!.saveFields({ title: "New title" });
    });
    act(() => leaveTab());

    expect(net.to("POST /user-draft")).toHaveLength(0);
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it("renews the kept token shortly before it runs out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    withToken(jwt(120));
    stubFetch({});
    render();
    await waitFor(() => expect(auth.fetchAuthSession).toHaveBeenCalled());

    await act(() => vi.advanceTimersByTimeAsync(61_000));

    expect(auth.fetchAuthSession).toHaveBeenCalledWith({ forceRefresh: true });
  });
});
