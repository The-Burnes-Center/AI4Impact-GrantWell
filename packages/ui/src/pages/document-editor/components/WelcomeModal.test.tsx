import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import WelcomeModal from "./WelcomeModal";

describe("WelcomeModal", () => {
  it("titles the dialog h1 and each step h4", () => {
    render(<WelcomeModal isOpen onClose={vi.fn()} onGetStarted={vi.fn()} onViewDrafts={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Welcome to GrantWell" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual([
      "Project basics",
      "Questionnaire",
      "Additional information",
      "Section editor",
      "Review",
    ]);
  });
});
