import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { renderApp } from "../../test/render";
import { NotificationProvider } from "../notifications/NotificationManager";
import NotificationBar from "../notifications/NotificationBar";
import DocEditorSessions from "./DocEditorSessions";
import { stubMatchMedia } from "../../test/stub-match-media";
import { CARD_LIST_QUERY } from "../../hooks/use-media-query";

const drafts = [
  { sessionId: "a", title: "Fiber plan", documentIdentifier: "Broadband", status: "editing_sections", lastModified: "2026-10-01T00:00:00Z" },
  { sessionId: "b", title: "Transit study", documentIdentifier: "Rural Transit", status: "project_basics", lastModified: "2026-10-02T00:00:00Z" },
];

function renderList({ deleted = true } = {}) {
  const net = stubFetch({
    "POST /user-draft": (req) =>
      (req.body as { operation?: string }).operation === "delete_draft" ? json({ deleted }) : json(drafts),
    "GET /application-outcomes": json({
      outcomes: [{ sessionId: "a", status: "awarded", submittedDate: null, decisionDate: "2026-10-10", amountAwarded: 40000, updatedAt: "2026-10-11" }],
    }),
    "PUT /application-outcomes/b": (req) => json({ sessionId: "b", submittedDate: null, decisionDate: null, amountAwarded: null, updatedAt: "2026-10-27", ...(req.body as object) }),
  });
  return {
    net,
    ...renderApp(
      <NotificationProvider>
        <NotificationBar />
        <DocEditorSessions documentIdentifier={null} />
      </NotificationProvider>
    ),
  };
}

const rowFor = async (title: string) =>
  (await screen.findByRole("button", { name: new RegExp(`^Open application: ${title}, last modified `) })).closest("tr") as HTMLElement;

