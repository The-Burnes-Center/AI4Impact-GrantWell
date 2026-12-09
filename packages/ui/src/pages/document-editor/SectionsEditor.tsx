import React, { Suspense, lazy, useState, useEffect, useCallback, useRef } from "react";
import { useApiClient } from "../../hooks/use-api-client";
import { getCurrentUser } from "aws-amplify/auth";
import { LuSave, LuChevronLeft, LuChevronRight, LuHistory } from "react-icons/lu";
import SectionsSidebar from "./components/SectionsSidebar";
import AddSectionForm from "./components/AddSectionForm";
import { useNotifications } from "../../components/notifications/NotificationManager";
import AutoSaveIndicator from "../../components/ui/AutoSaveIndicator";
import StepBand from "../../components/ui/StepBand";
import VersionHistoryPanel from "../../components/document-editor/VersionHistoryPanel";
import AiTextNote from "../../components/document-editor/AiTextNote";
import { AI_TEXT_NOTE, AI_TEXT_SWITCH_FAILED } from "../../components/document-editor/ai-text-note-copy";
import ConfirmationModal from "../../components/common/ConfirmationModal";
import { readDraftCache, resolveQuestionnaire, writeDraftCache } from "../../common/helpers/document-editor-utils";
import {
  grantSections,
  keyedById,
  newCustomSectionId,
  resolveApplicationSections,
  sectionOrderOf,
  toSectionId,
  type ApplicationSection,
} from "../../common/helpers/application-sections";
import type { AiSwap, DocumentDraft, DraftJobStatus, SectionTrim } from "../../common/api-client/drafts-client";
import type { useDraftSave } from "../../hooks/use-draft-save";
import { DailyLimitError } from "../../common/api-client/daily-limit";
import { AiTextChangedError, DraftConflictError, InputTooLongError, jobNoMaterialError, NoMaterialError } from "../../common/api-client/drafts-client";
import { GrantInReviewError } from "../../common/api-client/grant-in-review";
import { CONFLICT_ON_SWAP, UNSAVED_BEFORE_RESTORE } from "../../common/helpers/draft-versions";
import { SKIP_REASON_TEXT } from "../../common/helpers/user-documents";
import { LiveStatus } from "../../components/common/LiveStatus";
import type { SectionRichTextEditorHandle } from "../../components/document-editor/rich-text/SectionRichTextEditor";
import "../../styles/document-editor.css";

interface SectionEditorProps {
  onContinue: () => void;
  /** Leaves for the previous step (Additional information) from the first section. */
  onBack?: () => void;
  selectedNofo: string | null;
  sessionId: string;
  activeJobId?: string;
  isGenerating?: boolean;
  draftSave: ReturnType<typeof useDraftSave>;
}

const SectionRichTextEditor = lazy(() => import("../../components/document-editor/rich-text/SectionRichTextEditor"));

/** Share of the per-application storage limit at which the editor starts warning. */
const STORAGE_WARNING_SHARE = 0.75;

