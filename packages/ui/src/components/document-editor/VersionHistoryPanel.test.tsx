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

  it("names the rows the AI text note and restores leave", async () => {
    stubFetch({
      "POST /user-draft": json({
        versions: [
          { rev: 4, created_at: "2026-10-04T00:00:00Z", source: "ai_redo", total_word_count: 9 },
          { rev: 3, created_at: "2026-10-03T00:00:00Z", source: "ai_undo", total_word_count: 7 },
          { rev: 2, created_at: "2026-10-02T00:00:00Z", source: "pre_restore", total_word_count: 5 },
        ],
      }),
    });
    renderApp(
      <VersionHistoryPanel isOpen onClose={() => {}} sessionId="s1" sections={[]} currentSections={{}} onRestored={() => {}} />
    );
    expect(await screen.findByText("Earlier text put back")).toBeInTheDocument();
    expect(screen.getByText("Before a restore")).toBeInTheDocument();
    expect(screen.queryByText("Earlier version")).not.toBeInTheDocument();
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

type Body = Record<string, unknown>;

const detail = (rev: number, text: string) => ({
  rev,
  created_at: `2026-10-0${rev}T00:00:00Z`,
  source: "manual",
  changed_sections: ["budget"],
  content: { sections: { budget: text }, section_order: [{ id: "budget", name: "Budget" }] },
});

const twoRows = [
  { rev: 3, created_at: "2026-10-03T00:00:00Z", source: "manual", changed_sections: ["budget"], total_word_count: 3 },
  { rev: 2, created_at: "2026-10-02T00:00:00Z", source: "manual", changed_sections: ["budget"], total_word_count: 2 },
];

const panel = (props: Partial<React.ComponentProps<typeof VersionHistoryPanel>> = {}) => (
  <VersionHistoryPanel
    isOpen
    onClose={() => {}}
    sessionId="s1"
    sections={[{ id: "budget", name: "Budget", description: "" }]}
    currentSections={{ budget: "one two three" }}
    onRestored={() => {}}
    {...props}
  />
);

describe("VersionHistoryPanel versions", () => {
  it("clears an earlier error once a later action works", async () => {
    let failOpen = true;
    stubFetch({
      "POST /user-draft": (req) => {
        const body = req.body as Body;
        if (body.operation === "list_draft_versions") return json({ versions: twoRows });
        if (failOpen) return json({ message: "nope" }, 500);
        return json(detail(body.rev as number, "one two"));
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = renderApp(panel());
    const rows = await screen.findAllByRole("button", { name: /Your edit/ });

    await user.click(rows[1]);
    expect(await screen.findByText("That version could not be opened.")).toBeInTheDocument();
    failOpen = false;
    await user.click(rows[1]);
    await screen.findByRole("heading", { level: 3 });
    expect(screen.queryByText("That version could not be opened.")).not.toBeInTheDocument();
  });

  it("shows the version chosen last when an earlier choice answers late, and moves focus to it", async () => {
    let releaseSlow: () => void = () => {};
    stubFetch({
      "POST /user-draft": async (req) => {
        const body = req.body as Body;
        if (body.operation === "list_draft_versions") return json({ versions: twoRows });
        if (body.rev === 2) await new Promise<void>((resolve) => (releaseSlow = resolve));
        return json(detail(body.rev as number, body.rev === 2 ? "slow text" : "fast text"));
      },
    });
    const { user } = renderApp(panel());
    const rows = await screen.findAllByRole("button", { name: /Your edit/ });

    await user.click(rows[1]);
    await user.click(rows[0]);
    expect(await screen.findByText("fast text")).toBeInTheDocument();
    releaseSlow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("slow text")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3 })).toHaveFocus();
  });

  it("explains the arrow keys for the list", async () => {
    stubFetch({ "POST /user-draft": json({ versions: twoRows }) });
    renderApp(panel());
    expect(await screen.findByRole("list", { name: "2 versions" })).toHaveAccessibleDescription(
      "Use the up and down arrow keys to move between versions, and Enter to view one."
    );
  });

  it("saves a label with Enter", async () => {
    const net = stubFetch({
      "POST /user-draft": (req) => {
        const body = req.body as Body;
        if (body.operation === "list_draft_versions") return json({ versions: twoRows });
        if (body.operation === "get_draft_version") return json(detail(2, "one two"));
        return json({});
      },
    });
    const { user } = renderApp(panel());
    await user.click((await screen.findAllByRole("button", { name: /Your edit/ }))[1]);
    await user.type(await screen.findByLabelText("Label this version"), "Before edits{Enter}");
    await waitFor(() =>
      expect(net.to("POST /user-draft").map((r) => r.body as Body).find((b) => b.operation === "label_draft_version")).toMatchObject({
        rev: 2,
        label: "Before edits",
      })
    );
  });

  it("treats the newest row as current after a write that left no row of its own", async () => {
    stubFetch({
      "POST /user-draft": (req) => {
        const body = req.body as Body;
        if (body.operation === "list_draft_versions") return json({ versions: twoRows });
        return json(detail(body.rev as number, body.rev === 3 ? "one two three" : "one two"));
      },
    });
    const { user } = renderApp(panel({ currentRev: 5, savedSections: { budget: "one two three" } }));
    const current = await screen.findByRole("button", { name: /Current version/ });
    await user.click(current);
    expect(await screen.findByText(/nothing to restore/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore whole application" })).not.toBeInTheDocument();
  });

  it("shows the diff as the reader sees it, without Markdown marks", async () => {
    stubFetch({
      "POST /user-draft": (req) => {
        const body = req.body as Body;
        if (body.operation === "list_draft_versions") return json({ versions: twoRows });
        return json(detail(2, "**Bold** words"));
      },
    });
    const { user } = renderApp(panel({ currentSections: { budget: "**Bold** words" } }));
    await user.click((await screen.findAllByRole("button", { name: /Your edit/ }))[1]);
    expect(await screen.findByText("Bold words")).toBeInTheDocument();
    expect(screen.queryByText(/\*\*/)).not.toBeInTheDocument();
  });
});
