import { useState, useEffect, useContext, useCallback, useId } from "react";
import { getCurrentUser } from "aws-amplify/auth";
import { ApiClient } from "../../common/api-client/api-client";
import { AppContext } from "../../common/app-context";
import { Utils } from "../../common/utils";
import { Link, useNavigate } from "react-router";
import { LuPlus, LuTrash, LuRefreshCw, LuCalendar } from "react-icons/lu";
import { DeleteConfirmationModal } from "../common/DeleteConfirmationModal";
import GrantPickerModal from "../common/GrantPickerModal";
import { addToRecentlyViewed } from "../../common/helpers/recently-viewed-nofos";
import type { GrantOption } from "../../common/types/nofo";
import TableScrollRegion from "../ui/TableScrollRegion";
import SortableHeader from "../ui/SortableHeader";
import PaginationControls from "../common/PaginationControls";
import PageHeader from "../common/PageHeader";
import { v4 as uuidv4 } from "uuid";
import { useNotifications } from "../notifications/NotificationManager";
import "../../styles/dashboard.css";
import SkeletonRows from "../ui/SkeletonRows";
import { CardListItem, CardListToolbar } from "../ui/CardList";
import { CARD_LIST_QUERY, useMediaQuery } from "../../hooks/use-media-query";
import { useSelectableSortedPage } from "../../hooks/use-selectable-sorted-page";

export interface SessionListProps {
  readonly documentIdentifier: string | null;
}

type Session = import("../../common/api-client/sessions-client").SessionListItem;

const CHAT_SORTS = [
  { value: "time_stamp:desc", label: "Newest first" },
  { value: "time_stamp:asc", label: "Oldest first" },
  { value: "title:asc", label: "Title, A to Z" },
  { value: "title:desc", label: "Title, Z to A" },
];

const sessionKey = (session: Session) => session.session_id;

const COMPARE = {
  title: (a: Session, b: Session) => a.title.localeCompare(b.title),
  time_stamp: (a: Session, b: Session) => new Date(a.time_stamp).getTime() - new Date(b.time_stamp).getTime(),
};

