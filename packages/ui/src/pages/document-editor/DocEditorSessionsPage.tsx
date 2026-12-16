import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useApiClient } from "../../hooks/use-api-client";
import { applicationPath } from "../../hooks/use-start-draft";
import { getCurrentUser } from "aws-amplify/auth";
import { grantParam } from "../../common/grant-pdf";
import DocEditorSessions from "../../components/document-editor/DocEditorSessions";
import UnifiedNavigation from "../../components/navigation/UnifiedNavigation";
import { useNotifications } from "../../components/notifications/NotificationManager";
import "../../styles/dashboard.css";

export default function DocEditorSessionsPage() {
  const { addNotification } = useNotifications();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const apiClient = useApiClient();
  const [showAllGrants, setShowAllGrants] = useState(false);

  const docId = grantParam(searchParams) || null;

  const handleDraftSelect = async (draftId: string) => {
    try {
      const username = await getCurrentUser().then(
        (value) => value.username
      );

      if (username) {
        const selectedDraft = await apiClient.drafts.getDraft({
          sessionId: draftId,
          userId: username
        });

        if (!selectedDraft || !selectedDraft.documentIdentifier) {
          console.error("Could not find draft or its NOFO identifier");
          addNotification("error", "That application could not be opened. Refresh the list and try again.");
          return;
        }

        navigate(applicationPath({ ...selectedDraft, sessionId: draftId }));
      }
    } catch (e) {
      console.error("Error fetching draft:", e);
      addNotification("error", "That application could not be opened. Refresh the list and try again.");
    }
  };

  return (
    <div style={{ display: "flex", minHeight: "100vh", width: "100%" }}>
      <UnifiedNavigation documentIdentifier={docId || undefined} />
      <div className="dashboard-container" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
        <div className="dashboard-main-content">
          <DocEditorSessions
            documentIdentifier={showAllGrants ? null : docId}
            onSessionSelect={handleDraftSelect}
            showAllGrants={showAllGrants}
            onToggleShowAllGrants={() => setShowAllGrants(!showAllGrants)}
            hasDocId={!!docId}
          />
        </div>
      </div>
    </div>
  );
}
