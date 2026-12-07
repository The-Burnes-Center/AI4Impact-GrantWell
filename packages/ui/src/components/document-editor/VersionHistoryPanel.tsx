/**
 * Side drawer listing a draft's version history, with a diff preview and
 * restore for either the whole draft or a single section.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { DateTime } from "luxon";
import { LuTag, LuX } from "react-icons/lu";
import { useApiClient } from "../../hooks/use-api-client";
import { useFocusTrap } from "../../hooks/use-focus-trap";
import ConfirmationModal from "../common/ConfirmationModal";
import { LiveStatus } from "../common/LiveStatus";
import VersionDiff from "./VersionDiff";
import { DraftConflictError, type DraftVersionDetail, type DraftVersionMeta } from "../../common/api-client/drafts-client";
import { CONFLICT_ON_RESTORE, listVersionsSettled, sameSections } from "../../common/helpers/draft-versions";
import {
  resolveApplicationSections,
  toSectionId,
  type ApplicationSection,
} from "../../common/helpers/application-sections";

/** A row's source is the write that produced its content. */
const SOURCE_LABELS: Record<string, string> = {
  initial: "Blank application",
  autosave: "Your edit",
  manual: "Your edit",
  ai_generated: "AI generated",
  ai_regenerated: "AI rewrite",
  restore: "Restored version",
  status_change: "Step change",
  manual_snapshot: "Saved version",
  pre_restore: "Before a restore",
  ai_undo: "Earlier text put back",
  ai_redo: "AI text used again",
};

const EMPTY_CHANGE_NOTES: Record<string, string> = {
  initial: "Start of the application — no section text yet",
  manual_snapshot: "Snapshot of the whole application",
  status_change: "Step change only — no section text changed",
  autosave: "Project details only — no section text changed",
  manual: "Project details only — no section text changed",
  restore: "Restored — no section text changed",
  ai_generated: "No section text changed",
  ai_regenerated: "No section text changed",
};

const LABEL_VARIANTS: Record<string, "current" | "user" | "ai"> = {
  "Current version": "current",
  "Your edit": "user",
  "Saved version": "user",
  "AI generated": "ai",
  "AI rewrite": "ai",
  "Before a restore": "user",
  "Earlier text put back": "user",
  "AI text used again": "ai",
};

interface VersionHistoryPanelProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId: string;
  /** The application's sections, used to read versions saved before section ids existed. */
  sections: ApplicationSection[];
  activeSectionId?: string;
  /** Keyed by section id. */
  currentSections: Record<string, string>;
  /** Marks the row that is already the live draft, which cannot be restored onto itself. */
  currentRev?: number;
  /** The sections as the server last confirmed them, to recognise the current row after a write that made none. */
  savedSections?: Record<string, string>;
  /** Stores pending typing before a restore and resolves to the draft's rev; rejects when that save fails. */
  prepareRestore?: () => Promise<number | undefined>;
  /** Given the sections the restore replaced; an empty list after a refused restore. */
  onRestored: (restoredSections?: string[]) => Promise<void> | void;
}

const badgeVariant = (label: string) => LABEL_VARIANTS[label] || "system";

const emptyChangeNote = (source?: string) =>
  EMPTY_CHANGE_NOTES[source || ""] || "No section text changed";

const wordCount = (text?: string) => (text ? text.trim().split(/\s+/).filter(Boolean).length : 0);

