import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import FormErrorSummary from "./FormErrorSummary";

describe("FormErrorSummary", () => {
  it("names each error by the form's own label", () => {
    render(<FormErrorSummary errors={{ projectName: "Enter a project name", zipCode: undefined }} fieldLabels={{ projectName: "Project name" }} />);
    expect(screen.getByRole("heading", { name: "There is 1 error in this form" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Project name: Enter a project name" })).toBeInTheDocument();
  });

  it("does not invent a Title Case label for a field without one", () => {
    render(<FormErrorSummary errors={{ contactEmail: "Enter an email" }} fieldLabels={{}} />);
    expect(screen.getByRole("button", { name: "contactEmail: Enter an email" })).toBeInTheDocument();
  });
});
