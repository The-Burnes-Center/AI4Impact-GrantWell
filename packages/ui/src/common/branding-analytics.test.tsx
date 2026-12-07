import { render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BrandingProvider, defaultBranding } from "./branding";

const isArguments = (x: unknown) => Object.prototype.toString.call(x) === "[object Arguments]";

afterEach(() => {
  document.getElementById("ga-gtag")?.remove();
  window.dataLayer = [];
});

describe("Google Analytics loader", () => {
  it("pushes gtag commands as Arguments objects, which gtag.js requires", () => {
    window.dataLayer = [];
    render(
      <BrandingProvider value={{ ...defaultBranding, analyticsId: "G-TEST000000" }} analytics>
        <div />
      </BrandingProvider>
    );
    window.gtag("config", "G-TEST000000", { page_path: "/x" });

    expect(window.dataLayer).toHaveLength(3);
    expect(window.dataLayer.every(isArguments)).toBe(true);
    expect(Array.from(window.dataLayer[2] as unknown as ArrayLike<unknown>)).toEqual([
      "config",
      "G-TEST000000",
      { page_path: "/x" },
    ]);
  });

  it("loads nothing when analytics is off", () => {
    window.dataLayer = [];
    render(
      <BrandingProvider value={{ ...defaultBranding, analyticsId: "G-TEST000000" }}>
        <div />
      </BrandingProvider>
    );
    expect(document.getElementById("ga-gtag")).toBeNull();
    expect(window.dataLayer).toHaveLength(0);
  });
});
