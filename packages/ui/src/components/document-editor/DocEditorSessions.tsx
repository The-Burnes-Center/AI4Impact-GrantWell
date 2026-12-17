import React, { useState, useEffect, useContext, useId, useRef } from "react";
import { AppContext } from "../../common/app-context";
import { ApiClient } from "../../common/api-client/api-client";
import PaginationControls from "../common/PaginationControls";
import PageHeader from "../common/PageHeader";
import { getCurrentUser } from "aws-amplify/auth";
import { LuPlus, LuTrash, LuRefreshCw, LuCalendar, LuCheck } from "react-icons/lu";
import { Link, useNavigate } from "react-router";
import { Utils } from "../../common/utils";
import { DraftStatus } from "../../common/api-client/drafts-client";
import { DeleteConfirmationModal } from "../common/DeleteConfirmationModal";
import GrantPickerModal from "../common/GrantPickerModal";
import { addToRecentlyViewed } from "../../common/helpers/recently-viewed-nofos";
import type { GrantOption } from "../../common/types/nofo";
import { applicationPath as openPath, useFindApplications, useStartDraft, type ExistingApplication } from "../../hooks/use-start-draft";
import ExistingApplicationDialog from "./ExistingApplicationDialog";
import { useNotifications } from "../notifications/NotificationManager";
import TableScrollRegion from "../ui/TableScrollRegion";
import SortableHeader from "../ui/SortableHeader";
import OutcomeDialog from "../outcomes/OutcomeDialog";
import type { ApplicationOutcome } from "../../common/api-client/outcomes-client";
import { OUTCOME_LABELS, formatDollars, type OutcomeInput } from "../../common/application-outcomes";
import "../../styles/dashboard.css";
import SkeletonRows from "../ui/SkeletonRows";
import { CardListItem, CardListToolbar } from "../ui/CardList";
import { CARD_LIST_QUERY, useMediaQuery } from "../../hooks/use-media-query";
import { useSelectableSortedPage } from "../../hooks/use-selectable-sorted-page";
import { statusToStep } from "../../common/helpers/document-editor-utils";
import { DRAFT_STATUS_LABELS } from "../../common/draft-status";

export interface DocEditorSessionsProps {
  readonly documentIdentifier: string | null;
  onSessionSelect?: (sessionId: string) => void;
  showAllGrants?: boolean;
  onToggleShowAllGrants?: () => void;
  hasDocId?: boolean;
}

const statusLabel = (status?: DraftStatus) => DRAFT_STATUS_LABELS[status] ?? DRAFT_STATUS_LABELS.project_basics;

interface Session {
  draft_id: string;
  title: string;
  last_modified: string;
  document_identifier?: string;
  status?: DraftStatus;
}

const APPLICATION_SORTS = [
  { value: "last_modified:desc", label: "Last modified, newest first" },
  { value: "last_modified:asc", label: "Last modified, oldest first" },
  { value: "title:asc", label: "Title, A to Z" },
  { value: "title:desc", label: "Title, Z to A" },
];

const sessionKey = (session: Session) => session.draft_id;

const COMPARE = {
  title: (a: Session, b: Session) => a.title.localeCompare(b.title),
  last_modified: (a: Session, b: Session) => new Date(a.last_modified).getTime() - new Date(b.last_modified).getTime(),
};

// Grant folder names end in "/", and titles made from them inherit it.
const withoutTrailingSlash = (text: string) => text.replace(/\/+$/, "");

