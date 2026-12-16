import type { DraftStatus } from "./api-client/drafts-client";

export const DRAFT_STATUS_LABELS: Record<DraftStatus, string> = {
  project_basics: "Project basics",
  questionnaire: "Questionnaire",
  uploading_documents: "Additional information",
  generating_draft: "Generating draft",
  editing_sections: "Section editor",
  reviewing: "Review",
  submitted: "Submitted",
};
