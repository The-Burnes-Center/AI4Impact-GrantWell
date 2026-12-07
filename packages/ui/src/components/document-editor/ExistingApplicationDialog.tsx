import { useEffect, useId, useState } from "react";
import { DateTime } from "luxon";
import { Modal } from "../common/Modal";
import { EDITOR_STEPS, statusToStep } from "../../common/helpers/document-editor-utils";
import type { ExistingApplication } from "../../hooks/use-start-draft";
import "../../styles/document-editor.css";

interface ExistingApplicationDialogProps {
  /** The user's applications for the grant, newest first (the first is preselected); null or empty keeps the dialog closed. */
  applications: ExistingApplication[] | null;
  onOpen: (application: ExistingApplication) => void;
  onStartNew: () => void;
  onClose: () => void;
  /** A new application is being created. */
  busy?: boolean;
}

const stepLabel = (app: ExistingApplication) =>
  EDITOR_STEPS.find((s) => s.id === statusToStep(app.status || "project_basics"))?.label ?? EDITOR_STEPS[0].label;

const editedOn = (timestamp?: string): string | null => {
  if (!timestamp) return null;
  const date = DateTime.fromISO(timestamp.replace(" ", "T"), { zone: "utc" }).setZone("America/New_York");
  if (!date.isValid) return null;
  const sameYear = date.year === DateTime.now().setZone("America/New_York").year;
  const day = date.setLocale("en-US").toLocaleString(sameYear ? { month: "short", day: "numeric" } : DateTime.DATE_MED);
  return `${day}, ${date.setLocale("en-US").toLocaleString(DateTime.TIME_SIMPLE)}`;
};

/**
 * Asks whether to open one of the user's existing applications for a grant or start a new one.
 * Closing it starts nothing; existing applications are never changed.
 */
export default function ExistingApplicationDialog({
  applications,
  onOpen,
  onStartNew,
  onClose,
  busy = false,
}: ExistingApplicationDialogProps) {
  const isOpen = !!applications && applications.length > 0;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const introId = useId();
  const radioName = useId();

  useEffect(() => {
    setSelectedId(applications?.[0]?.sessionId ?? null);
  }, [applications]);

  const open = () => {
    if (busy) return;
    const chosen = applications?.find((a) => a.sessionId === selectedId);
    if (chosen) onOpen(chosen);
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="You already have an application for this grant"
      describedBy={introId}
      closeLabel="Close"
      maxWidth="560px"
      footer={
        <>
          <button
            type="button"
            className="gw-btn gw-btn--secondary existing-app-dialog__button"
            onClick={() => !busy && onStartNew()}
            aria-disabled={busy || undefined}
          >
            {busy ? "Starting…" : "Start a new application"}
          </button>
          <button
            type="button"
            className="gw-btn gw-btn--primary existing-app-dialog__button"
            onClick={open}
            aria-disabled={busy || undefined}
          >
            Open application
          </button>
        </>
      }
    >
      <p id={introId} className="existing-app-dialog__intro">
        Open it to pick up where you left off, or start a new one.
      </p>
      <fieldset className="existing-app-dialog__group">
        <legend className="existing-app-dialog__legend">Your applications for this grant</legend>
        <ul className="existing-app-dialog__list">
          {applications?.map((app) => {
            const edited = editedOn(app.lastModified);
            const checked = selectedId === app.sessionId;
            return (
              <li key={app.sessionId}>
                <label className={`existing-app-dialog__option${checked ? " existing-app-dialog__option--selected" : ""}`}>
                  <input
                    type="radio"
                    name={radioName}
                    value={app.sessionId}
                    checked={checked}
                    onChange={() => setSelectedId(app.sessionId)}
                  />
                  <span className="existing-app-dialog__title">{app.title.replace(/\/+$/, "")}</span>
                  <span className="existing-app-dialog__meta">
                    {stepLabel(app)}
                    {edited && <> · Edited {edited}</>}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </fieldset>
    </Modal>
  );
}