export default function DocEditorSessions(props: DocEditorSessionsProps) {
  const appContext = useContext(AppContext);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [showModalDelete, setShowModalDelete] = useState(false);
  const [listNotice, setListNotice] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [showGrantPicker, setShowGrantPicker] = useState(false);
  const [startingDraft, setStartingDraft] = useState(false);
  const startDraft = useStartDraft();
  const findApplications = useFindApplications();
  const [existing, setExisting] = useState<{ grant: GrantOption; applications: ExistingApplication[] } | null>(null);
  const { addNotification } = useNotifications();
  const list = useSelectableSortedPage(sessions, sessionKey, {
    initialSort: { field: "last_modified", direction: "desc" },
    compare: COMPARE,
  });
  const { selected: selectedItems, pageItems: paginatedItems, sorted: sortedSessions } = list;
  const [outcomes, setOutcomes] = useState<Record<string, ApplicationOutcome>>({});
  const [outcomeTarget, setOutcomeTarget] = useState<{ sessionId: string; title: string } | null>(null);
  const pageSizeSelectId = useId();
  const navigate = useNavigate();

  const { documentIdentifier, showAllGrants, onToggleShowAllGrants, hasDocId } = props;

  const getSessions = async () => {
    if (!appContext) return;

    try {
      const apiClient = new ApiClient(appContext);
      const username = (await getCurrentUser()).username;

      if (username) {
        const [result, recorded] = await Promise.all([
          apiClient.drafts.getDrafts(documentIdentifier),
          apiClient.outcomes.list().catch((e): ApplicationOutcome[] => {
            console.error("Error fetching application outcomes:", e);
            return [];
          }),
        ]);
        setOutcomes(Object.fromEntries(recorded.map((o) => [o.sessionId, o])));
        setSessions(result.map(draft => ({
          draft_id: draft.sessionId,
          title: withoutTrailingSlash(draft.title),
          last_modified: draft.lastModified,
          document_identifier: draft.documentIdentifier,
          status: draft.status || 'project_basics'
        })));
      }
    } catch (e) {
      console.error("Error fetching sessions:", e);
      setSessions([]);
    }
  };

  useEffect(() => {
    if (!appContext) return;

    const loadSessions = async () => {
      setListNotice("");
      setIsLoading(true);
      await getSessions();
      setIsLoading(false);
    };

    loadSessions();
  }, [appContext, documentIdentifier]);

  const deleteSelectedSessions = async () => {
    if (!appContext) return;

    try {
      setListNotice("");
      setIsLoading(true);
      const apiClient = new ApiClient(appContext);
      const username = (await getCurrentUser()).username;

      if (!username) {
        throw new Error("User not authenticated");
      }

      await Promise.all(
        selectedItems.map(session =>
          apiClient.drafts.deleteDraft(session.draft_id)
        )
      );

      list.clearSelection();
      setShowModalDelete(false);
      // The dialog would hand focus back to Delete, which is now disabled.
      headingRef.current?.focus();
      addNotification(
        "success",
        selectedItems.length === 1 ? "Application deleted." : `${selectedItems.length} applications deleted.`
      );
      await getSessions();
    } catch (e) {
      console.error("Error deleting sessions:", e);
      setShowModalDelete(false);
      addNotification("error", "The applications could not be deleted. Please try again.");
      await getSessions();
    } finally {
      setIsLoading(false);
    }
  };

  const newApplication = () => {
    if (props.documentIdentifier) {
      navigate(`/document-editor?grant=${encodeURIComponent(props.documentIdentifier)}`);
    } else {
      setShowGrantPicker(true);
    }
  };

  // Titles repeat ("Application for <grant>"), so row control names carry the date.
  const rowName = (item: Session) => `${item.title}, last modified ${Utils.formatTimestamp(item.last_modified)}`;

  const getStatusColor = (status?: DraftStatus): string => {
    switch (status) {
      case 'project_basics':
        return 'var(--gw-color-border-input-hover)';
      case 'questionnaire':
        return 'var(--gw-color-primary-hover)';
      case 'uploading_documents':
        return 'var(--gw-color-info)';
      case 'generating_draft':
        return 'var(--gw-color-warning-text)';
      case 'editing_sections':
        return 'var(--gw-color-success)';
      case 'reviewing':
        return 'var(--gw-color-warning-text)';
      case 'submitted':
        return 'var(--gw-color-category-3)';
      default:
        return 'var(--gw-color-border-input-hover)';
    }
  };

  const outcomeText = (o?: ApplicationOutcome): string => {
    if (!o) return "Not recorded";
    return o.status === "awarded" && o.amountAwarded !== null
      ? `${OUTCOME_LABELS.awarded} · ${formatDollars(o.amountAwarded)}`
      : OUTCOME_LABELS[o.status];
  };

  const saveOutcome = async (sessionId: string, input: OutcomeInput) => {
    if (!appContext) return;
    const saved = await new ApiClient(appContext).outcomes.record(sessionId, input);
    setOutcomes((prev) => ({ ...prev, [sessionId]: saved }));
    addNotification("success", "Outcome saved.");
  };

  const statusBadgeStyle = (status?: DraftStatus): React.CSSProperties => {
    const color = getStatusColor(status);
    return {
      display: 'inline-block',
      padding: '4px 12px',
      borderRadius: 'var(--gw-radius-container)',
      fontSize: '12px',
      fontWeight: '500',
      // color-mix, not a hex alpha suffix: some colors are var() tokens.
      backgroundColor: `color-mix(in srgb, ${color} 8%, transparent)`,
      color: color,
      border: `1px solid color-mix(in srgb, ${color} 19%, transparent)`,
      minWidth: '100px',
      textAlign: 'center' as const,
    };
  };

  const asCards = useMediaQuery(CARD_LIST_QUERY);

  const applicationPath = (item: Session) =>
    `/document-editor/${item.draft_id}?step=${statusToStep(item.status || "project_basics")}${
      item.document_identifier ? `&grant=${encodeURIComponent(item.document_identifier)}` : ""
    }`;

  const emptyState = (
    <div className="no-data">
      <p>No applications</p>
      <button type="button" className="gw-btn gw-btn--primary" onClick={newApplication} aria-label="Create new application">
        <LuPlus size={16} aria-hidden="true" />
        <span>New application</span>
      </button>
    </div>
  );

  const createApplication = async (grant: GrantOption) => {
    setStartingDraft(true);
    try {
      const url = await startDraft(grant.value);
      addToRecentlyViewed(new ApiClient(appContext).userProfile, grant);
      setShowGrantPicker(false);
      setExisting(null);
      navigate(url);
    } catch (err) {
      console.error("Failed to start new application:", err);
      addNotification("error", "Failed to start a new application. Please try again.");
    } finally {
      setStartingDraft(false);
    }
  };

  const handleGrantPicked = async (grant: GrantOption) => {
    setStartingDraft(true);
    const applications = await findApplications(grant.value);
    if (applications.length === 0) return createApplication(grant);
    setStartingDraft(false);
    setShowGrantPicker(false);
    setExisting({ grant, applications });
  };

  return (
    <div className="dashboard-content">
      <GrantPickerModal
        isOpen={showGrantPicker}
        onClose={() => setShowGrantPicker(false)}
        onSelect={handleGrantPicked}
        title="Start a new application"
        description="Choose the grant you want to apply for."
        busy={startingDraft}
      />
      <ExistingApplicationDialog
        applications={existing?.applications ?? null}
        busy={startingDraft}
        onOpen={(app) => {
          if (existing) addToRecentlyViewed(new ApiClient(appContext).userProfile, existing.grant);
          setExisting(null);
          navigate(openPath(app));
        }}
        onStartNew={() => existing && createApplication(existing.grant)}
        onClose={() => setExisting(null)}
      />
      <OutcomeDialog
        application={outcomeTarget}
        current={outcomeTarget ? outcomes[outcomeTarget.sessionId] : undefined}
        onSave={saveOutcome}
        onClose={() => setOutcomeTarget(null)}
      />
      <DeleteConfirmationModal
        isOpen={showModalDelete}
        onClose={() => setShowModalDelete(false)}
        onConfirm={deleteSelectedSessions}
        title={`Delete application${selectedItems.length > 1 ? "s" : ""}`}
        itemName={selectedItems.length === 1 ? selectedItems[0].title : undefined}
        itemCount={selectedItems.length > 1 ? selectedItems.length : undefined}
        itemLabel="application"
      />

      <PageHeader
        title="My applications"
        intro="Manage and continue your saved grant applications"
        headingRef={headingRef}
        actions={
          <>
            <button
              className="gw-btn gw-btn--primary action-button add-button"
              onClick={newApplication}
              aria-label="Create new application"
            >
              <LuPlus size={16} className="button-icon" aria-hidden="true" />
              <span>New application</span>
            </button>
            {hasDocId && onToggleShowAllGrants && (
              <button
                className="gw-btn gw-btn--secondary action-button invite-button"
                onClick={onToggleShowAllGrants}
                aria-label="Show all grants — include applications for other grants"
                aria-pressed={showAllGrants}
              >
                {showAllGrants && <LuCheck size={16} className="button-icon" aria-hidden="true" />}
                <span>Show all grants</span>
              </button>
            )}
            <button
              className="gw-btn gw-btn--danger action-button danger-button"
              onClick={() => selectedItems.length > 0 && setShowModalDelete(true)}
              aria-disabled={selectedItems.length === 0 || undefined}
              aria-label={selectedItems.length === 0 ? "Delete applications (no applications selected)" : `Delete ${selectedItems.length} selected application${selectedItems.length > 1 ? 's' : ''}`}
            >
              <LuTrash size={16} className="button-icon" aria-hidden="true" />
              <span>Delete</span>
            </button>
            <button
              className="gw-btn gw-btn--secondary action-button refresh-button"
              onClick={async () => {
                if (isLoading) return;
                setListNotice("");
                setIsLoading(true);
                await getSessions();
                setIsLoading(false);
                setListNotice("Applications updated");
              }}
              // aria-disabled, not disabled: disabling the focused button would drop focus to the page.
              aria-disabled={isLoading}
              aria-label={isLoading ? "Refreshing applications list" : "Refresh applications list"}
              aria-busy={isLoading}
            >
              {isLoading ? (
                <span className="refresh-loading">Refreshing...</span>
              ) : (
                <>
                  <LuRefreshCw size={16} className="button-icon refresh-icon" aria-hidden="true" />
                  <span>Refresh</span>
                </>
              )}
            </button>
          </>
        }
      />

      {asCards ? (
        <>
          <CardListToolbar
            selectAll={{
              checked: list.pageAllSelected,
              onChange: list.selectPage,
              label: "Select all applications",
              disabled: isLoading || sessions.length === 0,
            }}
            sort={{
              value: list.sortValue,
              options: APPLICATION_SORTS,
              onChange: list.setSortValue,
              disabled: isLoading,
            }}
          />
          {isLoading ? (
            <SkeletonRows label="Loading applications" />
          ) : paginatedItems.length === 0 ? (
            emptyState
          ) : (
            <ul className="gw-card-list" aria-label="Applications">
              {paginatedItems.map((item) => {
                const checked = list.isSelected(item);
                return (
                  <CardListItem
                    key={item.draft_id}
                    select={{
                      checked,
                      onChange: () => list.setItemSelected(item, !checked),
                      label: `Select application: ${rowName(item)}`,
                    }}
                    title={
                      <Link
                        to={applicationPath(item)}
                        onClick={(e) => {
                          e.preventDefault();
                          props.onSessionSelect?.(item.draft_id);
                        }}
                      >
                        {item.title}
                      </Link>
                    }
                    facts={[
                      { label: "Grant", value: withoutTrailingSlash(item.document_identifier || "") || "Not specified" },
                      { label: "Last modified", value: <time dateTime={item.last_modified}>{Utils.formatTimestamp(item.last_modified)}</time> },
                      { label: "Status", value: statusLabel(item.status) },
                      { label: "Outcome", value: outcomeText(outcomes[item.draft_id]) },
                    ]}
                    actions={
                      <button
                        type="button"
                        className="gw-btn gw-btn--secondary"
                        onClick={() => setOutcomeTarget({ sessionId: item.draft_id, title: item.title })}
                        aria-label={`Update outcome for ${rowName(item)}`}
                      >
                        Update outcome
                      </button>
                    }
                  />
                );
              })}
            </ul>
          )}
        </>
      ) : (
      <TableScrollRegion label="Applications table" minWidth={880}>
      <div className="table-container">
        <table className="gw-table" aria-label="Applications">
          <colgroup>
            <col style={{ width: 104 }} />
            <col style={{ width: "28%" }} />
            <col style={{ width: "18%" }} />
            <col style={{ width: "21%" }} />
            <col style={{ width: "14%" }} />
            <col />
          </colgroup>
          <thead>
            <tr>
              <td className="header-cell header-cell--select">
                <label className="gw-select-all">
                  <input
                    type="checkbox"
                    checked={list.pageAllSelected}
                    onChange={(e) => list.selectPage(e.target.checked)}
                    aria-label="Select all applications"
                    style={{ cursor: "pointer" }}
                    disabled={isLoading || sessions.length === 0}
                  />
                  <span aria-hidden="true">Select all</span>
                </label>
              </td>
              <SortableHeader
                label="Title"
                direction={list.sortDirectionFor("title")}
                onSort={() => !isLoading && list.toggleSort("title")}
                disabled={isLoading}
              />
              <SortableHeader
                label="Last modified"
                direction={list.sortDirectionFor("last_modified")}
                onSort={() => !isLoading && list.toggleSort("last_modified")}
                disabled={isLoading}
              />
              <th scope="col" className="header-cell">Grant</th>
              <th scope="col" className="header-cell" style={{ textAlign: "center" }}>Status</th>
              <th scope="col" className="header-cell">Outcome</th>
            </tr>
          </thead>
          {!isLoading && (
            <tbody>
              {paginatedItems.length === 0 ? (
                <tr>
                  <td className="row-cell row-cell--empty" colSpan={6}>
                    {emptyState}
                  </td>
                </tr>
              ) : (
                paginatedItems.map((item) => (
                  <tr key={item.draft_id} className="table-row">
                    <td className="row-cell">
                      <input
                        type="checkbox"
                        checked={list.isSelected(item)}
                        onChange={(e) => list.setItemSelected(item, e.target.checked)}
                        aria-label={`Select application: ${rowName(item)}`}
                        style={{ cursor: "pointer" }}
                      />
                    </td>
                    <td className="row-cell">
                      <button
                        onClick={() => {
                          if (props.onSessionSelect) {
                            props.onSessionSelect(item.draft_id);
                          }
                        }}
                        aria-label={`Open application: ${rowName(item)}`}
                        style={{
                          color: "var(--gw-color-primary-hover)",
                          background: "none",
                          border: "none",
                          padding: 0,
                          cursor: "pointer",
                          textAlign: "left",
                          fontSize: "14px",
                          textDecoration: "underline",
                        }}
                      >
                        {item.title}
                      </button>
                    </td>
                    <td className="row-cell">
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", color: "var(--gw-color-text-secondary)" }}>
                        <LuCalendar size={16} aria-hidden="true" />
                        <time dateTime={item.last_modified}>
                          {Utils.formatTimestamp(item.last_modified)}
                        </time>
                      </div>
                    </td>
                    <td className="row-cell">
                      {withoutTrailingSlash(item.document_identifier || '') || (
                        <>
                          <span aria-hidden="true">—</span>
                          <span className="visually-hidden">Not specified</span>
                        </>
                      )}
                    </td>
                    <td className="row-cell" style={{ textAlign: "center" }}>
                      <span style={statusBadgeStyle(item.status)}>
                        {statusLabel(item.status)}
                      </span>
                    </td>
                    <td className="row-cell">
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "2px" }}>
                        <span style={{ color: outcomes[item.draft_id] ? "inherit" : "var(--gw-color-text-secondary, #5a5a5a)" }}>
                          {outcomeText(outcomes[item.draft_id])}
                        </span>
                        <button
                          type="button"
                          onClick={() => setOutcomeTarget({ sessionId: item.draft_id, title: item.title })}
                          aria-label={`Update outcome for ${rowName(item)}`}
                          style={{
                            color: "var(--gw-color-primary-hover)",
                            background: "none",
                            border: "none",
                            padding: 0,
                            cursor: "pointer",
                            fontSize: "13px",
                            textDecoration: "underline",
                          }}
                        >
                          Update outcome
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          )}
        </table>
        {isLoading && <SkeletonRows label="Loading applications" />}
      </div>
      </TableScrollRegion>
      )}

      <div role="status" aria-live="polite" className="visually-hidden">
        {isLoading ? "Loading applications" : listNotice}
      </div>

      {!isLoading && sortedSessions.length > 0 && (
        <PaginationControls
          currentPage={list.page}
          totalPages={list.totalPages}
          totalItems={sortedSessions.length}
          itemsPerPage={list.pageSize}
          itemsPerPageOptions={[10, 20, 50]}
          itemLabel="applications"
          selectId={pageSizeSelectId}
          live
          onPageChange={list.setPage}
          onItemsPerPageChange={(e) => list.setPageSize(Number(e.target.value))}
        />
      )}
    </div>
  );
} 