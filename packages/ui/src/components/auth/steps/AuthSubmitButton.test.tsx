import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import AuthSubmitButton from "./AuthSubmitButton";

describe("AuthSubmitButton", () => {
  it("shows the label and stays enabled when idle", () => {
    render(<AuthSubmitButton loading={false} label="Sign in" busyLabel="Signing in..." />);
    const button = screen.getByRole("button", { name: "Sign in" });
    expect(button).toHaveAttribute("type", "submit");
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(button).not.toHaveAttribute("aria-disabled");
  });

  it("shows the busy label, a hidden spinner and aria-busy while loading", () => {
    render(<AuthSubmitButton loading label="Sign in" busyLabel="Signing in..." />);
    const button = screen.getByRole("button", { name: "Signing in..." });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button.querySelector(".spinner-border[aria-hidden='true']")).not.toBeNull();
  });
});