export default function SessionList(props: SessionListProps) {
  const appContext = useContext(AppContext);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [showModalDelete, setShowModalDelete] = useState(false);
  const [showGrantPicker, setShowGrantPicker] = useState(false);
  const list = useSelectableSortedPage(sessions, sessionKey, {
    initialSort: { field: "time_stamp", direction: "desc" },
    compare: COMPARE,
  });
  const { selected: selectedItems, pageItems: paginatedItems, sorted: sortedSessions } = list;
  const pageSizeSelectId = useId();
  const navigate = useNavigate();
  const { addNotification } = useNotifications();

  const { documentIdentifier } = props;

  const getSessions = useCallback(async () => {
    if (!appContext) return;

    try {
      const apiClient = new ApiClient(appContext);
      const username = (await getCurrentUser()).username;

      if (username) {
        const result = await apiClient.sessions.getSessions(
          documentIdentifier,
          true
        );
        setSessions(result);
      }
    } catch (e) {
      console.error("Error fetching sessions:", e);
      setSessions([]);
    }
  }, [appContext, documentIdentifier]);

  useEffect(() => {
    if (!appContext) return;

    const loadSessions = async () => {
      setIsLoading(true);
      await getSessions();
      setIsLoading(false);
    };

    loadSessions();
  }, [appContext, getSessions, documentIdentifier]);


  const deleteSelectedSessions = async () => {
    if (!appContext || selectedItems.length === 0) return;

    try {
      setIsLoading(true);
      const apiClient = new ApiClient(appContext);

      await Promise.all(
        selectedItems.map((session) =>
          apiClient.sessions.deleteSession(session.session_id)
        )
      );

      list.clearSelection();
      setShowModalDelete(false);
      await getSessions();
    } catch (e) {
      console.error("Error deleting sessions:", e);
      setShowModalDelete(false);
      addNotification(
        "error",
        `Could not delete the selected chat${selectedItems.length > 1 ? "s" : ""}. Please try again.`
      );
      await getSessions();
    } finally {
      setIsLoading(false);
    }
  };

  const chatPath = (item: Session) =>
    `/chat/${item.session_id}${item.document_identifier ? `?grant=${encodeURIComponent(item.document_identifier)}` : ""}`;

  const openChat = (item: Session) => navigate(chatPath(item));

  const startChat = (documentIdentifier: string) => {
    navigate(`/chat/${uuidv4()}?grant=${encodeURIComponent(documentIdentifier)}`);
  };

  const newChat = () => {
    if (props.documentIdentifier) {
      startChat(props.documentIdentifier);
    } else {
      setShowGrantPicker(true);
    }
  };

  const asCards = useMediaQuery(CARD_LIST_QUERY);

  const emptyState = (
    <div className="no-data">
      <p>No chats</p>
      <button type="button" className="gw-btn gw-btn--primary" onClick={newChat}>
        <LuPlus size={16} aria-hidden="true" />
        <span>New chat</span>
      </button>
    </div>
  );

  const handleGrantPicked = (grant: GrantOption) => {
    addToRecentlyViewed(new ApiClient(appContext).userProfile, grant);
    setShowGrantPicker(false);
    startChat(grant.value);
  };

  return (
    <div className="dashboard-content">
      <GrantPickerModal
        isOpen={showGrantPicker}
        onClose={() => setShowGrantPicker(false)}
        onSelect={handleGrantPicked}
        title="Start a new chat"
        description="Choose the grant you want to ask about."
      />
      <DeleteConfirmationModal
        isOpen={showModalDelete}
        onClose={() => setShowModalDelete(false)}
        onConfirm={deleteSelectedSessions}
        title={`Delete chat${selectedItems.length > 1 ? "s" : ""}`}
        itemName={selectedItems.length === 1 ? selectedItems[0].title : undefined}
        itemCount={selectedItems.length > 1 ? selectedItems.length : undefined}
        itemLabel="chat"
      />

      <PageHeader
        title="My chats"
        intro="Manage and access your previous chats"
        actions={
          <>
            <button
              className="gw-btn gw-btn--primary action-button add-button"
              onClick={newChat}
            >
              <LuPlus size={16} className="button-icon" aria-hidden="true" />
              <span>New chat</span>
            </button>
            <button
              className="gw-btn gw-btn--danger action-button danger-button"
              onClick={() => selectedItems.length > 0 && setShowModalDelete(true)}
              aria-disabled={selectedItems.length === 0 || undefined}
            >
              <LuTrash size={16} className="button-icon" aria-hidden="true" />
              <span>Delete</span>
            </button>
            <button
              className="gw-btn gw-btn--secondary action-button refresh-button"
              onClick={async () => {
                if (isLoading) return;
                setIsLoading(true);
                await getSessions();
                setIsLoading(false);
              }}
              aria-disabled={isLoading || undefined}
              aria-label={isLoading ? "Refreshing chats list" : "Refresh chats list"}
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
              label: "Select all chats",
              disabled: isLoading || sortedSessions.length === 0,
            }}
            sort={{
              value: list.sortValue,
              options: CHAT_SORTS,
              onChange: list.setSortValue,
              disabled: isLoading,
            }}
          />
          {isLoading ? (
            <SkeletonRows label="Loading chats" />
          ) : sortedSessions.length === 0 ? (
            emptyState
          ) : (
            <ul className="gw-card-list" aria-label="Chats">
              {paginatedItems.map((item) => (
                <CardListItem
                  key={item.session_id}
                  select={{
                    checked: list.isSelected(item),
                    onChange: () => list.setItemSelected(item, !list.isSelected(item)),
                    label: `Select ${item.title}, ${Utils.formatTimestamp(item.time_stamp)}`,
                  }}
                  title={
                    <Link
                      to={chatPath(item)}
                      onClick={(e) => {
                        e.preventDefault();
                        openChat(item);
                      }}
                    >
                      {item.title}
                    </Link>
                  }
                  facts={[
                    { label: "Time", value: <time dateTime={item.time_stamp}>{Utils.formatTimestamp(item.time_stamp)}</time> },
                  ]}
                />
              ))}
            </ul>
          )}
        </>
      ) : (
      <TableScrollRegion label="Chats table" minWidth={520}>
      <div className="table-container">
        <table className="gw-table" aria-label="Chats">
          <colgroup>
            <col style={{ width: 104 }} />
            <col style={{ width: "71%" }} />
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
                    aria-label="Select all chats"
                    style={{ cursor: "pointer" }}
                    disabled={isLoading || sortedSessions.length === 0}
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
                label="Time"
                direction={list.sortDirectionFor("time_stamp")}
                onSort={() => !isLoading && list.toggleSort("time_stamp")}
                disabled={isLoading}
              />
            </tr>
          </thead>
          {!isLoading && (
            <tbody>
              {sortedSessions.length === 0 ? (
                <tr>
                  <td className="row-cell row-cell--empty" colSpan={3}>
                    {emptyState}
                  </td>
                </tr>
              ) : (
                paginatedItems.map((item) => (
                  <tr key={item.session_id} className="table-row">
                    <td className="row-cell">
                      <input
                        type="checkbox"
                        checked={list.isSelected(item)}
                        onChange={(e) => list.setItemSelected(item, e.target.checked)}
                        aria-label={`Select ${item.title}, ${Utils.formatTimestamp(item.time_stamp)}`}
                        style={{ cursor: "pointer" }}
                      />
                    </td>
                    <td className="row-cell">
                      <button
                        onClick={() => openChat(item)}
                        style={{
                          color: "var(--gw-color-primary-hover)",
                          background: "none",
                          border: "none",
                          padding: "4px 2px",
                          cursor: "pointer",
                          textAlign: "left",
                          fontSize: "inherit",
                          textDecoration: "underline",
                        }}
                        aria-label={`${item.title}, ${Utils.formatTimestamp(item.time_stamp)}`}
                      >
                        {item.title}
                      </button>
                    </td>
                    <td className="row-cell">
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", color: "var(--gw-color-text-secondary)" }}>
                        <LuCalendar size={16} aria-hidden="true" />
                        <time dateTime={item.time_stamp}>
                          {Utils.formatTimestamp(item.time_stamp)}
                        </time>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          )}
        </table>
        {isLoading && <SkeletonRows label="Loading chats" />}
      </div>
      </TableScrollRegion>
      )}

      <div role="status" aria-live="polite" className="visually-hidden">
        {isLoading
          ? "Loading chats"
          : sortedSessions.length === 0
          ? "No chats"
          : `${sortedSessions.length} chat${
              sortedSessions.length === 1 ? "" : "s"
            } loaded`}
      </div>

      {!isLoading && sortedSessions.length > 0 && (
        <PaginationControls
          currentPage={list.page}
          totalPages={list.totalPages}
          totalItems={sortedSessions.length}
          itemsPerPage={list.pageSize}
          itemsPerPageOptions={[10, 20, 50]}
          itemLabel="chats"
          selectId={pageSizeSelectId}
          live
          onPageChange={list.setPage}
          onItemsPerPageChange={(e) => list.setPageSize(Number(e.target.value))}
        />
      )}
    </div>
  );
}
