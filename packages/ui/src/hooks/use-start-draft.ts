import { useCallback } from "react";
import { v4 as uuidv4 } from "uuid";
import { getCurrentUser } from "aws-amplify/auth";
import { useApiClient } from "./use-api-client";
import { clearDraftCache, statusToStep } from "../common/helpers/document-editor-utils";
import { Utils } from "../common/utils";
import type { DocumentDraft } from "../common/api-client/drafts-client";

export type ExistingApplication = Pick<DocumentDraft, "sessionId" | "title" | "documentIdentifier" | "status" | "lastModified">;

/** Creates an empty draft for a NOFO and returns the editor URL for its first step. */
export function useStartDraft(): (nofo: string) => Promise<string> {
  const draftsClient = useApiClient().drafts;

  return useCallback(async (nofo: string) => {
    const newSessionId = uuidv4();
    const username = (await getCurrentUser()).username;
    if (username) {
      await draftsClient.createDraft({
        sessionId: newSessionId, userId: username,
        title: `Application for ${nofo}`, documentIdentifier: nofo,
        sections: {}, projectBasics: {}, questionnaire: {},
        status: "project_basics", reachedSteps: ["projectBasics"],
        lastModified: Utils.getCurrentTimestamp(),
      });
    }
    clearDraftCache(newSessionId);
    return applicationPath({ sessionId: newSessionId, documentIdentifier: nofo, status: "project_basics" });
  }, [draftsClient]);
}

/**
 * Lists the user's applications for a grant, most recently edited first, under both the
 * "Grant/" and "Grant" spellings of its identifier. A failed lookup returns none.
 */
export function useFindApplications(): (nofo: string) => Promise<ExistingApplication[]> {
  const draftsClient = useApiClient().drafts;

  return useCallback(async (nofo: string) => {
    try {
      const username = (await getCurrentUser()).username;
      if (!username) return [];
      const bare = nofo.replace(/\/+$/, "");
      const lists = await Promise.all(
        [...new Set([nofo, bare, `${bare}/`])].map((id) => draftsClient.getDrafts(username, id))
      );
      const byId = new Map<string, ExistingApplication>();
      for (const draft of lists.flat()) if (draft.sessionId) byId.set(draft.sessionId, draft);
      const time = (a: ExistingApplication) => Date.parse(a.lastModified?.replace(" ", "T") ?? "") || 0;
      return [...byId.values()].sort((a, b) => time(b) - time(a));
    } catch (err) {
      console.error("Could not look up existing applications:", err);
      return [];
    }
  }, [draftsClient]);
}

/** The editor URL that opens an application at its current step, as My applications does. */
export const applicationPath = (app: Pick<ExistingApplication, "sessionId" | "documentIdentifier" | "status">): string =>
  `/document-editor/${app.sessionId}?step=${statusToStep(app.status || "project_basics")}${
    app.documentIdentifier ? `&grant=${encodeURIComponent(app.documentIdentifier)}` : ""
  }`;
