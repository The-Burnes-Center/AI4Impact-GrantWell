import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { renderApp } from "../../test/render";
import { NotificationProvider } from "../notifications/NotificationManager";
import SessionList from "./SessionList";
import { stubMatchMedia } from "../../test/stub-match-media";
import { CARD_LIST_QUERY } from "../../hooks/use-media-query";

const sessions = Array.from({ length: 25 }, (_, i) => ({
  session_id: `s${i}`,
  title: `Chat ${i + 1}`,
  time_stamp: new Date(Date.UTC(2026, 9, 25 - i)).toISOString(),
}));

function renderList() {
  stubFetch({ "POST /user-session": json(sessions) });
  return renderApp(
    <NotificationProvider>
      <SessionList documentIdentifier={null} />
    </NotificationProvider>
  );
}

describe("SessionList", () => {
  it("keeps Select all out of the column headers, so rows are not announced with it", async () => {
    renderList();
    const selectAll = await screen.findByRole("checkbox", { name: "Select all chats" });
    expect(selectAll.closest("th")).toBeNull();
    expect(selectAll.closest("td")).not.toBeNull();
  });

  it("keeps Delete focusable while nothing is selected, without opening the dialog", async () => {
    const { user } = renderList();
    await screen.findByText("Chat 1");
    const del = screen.getByRole("button", { name: "Delete" });
    expect(del).toBeEnabled();
    expect(del).toHaveAttribute("aria-disabled", "true");
    del.focus();
    expect(del).toHaveFocus();
    await user.click(del);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: /^Select Chat 1,/ }));
    expect(del).not.toHaveAttribute("aria-disabled");
  });

  it("marks the sorted column and keeps the others sortable", async () => {
    const { user } = renderList();
    await screen.findByText("Chat 1");
    const title = screen.getByRole("columnheader", { name: "Title" });
    expect(screen.getByRole("columnheader", { name: "Time" })).toHaveAttribute("aria-sort", "descending");
    expect(title).toHaveAttribute("aria-sort", "none");

    await user.click(within(title).getByRole("button", { name: "Title" }));
    expect(title).toHaveAttribute("aria-sort", "ascending");
  });

  it("offers New chat in the empty list, as in the page header", async () => {
    stubFetch({ "POST /user-session": json([]), "GET /s3-nofo-bucket-data": json({ nofoData: [] }), "GET /user-profile/recently-viewed": json({ items: [] }) });
    const { user } = renderApp(
      <NotificationProvider>
        <SessionList documentIdentifier={null} />
      </NotificationProvider>
    );
    const empty = (await screen.findByText("No chats", { selector: "p" })).closest("td")!;
    await user.click(within(empty).getByRole("button", { name: "New chat" }));
    expect(await screen.findByRole("dialog", { name: "Start a new chat" })).toBeInTheDocument();
  });

  it("reads the stored zoneless time as UTC and shows it in Eastern time, as My applications does", async () => {
    stubFetch({ "POST /user-session": json([{ session_id: "a", title: "Chat A", time_stamp: "2026-11-23 22:56:12.123456" }]) });
    renderApp(
      <NotificationProvider>
        <SessionList documentIdentifier={null} />
      </NotificationProvider>
    );
    const row = (await screen.findByText("Chat A")).closest("tr")!;
    expect(within(row).getByText("11/23/2026, 5:56 PM")).toBeInTheDocument();
  });

  it("announces the shown range when the page changes", async () => {
    const { user } = renderList();
    const range = await screen.findByText("Showing 1 to 20 of 25 chats");
    expect(range).toHaveAttribute("role", "status");

    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(range).toHaveTextContent("Showing 21 to 25 of 25 chats");
    expect(within(screen.getByRole("table", { name: "Chats" })).getAllByRole("row")).toHaveLength(6);
  });
});

describe("SessionList on a phone", () => {
  it("lists chats as cards with a linked title, its time and a select box, sorted from Sort by", async () => {
    stubMatchMedia((query) => query === CARD_LIST_QUERY);
    try {
      const { user } = renderList();
      const list = await screen.findByRole("list", { name: "Chats" });
      expect(screen.queryByRole("table")).toBeNull();
      const first = within(list).getAllByRole("listitem")[0];
      expect(within(first).getByRole("heading", { level: 2, name: "Chat 1" })).toBeInTheDocument();
      expect(within(first).getByRole("link", { name: "Chat 1" })).toHaveAttribute("href", "/chat/s0");
      expect(first.querySelector("dt")?.textContent).toBe("Time");
      expect(within(first).getByRole("checkbox", { name: /^Select Chat 1,/ })).toBeInTheDocument();

      await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "time_stamp:asc");
      expect(within(list).getAllByRole("heading", { level: 2 })[0]).toHaveTextContent("Chat 25");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