const VersionHistoryPanel: React.FC<VersionHistoryPanelProps> = ({
  isOpen,
  onClose,
  sessionId,
  sections,
  activeSectionId,
  currentSections,
  currentRev,
  savedSections,
  prepareRestore,
  onRestored,
}) => {
  const apiClient = useApiClient();
  const containerRef = useFocusTrap<HTMLDivElement>({ isOpen, onEscape: onClose, lockScroll: false });

  const [versions, setVersions] = useState<DraftVersionMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [selected, setSelected] = useState<DraftVersionDetail | null>(null);
  const [scopeSection, setScopeSection] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [restoreScope, setRestoreScope] = useState<"all" | "section" | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [labelDraft, setLabelDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [currentRowRev, setCurrentRowRev] = useState<number | undefined>(undefined);
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const detailTitleRef = useRef<HTMLHeadingElement>(null);
  const focusDetail = useRef(false);
  const listRequest = useRef(0);
  const hasListed = useRef(false);
  const openRequest = useRef(0);
  const currentRevRef = useRef(currentRev);
  currentRevRef.current = currentRev;
  const savedSectionsRef = useRef(savedSections);
  savedSectionsRef.current = savedSections;
  const rowSections = useRef(new Map<number, Record<string, string> | null>());

  /** Whether a row holds exactly the saved text; read once per row. */
  const holdsSavedText = useCallback(
    async (row: DraftVersionMeta | undefined) => {
      const saved = savedSectionsRef.current;
      if (!row || !saved || row.oversize) return false;
      let text = rowSections.current.get(row.rev);
      if (text === undefined) {
        try {
          text = (await apiClient.drafts.getVersion({ sessionId, rev: row.rev })).content?.sections ?? null;
        } catch {
          text = null;
        }
        rowSections.current.set(row.rev, text);
      }
      return sameSections(text, saved);
    },
    [apiClient, sessionId]
  );

  const currentTotal = Object.values(currentSections || {}).reduce(
    (total, text) => total + wordCount(text),
    0
  );

  /** `minRev`: a write just made that row, so wait for it to be listed. */
  const loadVersions = useCallback(
    async (minRev?: number) => {
      const request = ++listRequest.current;
      const live = () => request === listRequest.current;
      // A refresh keeps the list on screen, so focus inside it survives.
      if (!hasListed.current) setLoading(true);
      try {
        const target = minRev ?? currentRevRef.current;
        const result = await listVersionsSettled(
          () => apiClient.drafts.listVersions({ sessionId }),
          async (rows) =>
            target === undefined ||
            (rows[0]?.rev ?? -1) >= target ||
            (minRev === undefined && (await holdsSavedText(rows[0]))),
          live,
          (rows) => {
            hasListed.current = true;
            setVersions(rows);
            setLoading(false);
          }
        );
        if (!live()) return;
        hasListed.current = true;
        setVersions(result);
        setError(null);
      } catch (err) {
        console.error("Could not load version history:", err);
        if (live()) setError("Version history could not be loaded.");
      } finally {
        if (live()) setLoading(false);
      }
    },
    [apiClient, sessionId, holdsSavedText]
  );

  useEffect(() => {
    if (!isOpen) {
      listRequest.current += 1;
      openRequest.current += 1;
      hasListed.current = false;
      return;
    }
    setSelected(null);
    setScopeSection(null);
    setFocusedIndex(0);
    setNotice("");
    setError(null);
    loadVersions();
  }, [isOpen, loadVersions]);

  useEffect(
    () => () => {
      listRequest.current += 1;
      openRequest.current += 1;
    },
    []
  );

  // After a write that leaves no row of its own (a step change), the newest row still is the current text.
  useEffect(() => {
    let cancelled = false;
    const newest = versions[0];
    if (!newest || currentRev === undefined || newest.rev > currentRev) {
      setCurrentRowRev(undefined);
    } else if (newest.rev === currentRev) {
      setCurrentRowRev(newest.rev);
    } else {
      setCurrentRowRev(undefined);
      void holdsSavedText(newest).then((same) => {
        if (!cancelled && same) setCurrentRowRev(newest.rev);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [versions, currentRev, savedSections, holdsSavedText]);

  useEffect(() => {
    if (!selected || detailLoading || !focusDetail.current) return;
    focusDetail.current = false;
    detailTitleRef.current?.focus();
  }, [selected, detailLoading]);

  const readVersion = useCallback(
    (detail: DraftVersionDetail | null) =>
      resolveApplicationSections(sections, detail?.content?.sections, detail?.content?.section_order),
    [sections]
  );

  const nameOf = (key: string, known: ApplicationSection[] = sections) => {
    const id = toSectionId(key, known) ?? key;
    return known.find((s) => s.id === id)?.name ?? key;
  };

  const defaultScope = (detail: DraftVersionDetail): string | null => {
    const version = readVersion(detail);
    const text = version.answers;
    const changed = (detail.changed_sections || [])
      .map((key) => toSectionId(key, version.sections) ?? key)
      .filter((id) => text[id]);
    if (changed.length === 1) return changed[0];
    if (activeSectionId && text[activeSectionId]) return activeSectionId;
    return changed[0] ?? version.sections.find((s) => text[s.id])?.id ?? null;
  };

  const openVersion = async (version: DraftVersionMeta) => {
    if (version.oversize) return;
    const request = ++openRequest.current;
    setDetailLoading(true);
    try {
      const detail = await apiClient.drafts.getVersion({ sessionId, rev: version.rev });
      if (request !== openRequest.current) return;
      setSelected(detail);
      setScopeSection(defaultScope(detail));
      setLabelDraft(detail.label || "");
      setError(null);
      // The detail opens below a long list, so focus goes to it rather than staying on the row.
      focusDetail.current = true;
    } catch (err) {
      console.error("Could not load that version:", err);
      if (request === openRequest.current) setError("That version could not be opened.");
    } finally {
      if (request === openRequest.current) setDetailLoading(false);
    }
  };

  const handleRowKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = event.key === "ArrowDown"
      ? Math.min(index + 1, versions.length - 1)
      : Math.max(index - 1, 0);
    setFocusedIndex(next);
    rowRefs.current[next]?.focus();
  };

  const handleRestore = async () => {
    if (!selected || !restoreScope || restoring) return;
    const scope = restoreScope;
    const restoredName = scopeName;
    setRestoring(true);
    setNotice("");
    setError(null);
    try {
      let expectedRev: number | undefined;
      try {
        expectedRev = prepareRestore ? await prepareRestore() : currentRev;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Your latest changes could not be saved, so nothing was restored.");
        return;
      }
      const result = await apiClient.drafts.restoreVersion({
        sessionId,
        rev: selected.rev,
        sectionsOnly: scope === "section" && scopeSection ? [scopeSection] : undefined,
        expectedRev,
      });
      await onRestored(result.restoredSections);
      setSelected(null);
      setNotice(scope === "section" ? `Restored "${restoredName}".` : "Application restored.");
      // The new row can take a few seconds to be written; the dialog shouldn't wait for it.
      void loadVersions(result.rev);
    } catch (err) {
      console.error("Restore failed:", err);
      if (err instanceof DraftConflictError) {
        await Promise.resolve(onRestored([])).catch((): void => undefined);
        setSelected(null);
        setError(CONFLICT_ON_RESTORE);
        await loadVersions();
        return;
      }
      // The server explains refusals precisely (empty version, missing section);
      // a generic message here would hide the reason.
      setError(err instanceof Error ? err.message : "That version could not be restored.");
    } finally {
      setRestoring(false);
      setRestoreScope(null);
    }
  };

  const handleLabel = async () => {
    if (!selected) return;
    setNotice("");
    setError(null);
    try {
      await apiClient.drafts.labelVersion({
        sessionId,
        rev: selected.rev,
        label: labelDraft.trim() || undefined,
      });
      setSelected({ ...selected, label: labelDraft.trim() || undefined });
      setNotice(labelDraft.trim() ? "Label saved." : "Label removed.");
      await loadVersions();
    } catch (err) {
      console.error("Could not label that version:", err);
      setError("The label could not be saved.");
    }
  };

  if (!isOpen) return null;

  const snapshot = selected ? readVersion(selected) : null;
  const snapshotSections = snapshot?.answers ?? {};
  const scopeName = scopeSection ? nameOf(scopeSection, snapshot?.sections) : "";
  const previousText = scopeSection ? snapshotSections[scopeSection] ?? "" : "";
  const currentText = scopeSection ? currentSections?.[scopeSection] ?? "" : "";

  const versionHasText = Object.values(snapshotSections).some(Boolean);
  const draftHasText = Object.values(currentSections || {}).some(Boolean);
  const restorableSections = (snapshot?.sections ?? []).filter((s) => snapshotSections[s.id]);
  const canRestoreSection = Boolean(scopeSection && snapshotSections[scopeSection]);
  // Blocked rather than merely warned about: this snapshot predates the draft's text.
  const wouldEraseDraft = draftHasText && !versionHasText;
  const isCurrent = selected != null && selected.rev === currentRowRev;

  return (
    <>
      {/* app.scss turns pointer events off for everything aria-hidden. */}
      <div className="vh-scrim" onClick={onClose} aria-hidden="true" style={{ pointerEvents: "auto" }} />
      <div
        ref={containerRef}
        className="vh-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="vh-title"
      >
        <div className="vh-header">
          <h2 id="vh-title" className="vh-title">Version history</h2>
          <button type="button" className="vh-close" onClick={onClose} aria-label="Close version history">
            <LuX size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="vh-body">
          {error && <p role="alert" className="vh-error">{error}</p>}
          <p role="status" className="visually-hidden">{notice}</p>

          <LiveStatus>{loading && <p className="vh-status">Loading versions...</p>}</LiveStatus>
          {loading ? null : versions.length === 0 ? (
            <p className="vh-status">
              No earlier versions yet. One is kept automatically whenever your application changes.
            </p>
          ) : (
            <>
            <p id="vh-list-help" className="visually-hidden">
              Use the up and down arrow keys to move between versions, and Enter to view one.
            </p>
            <ul className="vh-list" aria-label={`${versions.length} versions`} aria-describedby="vh-list-help">
              {versions.map((version, index) => {
                const delta = (version.total_word_count ?? 0) - currentTotal;
                const badgeLabel =
                  version.rev === currentRowRev
                    ? "Current version"
                    : SOURCE_LABELS[version.source || ""] || "Earlier version";
                return (
                  <li key={version.rev}>
                    <button
                      type="button"
                      ref={(el) => { rowRefs.current[index] = el; }}
                      tabIndex={index === focusedIndex ? 0 : -1}
                      onFocus={() => setFocusedIndex(index)}
                      onKeyDown={(e) => handleRowKeyDown(e, index)}
                      onClick={() => openVersion(version)}
                      // Not disabled: a disabled row could hold the roving tab stop and trap the arrow keys.
                      aria-disabled={version.oversize || undefined}
                      aria-current={selected?.rev === version.rev}
                      className={`vh-row${selected?.rev === version.rev ? " vh-row--active" : ""}`}
                    >
                      <span className="vh-row-time">
                        {DateTime.fromISO(version.created_at).toRelative() || version.created_at}
                      </span>
                      <span className={`gw-tag vh-badge vh-badge--${badgeVariant(badgeLabel)}`}>
                        {badgeLabel}
                      </span>
                      {version.label && (
                        <span className="vh-label">
                          <LuTag size={12} aria-hidden="true" /> {version.label}
                        </span>
                      )}
                      <span className="vh-row-meta">
                        {(version.changed_sections || []).length > 0
                          ? `Changed: ${(version.changed_sections || []).map((key) => nameOf(key)).join(", ")}`
                          : emptyChangeNote(version.source)}
                      </span>
                      <span className="vh-row-meta">
                        {version.oversize
                          ? "Too large to store — cannot be restored"
                          : (version.total_word_count ?? 0) === 0
                            ? "No text in this version"
                            : delta === 0
                              ? "Same length as now"
                              : `${Math.abs(delta)} ${Math.abs(delta) === 1 ? "word" : "words"} ${
                                  delta > 0 ? "more" : "fewer"
                                } than now`}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            </>
          )}

          <LiveStatus>{detailLoading && <p className="vh-status">Loading that version...</p>}</LiveStatus>

          {selected && !detailLoading && (
            <div className="vh-detail">
              <h3 className="vh-detail-title" ref={detailTitleRef} tabIndex={-1}>
                {DateTime.fromISO(selected.created_at).toLocaleString(DateTime.DATETIME_MED)}
              </h3>

              {restorableSections.length > 1 && (
                <div className="vh-scope-row">
                  <label htmlFor="vh-scope-select">Section to compare and restore</label>
                  <select className="gw-input"
                    id="vh-scope-select"
                    value={scopeSection ?? ""}
                    onChange={(e) => setScopeSection(e.target.value || null)}
                  >
                    {restorableSections.map((section) => (
                      <option key={section.id} value={section.id}>{section.name}</option>
                    ))}
                  </select>
                </div>
              )}

              {scopeSection ? (
                <VersionDiff previous={previousText} current={currentText} label={scopeName} />
              ) : (
                <p className="vh-status">This version has no saved section text to compare.</p>
              )}

              <div className="vh-label-row">
                <label htmlFor="vh-label-input">Label this version</label>
                <input className="gw-input"
                  id="vh-label-input"
                  type="text"
                  maxLength={120}
                  value={labelDraft}
                  onChange={(e) => setLabelDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    void handleLabel();
                  }}
                  placeholder="e.g. Before budget rewrite"
                />
                <button type="button" className="gw-btn gw-btn--secondary vh-btn" onClick={handleLabel}>Save label</button>
              </div>

              {isCurrent && (
                <p className="vh-status">This is your application as it stands now, so there is nothing to restore.</p>
              )}
            </div>
          )}
        </div>

        {selected && !detailLoading && !isCurrent && (
          <div className="vh-footer">
            {!versionHasText && (
              <p className="vh-status">
                This version was saved before any section text existed.
                {draftHasText ? " Restoring it would erase your sections, so it is disabled." : ""}
              </p>
            )}
            {versionHasText && scopeSection && !canRestoreSection && (
              <p className="vh-status">
                This version has no saved text for &quot;{scopeName}&quot;. You can still
                restore the sections it does contain.
              </p>
            )}
            {canRestoreSection && (
              <p className="vh-status">Section in scope: &quot;{scopeName}&quot;</p>
            )}

            <div className="vh-actions">
              {scopeSection && (
                <button
                  type="button"
                  className="gw-btn gw-btn--primary vh-btn vh-btn--primary"
                  onClick={() => setRestoreScope("section")}
                  disabled={!canRestoreSection}
                >
                  Restore this section only
                </button>
              )}
              <button
                type="button"
                className="gw-btn gw-btn--secondary vh-btn"
                onClick={() => setRestoreScope("all")}
                disabled={wouldEraseDraft}
              >
                Restore whole application
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmationModal
        isOpen={restoreScope !== null}
        onClose={() => setRestoreScope(null)}
        onConfirm={handleRestore}
        confirming={restoring}
        title={restoreScope === "section" ? "Restore this section" : "Restore whole application"}
        confirmLabel="Restore"
        message={
          restoreScope === "section"
            ? `This replaces your current "${scopeName}" text with the version you are viewing. Other sections are left alone.`
            : "This replaces every section, plus your project basics and questionnaire answers, with the version you are viewing."
        }
        warning="Your current text is already kept as a version, so this can be undone."
      />
    </>
  );
};

export default VersionHistoryPanel;
