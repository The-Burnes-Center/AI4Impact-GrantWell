import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultBranding } from "../../common/branding";
import { instance } from "../../test/instance";
import { signedInAs } from "../../test/amplify";
import { renderApp } from "../../test/render";
import { AppTabsHeader } from "./AppTabsHeader";
import { NavigationProvider } from "./NavigationProvider";
import { AppSidebar } from "./AppSidebar";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  instance.activeBranding = { ...defaultBranding, navigation: { layout: "tabs" } };
});

const shellAt = (route: string) =>
  renderApp(
    <NavigationProvider>
      <AppTabsHeader />
      <AppSidebar />
    </NavigationProvider>,
    { route }
  );

const tabs = () => within(screen.getByRole("navigation", { name: "Main" }));

describe("header tabs layout", () => {
  it("puts the main pages in header tabs and shows no side menu on a list page", () => {
    shellAt("/chat/sessions");
    expect(tabs().getByRole("link", { name: "My chats" })).toHaveAttribute("aria-current", "page");
    expect(tabs().getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "This grant" })).toBeNull();
  });

  it("on a grant's requirements, marks Home as the section and shows only the grant's side menu", () => {
    shellAt("/requirements/Water%20Grant?grant=Water%20Grant");
    expect(tabs().getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "true");
    const side = within(screen.getByRole("navigation", { name: "This grant" }));
    expect(side.getByRole("link", { name: "Requirements" })).toHaveAttribute("aria-current", "page");
    expect(side.getByRole("link", { name: "Requirements" })).toHaveAttribute("href", "/requirements/Water%20Grant?grant=Water%20Grant");
    expect(side.getByRole("link", { name: "Chat with AI" })).toHaveAttribute("href", expect.stringMatching(/^\/chat\/[0-9a-f-]{36}\?grant=Water%20Grant$/));
    expect(side.getByRole("link", { name: "Write application" })).toHaveAttribute("href", "/document-editor?grant=Water%20Grant");
    expect(side.queryByRole("link", { name: "My chats" })).toBeNull();
    expect(screen.getAllByRole("navigation", { name: "Main" })).toHaveLength(1);
  });

  it("marks My applications as the section while an application is open", () => {
    shellAt("/document-editor?grant=Water%20Grant");
    expect(tabs().getByRole("link", { name: "My applications" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("navigation", { name: "This grant" })).toBeInTheDocument();
  });

  it("keeps the side menu on every page when the deployment uses the sidebar layout", () => {
    instance.activeBranding = defaultBranding;
    renderApp(
      <NavigationProvider>
        <AppSidebar />
      </NavigationProvider>,
      { route: "/documents" }
    );
    expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "My documents" })).toHaveAttribute(
      "aria-current",
      "page"
    );
  });

  it("links a user whose state has its own GrantWell to it, in a new tab", async () => {
    instance.SUPPORTED_STATES = [{ code: "CO", name: "Colorado" }, { code: "MA", name: "Massachusetts" }];
    instance.STATE_SITES = [{ state: "CO", url: "https://colorado.grantwell.us", logo: "/images/state-sites/co.svg" }];
    signedInAs({ "custom:state": "CO" });
    shellAt("/home");
    const link = await screen.findByRole("link", { name: "GrantWell Colorado (opens in new tab)" });
    expect(link).toHaveAttribute("href", "https://colorado.grantwell.us");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.querySelector("img")).toHaveAttribute("alt", "");
  });

  it("shows no state link to users of other states", async () => {
    instance.SUPPORTED_STATES = [{ code: "CO", name: "Colorado" }, { code: "MA", name: "Massachusetts" }];
    instance.STATE_SITES = [{ state: "CO", url: "https://colorado.grantwell.us" }];
    signedInAs({ "custom:state": "MA" });
    shellAt("/home");
    await screen.findByRole("button", { name: "Sign out" });
    expect(screen.queryByRole("link", { name: /GrantWell Colorado/ })).toBeNull();
  });
});