describe("DocEditorSessions outcomes", () => {
  it("shows each application's recorded outcome", async () => {
    renderList();
    expect(within(await rowFor("Fiber plan")).getByText("Awarded · $40,000")).toBeInTheDocument();
    expect(within(await rowFor("Transit study")).getByText("Not recorded")).toBeInTheDocument();
  });

  it("records an outcome from the row", async () => {
    const { net, user } = renderList();
    await user.click(await screen.findByRole("button", { name: /^Update outcome for Transit study, last modified / }));
    const dialog = await screen.findByRole("dialog", { name: "Update outcome" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.selectOptions(within(dialog).getByLabelText("Outcome"), "submitted");
    // jsdom ignores typing into date inputs.
    fireEvent.change(within(dialog).getByLabelText("Date submitted"), { target: { value: "2026-10-20" } });
    await user.click(within(dialog).getByRole("button", { name: "Save outcome" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Update outcome" })).toBeNull());
    expect(net.last("PUT /application-outcomes/b").body).toEqual({ status: "submitted", submittedDate: "2026-10-20" });
    expect(within(await rowFor("Transit study")).getByText("Submitted, waiting to hear")).toBeInTheDocument();
  });
});

describe("DocEditorSessions list actions", () => {
  it("announces a delete and moves focus to the heading instead of the now-disabled Delete", async () => {
    const { user } = renderList();
    await user.click(await screen.findByRole("checkbox", { name: /^Select application: Fiber plan, last modified / }));
    await user.click(screen.getByRole("button", { name: "Delete 1 selected application" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete application" });
    await user.click(within(dialog).getByRole("button", { name: /Delete permanently/ }));

    expect(await screen.findByText("Application deleted.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "My applications" })).toHaveFocus();
  });

  it("announces a failed delete", async () => {
    const { user } = renderList({ deleted: false });
    await user.click(await screen.findByRole("checkbox", { name: /^Select application: Fiber plan, last modified / }));
    await user.click(screen.getByRole("button", { name: "Delete 1 selected application" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete application" });
    await user.click(within(dialog).getByRole("button", { name: /Delete permanently/ }));

    const message = await screen.findByText("The applications could not be deleted. Please try again.");
    expect(screen.getByRole("alert")).toContainElement(message);
  });

  it("announces when a refresh finishes", async () => {
    const { user } = renderList();
    await rowFor("Fiber plan");
    await user.click(screen.getByRole("button", { name: "Refresh applications list" }));
    await waitFor(() =>
      expect(screen.getAllByRole("status").some((el) => el.textContent === "Applications updated")).toBe(true)
    );
  });
});

describe("DocEditorSessions table semantics", () => {
  it("keeps Select all out of the column headers, so rows are not announced with it", async () => {
    renderList();
    await rowFor("Fiber plan");
    const selectAll = screen.getByRole("checkbox", { name: "Select all applications" });
    expect(selectAll.closest("th")).toBeNull();
    expect(selectAll.closest("td")).not.toBeNull();
  });

  it("offers New application in the empty list, as in the page header", async () => {
    stubFetch({ "POST /user-draft": json([]), "GET /application-outcomes": json({ outcomes: [] }), "GET /s3-nofo-bucket-data": json({ nofoData: [] }), "GET /user-profile/recently-viewed": json({ items: [] }) });
    const { user } = renderApp(
      <NotificationProvider>
        <DocEditorSessions documentIdentifier={null} />
      </NotificationProvider>
    );
    const empty = (await screen.findByText("No applications", { selector: "p" })).closest("td")!;
    await user.click(within(empty).getByRole("button", { name: "Create new application" }));
    expect(await screen.findByRole("dialog", { name: "Start a new application" })).toBeInTheDocument();
  });

  it("selects all applications on the current page only", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ ...drafts[0], sessionId: `d${i}`, title: `Plan ${i + 1}`, lastModified: new Date(Date.UTC(2026, 9, 25 - i)).toISOString() }));
    stubFetch({ "POST /user-draft": json(many), "GET /application-outcomes": json({ outcomes: [] }) });
    const { user } = renderApp(
      <NotificationProvider>
        <DocEditorSessions documentIdentifier={null} />
      </NotificationProvider>
    );
    await rowFor("Plan 1");
    await user.click(screen.getByRole("checkbox", { name: "Select all applications" }));
    expect(screen.getByRole("button", { name: "Delete 20 selected applications" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByRole("checkbox", { name: "Select all applications" })).not.toBeChecked();
  });

  it("puts the shown range in a status region so a page change is announced", async () => {
    renderList();
    await rowFor("Fiber plan");
    expect(screen.getByText("Showing 1 to 2 of 2 applications")).toHaveAttribute("role", "status");
  });
});

describe("DocEditorSessions on a phone", () => {
  it("renders a list of cards with labelled facts, a select box per card, Select all and Sort by", async () => {
    stubMatchMedia((query) => query === CARD_LIST_QUERY);
    try {
      const { user } = renderList();
      const list = await screen.findByRole("list", { name: "Applications" });
      expect(screen.queryByRole("table")).toBeNull();

      const cards = within(list).getAllByRole("listitem");
      expect(cards.map((c) => within(c).getByRole("heading", { level: 2 }).textContent)).toEqual(["Transit study", "Fiber plan"]);
      const fiber = cards[1];
      expect(within(fiber).getByRole("link", { name: "Fiber plan" })).toHaveAttribute(
        "href",
        "/document-editor/a?step=sectionEditor&grant=Broadband"
      );
      expect([...fiber.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Grant", "Last modified", "Status", "Outcome"]);
      expect(await within(fiber).findByText("Awarded · $40,000")).toBeInTheDocument();
      expect(within(fiber).getByRole("checkbox", { name: /^Select application: Fiber plan, last modified / })).not.toBeChecked();
      expect(within(fiber).getByRole("button", { name: /^Update outcome for Fiber plan/ })).toHaveClass("gw-btn--secondary");

      await user.click(screen.getByRole("checkbox", { name: "Select all applications" }));
      expect(within(list).getAllByRole("checkbox").every((c) => (c as HTMLInputElement).checked)).toBe(true);

      await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "title:asc");
      expect(within(list).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Fiber plan", "Transit study"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
