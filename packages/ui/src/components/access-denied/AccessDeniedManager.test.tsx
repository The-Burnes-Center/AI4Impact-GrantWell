import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderApp } from "../../test/render";
import { ACCESS_DENIED_EVENT } from "../../common/access-denied";
import { AccessDeniedProvider } from "./AccessDeniedManager";

describe("AccessDeniedProvider", () => {
  it("offers Go to home when the response names no other way out", async () => {
    renderApp(
      <AccessDeniedProvider>
        <p>Page</p>
      </AccessDeniedProvider>
    );
    act(() => {
      window.dispatchEvent(new CustomEvent(ACCESS_DENIED_EVENT, { detail: {} }));
    });
    expect(await screen.findByRole("button", { name: "Go to home" })).toBeInTheDocument();
  });
});
