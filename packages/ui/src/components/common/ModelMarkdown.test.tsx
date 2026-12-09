import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ModelMarkdown from "./ModelMarkdown";
import { describeHref, linkLabel } from "./model-links";

describe("describeHref", () => {
  it("names the site and file", () => {
    expect(describeHref("https://www.grants.gov/files/HRSA%2025-012.pdf")).toBe("grants.gov: HRSA 25-012.pdf");
  });

  it("names only the site for a page", () => {
    expect(describeHref("https://www.hhs.gov/grants/forms/")).toBe("hhs.gov");
    expect(describeHref("https://sam.gov/content/home?x=1")).toBe("sam.gov");
  });

  it("gives the address for mailto", () => {
    expect(describeHref("mailto:grants@example.org?subject=Hi")).toBe("grants@example.org");
  });
});

describe("linkLabel", () => {
  it("replaces a bare URL", () => {
    expect(linkLabel("https://www.grants.gov/a/b.pdf", "https://www.grants.gov/a/b.pdf")).toEqual({ replace: "grants.gov: b.pdf" });
    expect(linkLabel("www.sam.gov", "https://www.sam.gov")).toEqual({ replace: "sam.gov" });
  });

  it("appends to generic text", () => {
    expect(linkLabel("Click here.", "https://sam.gov/register")).toEqual({ append: "sam.gov" });
    expect(linkLabel("this  link", "https://sam.gov/register")).toEqual({ append: "sam.gov" });
    expect(linkLabel("Contact", "mailto:po@hrsa.gov")).toEqual({ append: "po@hrsa.gov" });
  });

  it("leaves descriptive text alone", () => {
    expect(linkLabel("po@hrsa.gov", "mailto:po@hrsa.gov")).toBeNull();
    expect(linkLabel("SAM.gov registration guide", "https://sam.gov/register")).toBeNull();
    expect(linkLabel("here is the guide", "https://sam.gov/register")).toBeNull();
  });
});

describe("ModelMarkdown links", () => {
  it("rewrites an autolinked URL", () => {
    render(<ModelMarkdown>{"See https://www.grants.gov/docs/NOFO.pdf for details."}</ModelMarkdown>);
    const link = screen.getByRole("link");
    expect(link).toHaveTextContent("grants.gov: NOFO.pdf (opens in new tab)");
    expect(link).toHaveAttribute("href", "https://www.grants.gov/docs/NOFO.pdf");
  });

  it("adds the site to a generic link", () => {
    render(<ModelMarkdown>{"Register [here](https://sam.gov/register)."}</ModelMarkdown>);
    expect(screen.getByRole("link")).toHaveTextContent("here (sam.gov) (opens in new tab)");
  });

  it("keeps descriptive link text", () => {
    render(<ModelMarkdown>{"Read the [application guide](https://example.gov/guide.pdf)."}</ModelMarkdown>);
    expect(screen.getByRole("link")).toHaveTextContent("application guide (opens in new tab)");
  });

  it("does not render non-https links", () => {
    render(<ModelMarkdown>{"[here](http://example.gov)"}</ModelMarkdown>);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("links to the app's grant document page in a new tab", () => {
    render(<ModelMarkdown>{"Read it here: [Open the grant document](/grant-pdf?grant=Safe+Streets+%28SS4A%29)."}</ModelMarkdown>);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/grant-pdf?grant=Safe+Streets+%28SS4A%29");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveTextContent("Open the grant document (opens in new tab)");
  });

  it("names the grant document on a generic grant link", () => {
    render(<ModelMarkdown>{"[here](/grant-pdf?grant=Grant+A)"}</ModelMarkdown>);
    expect(screen.getByRole("link")).toHaveTextContent("here (grant document) (opens in new tab)");
  });

  it("links to the grant's Requirements page in a new tab, for a grant with no document to open", () => {
    render(<ModelMarkdown>{"[Open the Requirements page](/requirements/Safe%20Streets%20%28SS4A%29)"}</ModelMarkdown>);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/requirements/Safe%20Streets%20%28SS4A%29");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveTextContent("Open the Requirements page (opens in new tab)");
  });

  it("does not render other relative or protocol-relative links", () => {
    for (const href of [
      "/home",
      "/grant-pdf",
      "//evil.example/grant-pdf?grant=A",
      "/grant-pdf/x?grant=A",
      "/requirements/",
      "/requirements/A/b",
      "/requirements/A?x=1",
      "javascript:alert(1)",
    ]) {
      const { unmount } = render(<ModelMarkdown>{`[Open](${href})`}</ModelMarkdown>);
      expect(screen.queryByRole("link")).toBeNull();
      unmount();
    }
  });
});
