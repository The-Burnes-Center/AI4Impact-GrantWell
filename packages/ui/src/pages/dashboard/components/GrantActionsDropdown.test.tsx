import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { NOFO } from "../../../common/types/nofo";
import GrantActionsDropdown from "./GrantActionsDropdown";

const grant: NOFO = { id: 1, name: "Bridge Grant", status: "archived", scope: "federal", state: null };

describe("GrantActionsDropdown", () => {
  it("offers the edit actions in order, with Delete marked as dangerous, and runs the chosen one", async () => {
    const user = userEvent.setup();
    const onToggleStatus = vi.fn();
    render(<GrantActionsDropdown nofo={grant} onToggleStatus={onToggleStatus} onEdit={vi.fn()} onEditSummary={vi.fn()} onDelete={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "More actions for Bridge Grant" });
    await user.click(trigger);

    const menu = screen.getByRole("menu", { name: "Actions for Bridge Grant" });
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Mark active", "Edit", "Edit requirements", "Delete"]);
    expect(items.every((i) => i.classList.contains("dropdown-menu-item"))).toBe(true);
    expect(items[3]).toHaveClass("delete-item");
    expect(menu.parentElement).toBe(document.body);

    await user.click(items[0]);
    expect(onToggleStatus).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("offers only the state actions, with their hints, when edits are out of scope", async () => {
    const user = userEvent.setup();
    render(
      <GrantActionsDropdown
        nofo={grant}
        onToggleStatus={vi.fn()}
        onEdit={vi.fn()}
        onEditSummary={vi.fn()}
        onDelete={vi.fn()}
        editDisabled
        showStateActions
      />
    );
    await user.click(screen.getByRole("button", { name: "More actions for Bridge Grant" }));
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["State guidance", "Create state copy"]);
    expect(items[0]).toHaveAttribute("title", "Add guidance shown only to your state's users");
  });

  it("renders nothing when no action is in scope", () => {
    const { container } = render(
      <GrantActionsDropdown nofo={grant} onToggleStatus={vi.fn()} onEdit={vi.fn()} onEditSummary={vi.fn()} onDelete={vi.fn()} editDisabled />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
