import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { renderApp } from "../../test/render";
import VersionHistoryPanel from "./VersionHistoryPanel";

const versions = [
  { rev: 3, created_at: "2026-10-03T00:00:00Z", source: "manual", total_word_count: 10 },
  { rev: 2, created_at: "2026-10-02T00:00:00Z", source: "manual", oversize: true },
  { rev: 1, created_at: "2026-10-01T00:00:00Z", source: "initial", total_word_count: 0 },
];

describe("VersionHistoryPanel", () => {
  it("moves through an oversize row with the arrow keys instead of stopping on it", async () => {
    const net = stubFetch({ "POST /user-draft": json({ versions }) });
    const { user } = renderApp(
      <VersionHistoryPanel
        isOpen
        onClose={() => {}}
        sessionId="s1"
        sections={[]}
        currentSections={{}}
        onRestored={() => {}}
      />
    );

    const rows = await screen.findAllByRole("button", { name: /words|cannot be restored|No text/ });
    expect(rows).toHaveLength(3);
    await waitFor(() => expect(screen.getByRole("button", { name: "Close version history" })).toHaveFocus());
    rows[0].focus();
    await user.keyboard("{ArrowDown}");
    expect(rows[1]).toHaveFocus();
    expect(rows[1]).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown}");
    expect(rows[2]).toHaveFocus();
    expect(net.to("POST /user-draft").every((r) => (r.body as { operation: string }).operation === "list_draft_versions")).toBe(true);
  });

  it("says word in the singular for a one-word difference", async () => {
    stubFetch({
      "POST /user-draft": json({
        versions: [
          { rev: 2, created_at: "2026-10-02T00:00:00Z", source: "manual", total_word_count: 4 },
          { rev: 1, created_at: "2026-10-01T00:00:00Z", source: "manual", total_word_count: 2 },
        ],
      }),
    });
    renderApp(
      <VersionHistoryPanel
        isOpen
        onClose={() => {}}
        sessionId="s1"
        sections={[{ id: "budget", name: "Budget", description: "" }]}
        currentSections={{ budget: "one two three" }}
        onRestored={() => {}}
      />
    );
    expect(await screen.findByText("1 word more than now")).toBeInTheDocument();
    expect(screen.getByText("1 word fewer than now")).toBeInTheDocument();
  });

  it("closes when the backdrop beside it is clicked", async () => {
    stubFetch({ "POST /user-draft": json({ versions }) });
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = '[aria-hidden="true"] { pointer-events: none; }';
    const onClose = vi.fn();
    try {
      const { user } = renderApp(
        <VersionHistoryPanel
          isOpen
          onClose={onClose}
          sessionId="s1"
          sections={[]}
          currentSections={{}}
          onRestored={() => {}}
        />
      );
      await user.click(screen.getByRole("dialog").previousElementSibling as HTMLElement);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      style.remove();
    }
  });
});
