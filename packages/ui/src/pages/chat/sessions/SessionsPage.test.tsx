import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { json, stubFetch, type RouteRequest } from "../../../test/fetch-routes";
import { renderApp } from "../../../test/render";
import { NotificationProvider } from "../../../components/notifications/NotificationManager";
import NotificationBar from "../../../components/notifications/NotificationBar";
import SessionsPage from "./SessionsPage";

vi.mock("../../../components/navigation/UnifiedNavigation", () => ({ default: (): null => null }));

const CHATS = [{ session_id: "s1", title: "Budget questions", time_stamp: "2026-12-01T15:00:00Z" }];

describe("SessionsPage", () => {
  it("tells the user when a chat could not be deleted", async () => {
    stubFetch({
      "POST /user-session": ({ body }: RouteRequest) =>
        (body as { operation: string }).operation === "delete_session"
          ? json("An unexpected error occurred", 500)
          : json(CHATS),
    });
    const { user } = renderApp(
      <NotificationProvider>
        <NotificationBar />
        <SessionsPage />
      </NotificationProvider>
    );
    await user.click(await screen.findByRole("checkbox", { name: /^Select Budget questions,/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete permanently — 1 chat" }));
    expect(await screen.findByText("Could not delete the selected chat. Please try again.")).toBeInTheDocument();
  });
});
