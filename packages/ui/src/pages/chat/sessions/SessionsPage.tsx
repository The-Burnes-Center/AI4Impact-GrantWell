import SessionList from "../../../components/chat/SessionList";
import { useSearchParams, useNavigate } from "react-router";
import UnifiedNavigation from "../../../components/navigation/UnifiedNavigation";
import { grantParam } from "../../../common/grant-pdf";
import "../../../styles/dashboard.css";

export default function SessionsPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const documentIdentifier = grantParam(searchParams);

  const handleSessionSelect = (sessionId: string) => {
    const queryParams = documentIdentifier
      ? `?grant=${encodeURIComponent(documentIdentifier)}`
      : "";
    navigate(`/chat/${sessionId}${queryParams}`);
  };

  return (
    <div style={{ display: "flex", minHeight: "100vh", width: "100%" }}>
      <UnifiedNavigation />
      <div className="dashboard-container" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
        <div className="dashboard-main-content">
          <SessionList documentIdentifier={documentIdentifier} onSessionSelect={handleSessionSelect} />
        </div>
      </div>
    </div>
  );
}
