import SessionList from "../../../components/chat/SessionList";
import { useSearchParams } from "react-router";
import { useRegisterNavigation } from "../../../components/navigation/navigation-context";
import { grantParam } from "../../../common/grant-pdf";
import "../../../styles/dashboard.css";

export default function SessionsPage() {
  const [searchParams] = useSearchParams();
  const documentIdentifier = grantParam(searchParams);
  useRegisterNavigation();

  return (
    <div style={{ display: "flex", minHeight: "100vh", width: "100%" }}>
      <div className="dashboard-container" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
        <div className="dashboard-main-content">
          <SessionList documentIdentifier={documentIdentifier} />
        </div>
      </div>
    </div>
  );
}