const SectionEditor: React.FC<SectionEditorProps> = ({
  onContinue,
  onBack,
  selectedNofo,
  sessionId,
  activeJobId,
  isGenerating: initialIsGenerating,
  draftSave,
}) => {
  const [activeSection, setActiveSection] = useState(0);
  const [editorContent, setEditorContent] = useState("");
  const [sections, setSections] = useState<ApplicationSection[]>([]);
  const [sectionAnswers, setSectionAnswers] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [generating, setGenerating] = useState(!!activeJobId && !!initialIsGenerating);
  const [failedSections, setFailedSections] = useState<string[]>([]);
  const [skippedDocuments, setSkippedDocuments] = useState<{ name: string; reason: string }[]>([]);
  /** Sections the AI left empty, with what to fill in, and those it shortened to fit a limit. */
  const [sectionsSkipped, setSectionsSkipped] = useState<Record<string, string>>({});
  const [sectionsTrimmed, setSectionsTrimmed] = useState<Record<string, SectionTrim>>({});
  const [completedSectionCount, setCompletedSectionCount] = useState(0);
  const [generationTotal, setGenerationTotal] = useState<number | undefined>(undefined);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [savingVersion, setSavingVersion] = useState(false);
  const [versionLabel, setVersionLabel] = useState("");
  const [labelPromptOpen, setLabelPromptOpen] = useState(false);
  const [aiSwap, setAiSwap] = useState<AiSwap>({});
  /** Sections typed in since the server's state was last taken in; their AI swap no longer applies. */
  const [editedSinceBaseline, setEditedSinceBaseline] = useState<ReadonlySet<string>>(new Set());
  const [swapping, setSwapping] = useState(false);
  const [swapError, setSwapError] = useState("");
  const [swapAnnouncement, setSwapAnnouncement] = useState("");
  const focusTitleAfterDialog = useRef(false);
  /** While the grant is in review, the ids of its own sections, whose guidance is hidden. */
  const [heldSectionIds, setHeldSectionIds] = useState<ReadonlySet<string> | null>(null);
  const apiClient = useApiClient();
  const { addNotification } = useNotifications();
  const {
    saveFields,
    flush,
    saveStatus,
    retry,
    storageUse,
    replaceFromServer,
    isSectionDirty,
    subscribe,
    getServerDraft,
    setBaseline,
  } = draftSave;

  // Read by the generation poll below; kept in refs so typing (which changes
  // sectionAnswers/editorContent) cannot tear down and restart the interval.
  const editorAreaRef = useRef<HTMLDivElement>(null);
  const sectionTitleRef = useRef<HTMLHeadingElement>(null);
  const textEditorRef = useRef<SectionRichTextEditorHandle>(null);
  const previousSectionRef = useRef(activeSection);
  const sectionsRef = useRef(sections);
  const grantSectionsRef = useRef<ApplicationSection[]>([]);
  const sectionAnswersRef = useRef(sectionAnswers);
  const generatingRef = useRef(generating);
  const activeSectionRef = useRef(activeSection);

  useEffect(() => {
    sectionsRef.current = sections;
    sectionAnswersRef.current = sectionAnswers;
    generatingRef.current = generating;
    activeSectionRef.current = activeSection;
  }, [sections, sectionAnswers, generating, activeSection]);

  /** Show a new section list, keeping the open section by id rather than by position. */
  const showSections = useCallback((list: ApplicationSection[], answers: Record<string, string>) => {
    const openId = sectionsRef.current[activeSectionRef.current]?.id;
    let index = openId ? list.findIndex((section) => section.id === openId) : activeSectionRef.current;
    if (index === -1) {
      index = Math.max(0, Math.min(activeSectionRef.current, list.length - 1));
      focusTitleAfterDialog.current = true;
    } else {
      // The same section moving position is not a section change, so focus stays put.
      previousSectionRef.current = index;
    }
    sectionsRef.current = list;
    sectionAnswersRef.current = answers;
    activeSectionRef.current = index;
    setSections(list);
    setSectionAnswers(answers);
    setActiveSection(index);
  }, []);

  const takeServerState = useCallback((draft: DocumentDraft | null) => {
    setAiSwap(draft?.aiSwap ?? {});
    setEditedSinceBaseline(new Set());
  }, []);

  const saveSections = useCallback(
    (
      answers: Record<string, string>,
      list: ApplicationSection[],
      options: Parameters<typeof saveFields>[1]
    ) =>
      saveFields(
        { sections: answers, sectionOrder: sectionOrderOf(list), status: "editing_sections" },
        options
      ),
    [saveFields]
  );

  const loadGrantSections = useCallback(async () => {
    if (!selectedNofo) return [];
    try {
      const result = await apiClient.landingPage.getNOFOSummary(selectedNofo, { forApplication: true });
      const inReview = result?.inReview === true;
      const list = grantSections(result?.data?.ProjectNarrativeSections);
      setHeldSectionIds(inReview ? new Set(list.map((section) => section.id)) : null);
      return inReview ? list.map((section) => ({ ...section, description: "" })) : list;
    } catch (error) {
      console.error("Error loading the grant's narrative sections:", error);
      return [];
    }
  }, [apiClient, selectedNofo]);

  // Sections come from the grant; text comes from the application, which may
  // still be keyed by section name and is converted the first time it opens.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const grant = await loadGrantSections();
      let draft = null;
      try {
        if (sessionId) {
          const username = (await getCurrentUser()).username;
          draft = await apiClient.drafts.getDraft({ sessionId, userId: username });
        }
      } catch (error) {
        console.error("Error loading draft sections from API:", error);
      }
      if (cancelled) return;

      grantSectionsRef.current = grant;
      if (draft && !getServerDraft()) setBaseline(draft);
      const resolved = resolveApplicationSections(grant, draft?.sections, draft?.sectionOrder);
      const answers = { ...resolved.answers };
      let unsaved: string[] = [];
      if (!generatingRef.current) {
        // The cache holds only sections whose save had not been confirmed at exit.
        const cached = keyedById(readDraftCache<Record<string, string>>(sessionId, "sections"), resolved.sections);
        unsaved = Object.keys(cached).filter((id) => cached[id] !== answers[id]);
        Object.assign(answers, cached);
      }
      setSections(resolved.sections);
      setSectionAnswers(answers);
      setAiSwap(draft?.aiSwap ?? {});
      setEditedSinceBaseline(new Set(unsaved));
      setSectionsSkipped(draft?.sectionsSkipped ?? {});
      setSectionsTrimmed(draft?.sectionsTrimmed ?? {});
      const requested = readDraftCache<string>(sessionId, "openSection");
      if (requested) {
        writeDraftCache(sessionId, "openSection", null);
        const index = resolved.sections.findIndex((section) => section.id === requested);
        if (index > 0) setActiveSection(index);
      }
      setLoaded(true);

      if (draft && !draft.sectionOrder && !generatingRef.current) {
        saveSections(answers, resolved.sections, { source: "manual", immediate: true }).catch((error) =>
          console.error("Error saving the converted application:", error)
        );
      } else if (unsaved.length > 0) {
        void saveSections(answers, resolved.sections, { changedSections: unsaved, source: "autosave" });
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [apiClient, sessionId, loadGrantSections, saveSections, getServerDraft, setBaseline]);

  /** After a run, the server's merge is the truth: it keeps text saved while the run was going. */
  const finishGeneration = useCallback(
    async (job: Pick<DraftJobStatus, "sections" | "failedSections">) => {
      try {
        const username = (await getCurrentUser()).username;
        const draft = await apiClient.drafts.getDraft({ sessionId, userId: username });
        const resolved = resolveApplicationSections(
          grantSectionsRef.current,
          draft?.sections,
          draft?.sectionOrder
        );
        const answers = { ...resolved.answers };
        const generated = keyedById(job.sections, resolved.sections);
        const missing = Object.keys(generated).filter((id) => !(answers[id] ?? "").trim());
        for (const id of missing) answers[id] = generated[id];

        if (draft) replaceFromServer(draft);
        takeServerState(draft);
        showSections(resolved.sections, answers);
        setSectionsSkipped(draft?.sectionsSkipped ?? {});
        setSectionsTrimmed(draft?.sectionsTrimmed ?? {});
        setFailedSections(
          (job.failedSections || [])
            .map((key) => toSectionId(key, resolved.sections) ?? key)
        );
        if (missing.length > 0) {
          await saveSections(answers, resolved.sections, {
            changedSections: missing,
            source: "ai_generated",
            immediate: true,
          });
        }
      } catch (error) {
        console.error("Error loading the finished application:", error);
      } finally {
        setGenerating(false);
        setGenerationTotal(undefined);
      }
    },
    [apiClient, sessionId, replaceFromServer, takeServerState, showSections, saveSections]
  );

  // Another tab's text, taken in by a merged save, replaces only sections this tab has not touched since.
  useEffect(
    () =>
      subscribe(({ reason, draft }) => {
        if (reason !== "merged" || generatingRef.current) return;
        const resolved = resolveApplicationSections(grantSectionsRef.current, draft.sections, draft.sectionOrder);
        const answers = { ...resolved.answers };
        for (const id of Object.keys(sectionAnswersRef.current)) {
          if (isSectionDirty(id) || !(id in answers)) answers[id] = sectionAnswersRef.current[id];
        }
        showSections(resolved.sections, answers);
        setAiSwap(draft.aiSwap ?? {});
      }),
    [subscribe, isSectionDirty, showSections]
  );

  // ── Live polling when generation is in progress ───────────────────
  useEffect(() => {
    if (!activeJobId || !generating) return;

    let finished = false;
    const interval = setInterval(async () => {
      if (finished) return;
      try {
        const jobStatus: DraftJobStatus = await apiClient.drafts.pollDraftJob(activeJobId);
        if (jobStatus.skippedDocuments?.length) setSkippedDocuments(jobStatus.skippedDocuments);
        if (jobStatus.sectionsSkipped) setSectionsSkipped(keyedById(jobStatus.sectionsSkipped, sectionsRef.current));
        if (typeof jobStatus.totalSections === "number") setGenerationTotal(jobStatus.totalSections);

        // Shown as it arrives; the editor is read-only, so nothing here is saved.
        if (jobStatus.sections) {
          const arrived = keyedById(jobStatus.sections, sectionsRef.current);
          setSectionAnswers((prev) => ({ ...prev, ...arrived }));
        }
        if (typeof jobStatus.completedSectionCount === "number") {
          setCompletedSectionCount((prev) => Math.max(prev, jobStatus.completedSectionCount!));
        }

        if (jobStatus.status === "completed" || jobStatus.status === "partial" || jobStatus.status === "error") {
          finished = true;
          clearInterval(interval);
          const nothingToWrite = jobNoMaterialError(jobStatus);
          if (nothingToWrite) addNotification("error", nothingToWrite.message);
          await finishGeneration(jobStatus);
        }
      } catch (err) {
        console.error("Error polling draft job:", err);
        // Continue polling on transient errors
      }
    }, 2000);

    return () => clearInterval(interval);
  }, [activeJobId, generating, apiClient, finishGeneration, addNotification]);

  useEffect(() => {
    if (previousSectionRef.current === activeSection) return;
    previousSectionRef.current = activeSection;
    const area = editorAreaRef.current;
    if (area) {
      area.scrollTop = 0;
      if (area.scrollHeight <= area.clientHeight) area.scrollIntoView({ block: "start" });
    }
    sectionTitleRef.current?.focus({ preventScroll: true });
  }, [activeSection]);

  // Update editor content when active section changes
  useEffect(() => {
    const section = sections[activeSection];
    if (section) setEditorContent(sectionAnswers[section.id] || "");
  }, [activeSection, sections, sectionAnswers]);

  // Review Application flags the sections that were never opened; nothing else records it.
  useEffect(() => {
    const section = sections[activeSection];
    if (!section || !sessionId) return;
    const seen = readDraftCache<string[]>(sessionId, "sectionsViewed") || [];
    if (seen.includes(section.id)) return;
    writeDraftCache(sessionId, "sectionsViewed", [...seen, section.id]);
  }, [activeSection, sections, sessionId]);

  const handleEditorChange = (value: string) => {
    // The swap's reply replaces the draft and drops pending saves, so nothing typed meanwhile would survive.
    if (generating || swapping) return;
    setEditorContent(value);

    const section = sections[activeSection];
    if (!section) return;

    // Not in a state updater: editor changes arrive outside React events, where an updater runs during render.
    const updated = { ...sectionAnswersRef.current, [section.id]: value };
    sectionAnswersRef.current = updated;
    setSectionAnswers(updated);
    setEditedSinceBaseline((edited) => (edited.has(section.id) ? edited : new Set(edited).add(section.id)));
    setSwapAnnouncement("");
    setSwapError("");
    saveSections(updated, sectionsRef.current, { changedSections: [section.id], source: "autosave" });
  };

  const commitActiveSection = useCallback(async () => {
    const section = sections[activeSection];
    if (!section || generating) return;
    if (sectionAnswersRef.current[section.id] === editorContent) {
      await flush().catch((): void => undefined);
      return;
    }
    const updated = { ...sectionAnswersRef.current, [section.id]: editorContent };
    sectionAnswersRef.current = updated;
    setSectionAnswers(updated);
    await saveSections(updated, sections, {
      changedSections: [section.id],
      source: "manual",
      immediate: true,
    });
  }, [sections, activeSection, editorContent, saveSections, generating, flush]);

  /** Store the open section's text before anything replaces it; rejects if that save fails. */
  const commitAndFlush = useCallback(async () => {
    await commitActiveSection();
    try {
      await flush();
    } catch (error) {
      console.error("Save before restore failed:", error);
      throw new Error(UNSAVED_BEFORE_RESTORE);
    }
  }, [commitActiveSection, flush]);

  const handleAddSection = useCallback(
    (name: string) => {
      if (generating) return;
      const id = newCustomSectionId(name, sections);
      const updated = [...sections, { id, name, description: "", custom: true }];
      const answers = { ...sectionAnswers, [id]: "" };
      setSections(updated);
      setSectionAnswers(answers);
      setActiveSection(updated.length - 1);
      // Focus the new section's title (the empty-state form that had focus is gone after the first one).
      requestAnimationFrame(() => sectionTitleRef.current?.focus());
      saveSections(answers, updated, { changedSections: [id], source: "manual", immediate: true }).catch(
        (error) => console.error("Error saving the new section:", error)
      );
    },
    [generating, sections, sectionAnswers, saveSections]
  );

  const handleSaveVersion = async () => {
    if (savingVersion) return;
    setSavingVersion(true);
    try {
      await commitAndFlush();
      await apiClient.drafts.createVersion({
        sessionId,
        label: versionLabel.trim() || undefined,
      });
      setVersionLabel("");
      setLabelPromptOpen(false);
      addNotification("success", "Version saved.");
    } catch (error) {
      console.error("Error saving version:", error);
      // Closed so the alert is not hidden behind the modal; the label is kept for a retry.
      setLabelPromptOpen(false);
      addNotification("error", "The version could not be saved. Please try again.");
    } finally {
      setSavingVersion(false);
    }
  };

  const handleSaveAndContinue = async () => {
    try {
      await commitActiveSection();
    } catch (error) {
      console.error("Error saving before continue:", error);
    }

    if (activeSection < sections.length - 1) {
      setActiveSection(activeSection + 1);
    } else {
      onContinue();
    }
  };

  const handleBackToPreviousStep = async () => {
    try {
      await commitActiveSection();
    } catch (error) {
      console.error("Error saving before going back:", error);
    }
    onBack?.();
  };

  const handleRetryFailedSections = useCallback(async () => {
    if (!selectedNofo || failedSections.length === 0) return;
    const retrying = failedSections;

    try {
      setGenerating(true);
      setFailedSections([]);
      // The Retry button goes away with the failure notice; keep focus on the section being written.
      requestAnimationFrame(() => sectionTitleRef.current?.focus());
      setCompletedSectionCount(0);
      setGenerationTotal(retrying.length);

      const username = (await getCurrentUser()).username;
      const currentDraft = await apiClient.drafts.getDraft({ sessionId, userId: username });
      if (!currentDraft) throw new Error("No draft found");

      const { answers: questionnaireAnswers, questions } = await resolveQuestionnaire(
        () => apiClient.landingPage.getNOFOQuestions(selectedNofo),
        currentDraft.questionnaire,
      );

      const result = await apiClient.drafts.generateDraft({
        query: "Generate all sections for the grant application",
        documentIdentifier: selectedNofo,
        projectBasics: currentDraft.projectBasics || {},
        questionnaire: currentDraft.questionnaire || {},
        questionnaireAnswers,
        questions,
        additionalInfo: currentDraft.additionalInfo || "",
        sessionId,
        sectionIds: retrying,
        documentKeys: currentDraft.documentKeys,
        onJobUpdate: (jobStatus: DraftJobStatus) => {
          if (jobStatus.sections) {
            const arrived = keyedById(jobStatus.sections, sectionsRef.current);
            setSectionAnswers((prev) => ({ ...prev, ...arrived }));
          }
          if (typeof jobStatus.completedSectionCount === "number") {
            setCompletedSectionCount(jobStatus.completedSectionCount);
          }
        },
      });

      let final: Pick<DraftJobStatus, "sections" | "failedSections"> = { sections: result.sections };
      try {
        const job = await apiClient.drafts.pollDraftJob(result.jobId);
        if (job.skippedDocuments?.length) setSkippedDocuments(job.skippedDocuments);
        final = job;
      } catch (error) {
        console.warn("Could not read the finished job:", error);
      }
      await finishGeneration(final);
    } catch (error) {
      console.error("Error retrying failed sections:", error);
      setFailedSections(retrying);
      setGenerating(false);
      setGenerationTotal(undefined);
      if (
        error instanceof DailyLimitError ||
        error instanceof InputTooLongError ||
        error instanceof GrantInReviewError ||
        error instanceof NoMaterialError
      ) {
        addNotification("error", error.message);
      }
    }
  }, [selectedNofo, failedSections, sessionId, apiClient, finishGeneration, addNotification]);

  /** After a restore the server's draft is the truth for every step, not just the sections. */
  const reloadAfterRestore = useCallback(
    async (restoredSections?: string[]) => {
      const username = (await getCurrentUser()).username;
      const draft = await apiClient.drafts.getDraft({ sessionId, userId: username });
      if (!draft) return null;
      replaceFromServer(draft);
      takeServerState(draft);
      const resolved = resolveApplicationSections(grantSectionsRef.current, draft.sections, draft.sectionOrder);
      showSections(resolved.sections, resolved.answers);
      const restored = new Set(
        (restoredSections ?? resolved.sections.map((section) => section.id)).map(
          (key) => toSectionId(key, resolved.sections) ?? key
        )
      );
      const keep = <T,>(notes: Record<string, T> | undefined) =>
        Object.fromEntries(Object.entries(keyedById(notes, resolved.sections)).filter(([id]) => !restored.has(id)));
      setSectionsSkipped(keep(draft.sectionsSkipped));
      setSectionsTrimmed(keep(draft.sectionsTrimmed));
      setFailedSections((failed) => failed.filter((id) => !restored.has(id)));
      return draft;
    },
    [apiClient, sessionId, replaceFromServer, takeServerState, showSections]
  );

  const activeId = sections[activeSection]?.id;

  useEffect(() => {
    setSwapAnnouncement("");
    setSwapError("");
  }, [activeId]);

  // A restore that removed the open section moved to a neighbour; its title takes focus once no dialog covers it.
  useEffect(() => {
    if (historyOpen || !focusTitleAfterDialog.current) return;
    focusTitleAfterDialog.current = false;
    sectionTitleRef.current?.focus();
  }, [historyOpen, sections]);

  const handleSwapAiText = async () => {
    const section = sections[activeSection];
    if (!section || swapping || generating) return;
    setSwapping(true);
    setSwapError("");
    setSwapAnnouncement("");
    try {
      await commitAndFlush();
      const result = await apiClient.drafts.swapAiText({
        sessionId,
        sectionId: section.id,
        expectedRev: getServerDraft()?.rev,
      });
      replaceFromServer(result.draft);
      takeServerState(result.draft);
      const resolved = resolveApplicationSections(
        grantSectionsRef.current,
        result.draft.sections,
        result.draft.sectionOrder
      );
      showSections(resolved.sections, resolved.answers);
      const now = result.aiSwap[section.id];
      if (now) setSwapAnnouncement(AI_TEXT_NOTE[now].announce);
      // The note, and the button that had focus, go away when the server keeps nothing to swap back to.
      else requestAnimationFrame(() => textEditorRef.current?.focus());
    } catch (error) {
      console.error("Error switching the AI text:", error);
      if (error instanceof AiTextChangedError) {
        setAiSwap((swap) => {
          const rest = { ...swap };
          delete rest[section.id];
          return rest;
        });
        await reloadAfterRestore([]).catch((): null => null);
      } else if (error instanceof DraftConflictError) {
        await reloadAfterRestore([]).catch((): null => null);
        setSwapError(CONFLICT_ON_SWAP);
      } else {
        setSwapError(AI_TEXT_SWITCH_FAILED);
      }
    } finally {
      setSwapping(false);
    }
  };

  const prepareRestore = useCallback(async () => {
    await commitAndFlush();
    return getServerDraft()?.rev;
  }, [commitAndFlush, getServerDraft]);

  const handleRestored = useCallback(
    async (restoredSections?: string[]) => {
      await reloadAfterRestore(restoredSections);
    },
    [reloadAfterRestore]
  );

  const active = sections[activeSection];
  const activeSectionName = active?.name;
  const nearStorageLimit =
    !!storageUse && storageUse.limit > 0 && storageUse.bytes >= storageUse.limit * STORAGE_WARNING_SHARE;
  const failedNames = failedSections.map((id) => sections.find((s) => s.id === id)?.name ?? id);
  const activeText = active ? sectionAnswers[active.id] ?? "" : "";
  const swapShowing = active && !generating && !editedSinceBaseline.has(active.id) ? aiSwap[active.id] : undefined;
  const skipNote = active && !activeText.trim() ? sectionsSkipped[active.id] : undefined;
  const trim = active && activeText.trim() ? sectionsTrimmed[active.id] : undefined;
  const sectionNote = skipNote
    ? `${skipNote}.`
    : trim
      ? `Shortened to fit the ${trim.max.toLocaleString("en-US")}-${trim.unit === "words" ? "word" : "character"} limit.`
      : undefined;

  if (loaded && sections.length === 0 && !generating) {
    return (
      <div className="se-container">
        <div className="se-editor-area" ref={editorAreaRef}>
          <div className="se-editor-inner">
            <StepBand title="Section editor" />
            <div className="se-empty-state">
              <p>This grant doesn&apos;t list narrative sections. Add your own section to start writing.</p>
              <AddSectionForm onAdd={handleAddSection} startOpen />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="se-container">
      {/* Editor area - now on the left */}
      <div className="se-editor-area" ref={editorAreaRef}>
        <div className="se-editor-inner">
          <StepBand
            title="Section editor"
            actions={
              <AutoSaveIndicator
                status={saveStatus}
                variant="onPrimary"
                onRetry={() => {
                  // Without idleText the indicator unmounts once the save settles.
                  sectionTitleRef.current?.focus();
                  retry();
                }}
              />
            }
          />

          {/* Always mounted so the failure text lands as a mutation, and holding
              the message alone so the retry button is not read out as part of it. */}
          <div role="alert" className="visually-hidden">
            {failedSections.length > 0
              ? `${failedSections.length} section(s) failed to generate: ${failedNames.join(", ")}.`
              : ""}
          </div>

          {/* Partial failure banner */}
          {failedSections.length > 0 && (
            <div
              style={{
                background: 'var(--gw-color-warning-light)',
                padding: '12px 16px',
                borderRadius: 'var(--gw-radius-container)',
                marginBottom: '16px',
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                flexWrap: 'wrap',
                fontSize: '14px',
              }}
            >
              <strong>{failedSections.length} section(s) failed to generate:</strong>
              <span>{failedNames.join(", ")}</span>
              <button
                type="button"
                className="gw-btn gw-btn--secondary gw-btn--slim"
                onClick={handleRetryFailedSections}
              >
                Retry failed sections
              </button>
              <span style={{ color: 'var(--gw-color-text-secondary)' }}>or write them manually below.</span>
            </div>
          )}

          {/* Generating banner */}
          {generating && (
            <div style={{ marginBottom: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {/* Not a live region: the sidebar already announces the running count. */}
              <div
                style={{
                  background: 'var(--gw-color-primary-light)',
                  padding: '12px 16px',
                  borderRadius: 'var(--gw-radius-container)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  fontSize: '14px',
                  color: 'var(--gw-color-primary-hover)',
                }}
              >
                <div
                  aria-hidden
                  style={{
                    width: '16px',
                    height: '16px',
                    border: '2px solid var(--gw-color-primary)',
                    borderTopColor: 'transparent',
                    borderRadius: '50%',
                    animation: 'spin 1s linear infinite',
                    flexShrink: 0,
                  }}
                />
                Generating sections ({completedSectionCount}/{generationTotal ?? sections.length})...
              </div>
              <p id="se-lock-note" style={{ margin: 0, fontSize: '14px', color: 'var(--gw-color-primary-hover)' }}>
                Sections are read-only while they are being written. You can edit them when writing finishes.
              </p>
              <div className="gw-alert gw-alert--success">
                <span aria-hidden="true">&#10003;</span>
                <span>Your progress is automatically saved. You can leave and come back anytime.</span>
              </div>
            </div>
          )}

          <div className="se-section-header">
            <h3 className="se-section-title" id="se-section-title" ref={sectionTitleRef} tabIndex={-1}>
              {activeSectionName || "Section"}
            </h3>
            <div className="se-section-header-actions">
              <button
                type="button"
                className="gw-btn gw-btn--secondary gw-btn--slim se-header-btn"
                onClick={() => setHistoryOpen(true)}
                aria-haspopup="dialog"
                aria-expanded={historyOpen}
                disabled={generating}
              >
                <LuHistory size={16} aria-hidden="true" />
                Version history
              </button>
            </div>
          </div>

          {active && swapShowing && (
            <AiTextNote showing={swapShowing} busy={swapping} onSwitch={handleSwapAiText} />
          )}
          {/* Always mounted so each message lands as a change and is read out. */}
          <div role="alert">
            {swapError && <p className="gw-alert gw-alert--urgent se-storage-warning">{swapError}</p>}
          </div>
          <LiveStatus className="visually-hidden">{swapAnnouncement}</LiveStatus>

          <LiveStatus>
          {skippedDocuments.length > 0 && (
            <div className="gw-alert gw-alert--warning se-storage-warning">
              <p style={{ margin: 0 }}>
                The AI couldn&apos;t read {skippedDocuments.length === 1 ? "one of your selected documents" : `${skippedDocuments.length} of your selected documents`} for this draft:
              </p>
              <ul style={{ margin: "4px 0 0", paddingLeft: 20 }}>
                {skippedDocuments.map((d) => (
                  <li key={d.name}>
                    {d.name}: {SKIP_REASON_TEXT[d.reason] ?? "The AI couldn't read this file"}
                  </li>
                ))}
              </ul>
            </div>
          )}
          </LiveStatus>

          <LiveStatus>
          {nearStorageLimit && (
            <p className="gw-alert gw-alert--warning se-storage-warning">
              This application is close to its size limit. Shorten long sections or move background
              material into supporting documents.
            </p>
          )}
          </LiveStatus>

          {active && heldSectionIds?.has(active.id) ? (
            <div className="se-section-description">
              <p>This grant is being reviewed, so its section guidance is hidden for now.</p>
            </div>
          ) : (
            active?.description && (
              <div className="se-section-description">
                <p>{active.description}</p>
              </div>
            )
          )}

          {sectionNote && (
            <p id="se-section-note" className="gw-alert gw-alert--info se-storage-warning">
              {sectionNote}
            </p>
          )}

          {/* Editor */}
          <div className="se-editor-card">
            {generating && active && !sectionAnswers[active.id] && !sectionsSkipped[active.id] ? (
              <div className="se-skeleton-container">
                <div className="se-skeleton-label">
                  <div className="se-skeleton-spinner" />
                  Generating {active.name}...
                </div>
                <div className="se-skeleton-lines">
                  <div className="se-skeleton-line" style={{ width: '92%' }} />
                  <div className="se-skeleton-line" style={{ width: '100%' }} />
                  <div className="se-skeleton-line" style={{ width: '85%' }} />
                  <div className="se-skeleton-line" style={{ width: '96%' }} />
                  <div className="se-skeleton-line" style={{ width: '78%' }} />
                  <div className="se-skeleton-line" style={{ width: '100%' }} />
                  <div className="se-skeleton-line" style={{ width: '88%' }} />
                  <div className="se-skeleton-line" style={{ width: '45%' }} />
                </div>
              </div>
            ) : (
              <Suspense fallback={<div className="se-rich-text-loading" />}>
                <SectionRichTextEditor
                  key={active?.id}
                  ref={textEditorRef}
                  value={editorContent}
                  onChange={handleEditorChange}
                  readOnly={generating || swapping}
                  labelledBy="se-section-title"
                  describedBy={[generating && "se-lock-note", sectionNote && "se-section-note"].filter(Boolean).join(" ") || undefined}
                  placeholder={active ? `Start writing your ${active.name} here...` : undefined}
                />
              </Suspense>
            )}
          </div>

          {/* Content Suggestions and Completion Checklist sections - DISABLED */}

          <div className="se-actions-bar">
            <button
              id="save-button"
              className="gw-btn gw-btn--secondary se-save-btn"
              onClick={() => setLabelPromptOpen(true)}
              aria-haspopup="dialog"
              disabled={savingVersion || generating}
            >
              <LuSave size={18} className="se-icon--left" aria-hidden="true" />
              {savingVersion ? "Saving version..." : "Save version"}
            </button>

            <div className="se-nav-buttons">
              {activeSection > 0 ? (
                <button
                  className="gw-btn gw-btn--secondary se-prev-btn"
                  onClick={() => setActiveSection(activeSection - 1)}
                >
                  <LuChevronLeft size={18} className="se-icon--left" aria-hidden="true" />
                  Previous section
                </button>
              ) : (
                onBack && (
                  <button className="gw-btn gw-btn--secondary se-prev-btn" onClick={handleBackToPreviousStep}>
                    <LuChevronLeft size={18} className="se-icon--left" aria-hidden="true" />
                    Back to additional information
                  </button>
                )
              )}

              <button
                className="gw-btn gw-btn--primary se-next-btn"
                onClick={handleSaveAndContinue}
              >
                {activeSection < sections.length - 1
                  ? "Save section & continue"
                  : "Save section & review application"}
                <LuChevronRight size={18} className="se-icon--right" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Sections panel - now on the right */}
      <SectionsSidebar
        sections={sections}
        activeSection={activeSection}
        setActiveSection={setActiveSection}
        sectionAnswers={sectionAnswers}
        generating={generating}
        completedSectionCount={completedSectionCount}
        failedSections={failedSections}
        skippedSections={sectionsSkipped}
        generationTotal={generationTotal}
        onAddSection={handleAddSection}
      />

      <VersionHistoryPanel
        isOpen={historyOpen}
        onClose={() => setHistoryOpen(false)}
        sessionId={sessionId}
        sections={sections}
        activeSectionId={active?.id}
        currentSections={sectionAnswers}
        currentRev={getServerDraft()?.rev}
        savedSections={getServerDraft()?.sections}
        prepareRestore={prepareRestore}
        onRestored={handleRestored}
      />

      <ConfirmationModal
        isOpen={labelPromptOpen}
        onClose={() => {
          setVersionLabel("");
          setLabelPromptOpen(false);
        }}
        onConfirm={handleSaveVersion}
        title="Save a version"
        confirmLabel="Save version"
        confirming={savingVersion}
        message={
          <>
            <span>
              This saves your work and keeps a named snapshot you can come back to.
              Labelled versions are never removed automatically.
            </span>
            <label htmlFor="version-label" className="se-version-label">
              Label (optional)
            </label>
            <input
              id="version-label"
              type="text"
              value={versionLabel}
              maxLength={120}
              onChange={(e) => setVersionLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                void handleSaveVersion();
              }}
              placeholder="e.g. Before budget rewrite"
              className="gw-input se-version-label-input"
            />
          </>
        }
      />

    </div>
  );
};

export default SectionEditor;
