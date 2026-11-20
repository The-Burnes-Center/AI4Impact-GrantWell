import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderApp } from "../../test/render";
import { NavigationProvider } from "./NavigationProvider";
import { AppSidebar } from "./UnifiedNavigation";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

const sidebarAt = async (route: string, { drawer = false } = {}) => {
  const view = renderApp(
    <NavigationProvider>
      <AppSidebar />
    </NavigationProvider>,
    { route }
  );
  if (drawer) await view.user.click(await screen.findByRole("button", { name: "Open main menu" }));
  return { ...view, nav: within(screen.getByRole("navigation", { name: "Main" })) };
};

describe("app sidebar", () => {
  it("marks Home as the current page on /home", async () => {
    const { nav } = await sidebarAt("/home", { drawer: true });
    expect(nav.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: "My chats" })).not.toHaveAttribute("aria-current");
    for (const link of screen.getAllByRole("link").filter((a) => a.getAttribute("href") === "/home")) {
      expect(link).toHaveAttribute("aria-current", "page");
    }
  });

  it("closes the drawer when the backdrop beside it is clicked", async () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = '[aria-hidden="true"] { pointer-events: none; }';
    try {
      const { user } = await sidebarAt("/home", { drawer: true });
      const drawer = screen.getByRole("dialog", { name: "Main menu" });
      await user.click(drawer.previousElementSibling as HTMLElement);
      expect(screen.queryByRole("dialog", { name: "Main menu" })).toBeNull();
    } finally {
      style.remove();
    }
  });

  it("links My documents and marks it current on its page", async () => {
    const { nav } = await sidebarAt("/documents");
    expect(nav.getByRole("link", { name: "My documents" })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
  });
});
