import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { instance } from "../../test/instance";
import StateSitesSignpost from "./StateSitesSignpost";

beforeEach(() => {
  instance.SUPPORTED_STATES = [
    { code: "CO", name: "Colorado" },
    { code: "MA", name: "Massachusetts" },
  ];
  instance.STATE_SITES = [
    { state: "MA", url: "https://grantwell.virtualassistance.mass.gov", logo: "/images/state-sites/ma.svg" },
    { state: "CO", url: "https://colorado.grantwell.us", logo: "/images/state-sites/co.svg" },
  ];
});

describe("state sites on the home page", () => {
  it("lists the states in config order, each linking to its site in the same tab", () => {
    render(<StateSitesSignpost onGetStarted={() => {}} />);
    const section = screen.getByRole("region", { name: "GrantWell now runs in Massachusetts and Colorado" });
    expect(section).toHaveTextContent("Each has its own site with state grants alongside federal ones.");
    const links = within(within(section).getByRole("list")).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "https://grantwell.virtualassistance.mass.gov",
      "https://colorado.grantwell.us",
    ]);
    expect(links[0]).toHaveAccessibleName("Massachusetts grantwell.virtualassistance.mass.gov");
    expect(links[0]).not.toHaveAttribute("target");
    for (const link of links) expect(link.querySelector("img")).toHaveAttribute("alt", "");
  });

  it("welcomes everyone else with Get started", async () => {
    const onGetStarted = vi.fn();
    render(<StateSitesSignpost onGetStarted={onGetStarted} />);
    expect(screen.getByText(/GrantWell is ready for you right here\./)).toHaveTextContent(
      "Working anywhere else in the U.S.? GrantWell is ready for you right here.",
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Get started" }));
    expect(onGetStarted).toHaveBeenCalled();
  });

  it("is absent when no state has its own site", () => {
    instance.STATE_SITES = [];
    const { container } = render(<StateSitesSignpost onGetStarted={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});
