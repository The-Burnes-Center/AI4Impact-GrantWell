import { useCallback, useEffect, useRef, useState } from "react";
import { fetchAuthSession, getCurrentUser } from "aws-amplify/auth";
import { useDraftsClient } from "./use-drafts-client";
import { useAutoSave } from "./use-auto-save";
import { useNotifications } from "../components/notifications/NotificationManager";
import { Utils } from "../common/utils";
import { tokenExpiry } from "../common/session-ended";
import {
  DraftConflictError,
  type DocumentDraft,
  type DraftStatus,
  type DraftWriteSource,
  type UploadedFileMeta,
} from "../common/api-client/drafts-client";
import { removeDraftCache, writeDraftCache } from "../common/helpers/document-editor-utils";
import type { ProjectBasicsData } from "../common/types/document";
import type { SectionRef } from "../common/helpers/application-sections";

/** Renew the kept token when it has less than this left; it lasts 15 minutes. */
const TOKEN_RENEW_MS = 3 * 60_000;

export interface DraftSaveFields {
  title?: string;
  sections?: Record<string, string>;
  sectionOrder?: SectionRef[];
  projectBasics?: ProjectBasicsData;
  questionnaire?: Record<string, string>;
  additionalInfo?: string;
  uploadedFiles?: UploadedFileMeta[];
  documentKeys?: string[];
  status?: DraftStatus;
}

export interface DraftStorageUse {
  bytes: number;
  limit: number;
}

type DraftPart = keyof DraftSaveFields;

interface SaveOptions {
  /**
   * Section ids this call changed. Only these are written over the server's
   * copy; without it, a `sections` map replaces the stored one whole.
   */
  changedSections?: string[];
  source?: DraftWriteSource;
  /** Skip the debounce and send now. */
  immediate?: boolean;
}

interface Snapshot extends DraftSaveFields {
  source: DraftWriteSource;
  dirtySections: string[];
  dirtyParts: DraftPart[];
}

export interface DraftSyncEvent {
  /** `merged`: a save met another tab's write and took its text for the rest; `replaced`: reloaded from the server. */
  reason: "merged" | "replaced";
  draft: DocumentDraft;
}

interface UseDraftSaveOptions {
  sessionId: string | null | undefined;
  documentIdentifier: string | null | undefined;
  /** Used when the draft row has no title of its own yet. */
  fallbackTitle?: string;
  delay?: number;
  /** Mirror edits to the session cache and flush on tab close (default true). */
  persistOnExit?: boolean;
}

const CACHED_PARTS = ["projectBasics", "questionnaire", "additionalInfo"] as const;

const unionOrder = (local: SectionRef[] | undefined, remote: SectionRef[] | undefined) => {
  if (!local) return remote;
  const known = new Set(local.map((ref) => ref.id));
  return [...local, ...(remote || []).filter((ref) => !known.has(ref.id))];
};

/**
 * The single read-modify-write path for a draft. Holds the last state the
 * server confirmed and sends its `rev` as `expected_rev`, so a second writer
 * gets a 409. Every write is that confirmed state plus only what this tab
 * changed since, so a tab never writes back text it did not touch; on a
 * conflict it re-bases onto the newer state and retries once.
 */
export function useDraftSave({
  sessionId,
  documentIdentifier,
  fallbackTitle,
  delay = 1000,
  persistOnExit = true,
}: UseDraftSaveOptions) {
  const draftsClient = useDraftsClient();
  const { addNotification } = useNotifications();

  /** What this tab shows: the server's state with its own unsaved changes on top. */
  const draftRef = useRef<DocumentDraft | null>(null);
  /** The last state the server confirmed. */
  const serverRef = useRef<DocumentDraft | null>(null);
  const userIdRef = useRef<string | null>(null);
  const authTokenRef = useRef<string | null>(null);
  // Each change is stamped, so a save only clears what it actually carried.
  const editSeqRef = useRef(0);
  const dirtySectionsRef = useRef<Map<string, number>>(new Map());
  const dirtyPartsRef = useRef<Map<DraftPart, number>>(new Map());
  const replaceSectionsRef = useRef<number | null>(null);
  // Bumped by setBaseline, so a save still in flight cannot land on the new state.
  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const listenersRef = useRef<Set<(event: DraftSyncEvent) => void>>(new Set());
  const [storageUse, setStorageUse] = useState<DraftStorageUse | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The exit save can't await a token, so renew the kept one before it runs out.
  useEffect(() => {
    const timer = setInterval(async () => {
      const token = authTokenRef.current;
      const exp = token ? tokenExpiry(token) : null;
      if (exp === null || exp * 1000 - Date.now() > TOKEN_RENEW_MS) return;
      try {
        const session = await fetchAuthSession({ forceRefresh: true });
        const fresh = session.tokens?.idToken?.toString();
        if (fresh) authTokenRef.current = fresh;
      } catch {
        /* a failed renewal leaves the exit save to skip the network */
      }
    }, 60_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const user = await getCurrentUser();
        if (!cancelled) userIdRef.current = user.username;
        const token = await Utils.authenticate();
        if (!cancelled) authTokenRef.current = token;
      } catch (error) {
        console.error("Draft save could not resolve the current user:", error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const emit = useCallback((event: DraftSyncEvent) => {
    for (const listener of Array.from(listenersRef.current)) listener(event);
  }, []);

  // The cache holds only what the server has not confirmed: it is shared by every
  // tab and wins on load, so anything already saved there could overwrite newer text.
  const syncCache = useCallback(() => {
    if (!sessionId) return;
    const local = draftRef.current;
    const localSections = local?.sections ?? {};
    const ids =
      replaceSectionsRef.current !== null
        ? Object.keys(localSections)
        : Array.from(dirtySectionsRef.current.keys()).filter((id) => id in localSections);
    if (ids.length > 0) {
      writeDraftCache(sessionId, "sections", Object.fromEntries(ids.map((id) => [id, localSections[id]])));
    } else {
      removeDraftCache(sessionId, ["sections"]);
    }
    for (const part of CACHED_PARTS) {
      const value = local?.[part];
      if (dirtyPartsRef.current.has(part) && value !== undefined) writeDraftCache(sessionId, part, value);
      else removeDraftCache(sessionId, [part]);
    }
  }, [sessionId]);

  /** The confirmed server state with this tab's unsaved changes on top. */
  const compose = useCallback((): DocumentDraft => {
    const server = serverRef.current;
    const local = draftRef.current;
    const dirtyParts = dirtyPartsRef.current;
    const take = <K extends DraftPart>(part: K): DocumentDraft[K] =>
      (dirtyParts.has(part) ? local?.[part] : server?.[part] ?? local?.[part]) as DocumentDraft[K];

    let sections: Record<string, string>;
    if (replaceSectionsRef.current !== null || !server) {
      sections = { ...(local?.sections ?? {}) };
    } else {
      sections = { ...(server.sections ?? {}) };
      const localSections = local?.sections ?? {};
      for (const id of dirtySectionsRef.current.keys()) {
        if (id in localSections) sections[id] = localSections[id];
      }
    }

    return {
      sessionId: sessionId || "",
      userId: userIdRef.current || "",
      title: take("title") || fallbackTitle || "",
      documentIdentifier: documentIdentifier || server?.documentIdentifier || local?.documentIdentifier || "",
      sections,
      sectionOrder: dirtyParts.has("sectionOrder")
        ? unionOrder(local?.sectionOrder, server?.sectionOrder)
        : server?.sectionOrder ?? local?.sectionOrder,
      projectBasics: take("projectBasics") ?? {},
      questionnaire: take("questionnaire") ?? {},
      additionalInfo: take("additionalInfo"),
      uploadedFiles: take("uploadedFiles"),
      documentKeys: take("documentKeys"),
      status: take("status"),
      lastModified: new Date().toISOString(),
      rev: server?.rev ?? local?.rev,
    };
  }, [sessionId, documentIdentifier, fallbackTitle]);

  /** Record that the server holds `confirmed`, as of the change stamped `seq`. */
  const confirm = useCallback(
    (confirmed: DocumentDraft, seq: number) => {
      serverRef.current = confirmed;
      for (const [id, stamp] of Array.from(dirtySectionsRef.current)) {
        if (stamp <= seq) dirtySectionsRef.current.delete(id);
      }
      for (const [part, stamp] of Array.from(dirtyPartsRef.current)) {
        if (stamp <= seq) dirtyPartsRef.current.delete(part);
      }
      if (replaceSectionsRef.current !== null && replaceSectionsRef.current <= seq) {
        replaceSectionsRef.current = null;
      }

      const local = draftRef.current;
      const view: DocumentDraft = { ...confirmed, sections: { ...(confirmed.sections ?? {}) } };
      const viewRecord = view as unknown as Record<string, unknown>;
      const localRecord = (local ?? {}) as unknown as Record<string, unknown>;
      for (const part of dirtyPartsRef.current.keys()) {
        if (part !== "sections" && localRecord[part] !== undefined) viewRecord[part] = localRecord[part];
      }
      for (const id of dirtySectionsRef.current.keys()) {
        if (local?.sections && id in local.sections) view.sections![id] = local.sections[id];
      }
      if (replaceSectionsRef.current !== null && local?.sections) view.sections = { ...local.sections };
      draftRef.current = view;
      syncCache();
    },
    [syncCache]
  );

  const persist = useCallback(
    async (snapshot: Snapshot) => {
      if (!sessionId) return;
      const epoch = epochRef.current;
      if (!userIdRef.current) {
        userIdRef.current = (await getCurrentUser()).username;
      }
      // The exit path cannot await a token, so keep a recent one on hand.
      try {
        authTokenRef.current = await Utils.authenticate();
      } catch {
        /* the save below will surface auth failures */
      }
      if (epochRef.current !== epoch) return;

      const send = () => {
        const seq = editSeqRef.current;
        const payload = compose();
        return {
          seq,
          request: draftsClient.updateDraft({ ...payload, expectedRev: payload.rev, writeSource: snapshot.source }),
        };
      };

      let sent = send();
      let saved: DocumentDraft;
      let merged = false;
      try {
        saved = await sent.request;
      } catch (error) {
        if (!(error instanceof DraftConflictError) || epochRef.current !== epoch) throw error;

        const remote =
          error.remote ??
          (await draftsClient.getDraft({ sessionId, userId: userIdRef.current || "" }));
        if (!remote) throw error;
        if (epochRef.current !== epoch) return;

        serverRef.current = remote;
        sent = send();
        saved = await sent.request;
        merged = true;
      }
      if (epochRef.current !== epoch) return;

      confirm(saved, sent.seq);
      if (saved.itemBytes !== undefined && saved.itemLimitBytes !== undefined) {
        setStorageUse({ bytes: saved.itemBytes, limit: saved.itemLimitBytes });
      }
      if (merged) {
        emit({ reason: "merged", draft: saved });
        addNotification(
          "info",
          "This application was also edited in another tab or window. Your changes were merged with the newer version — please review the sections you were not editing."
        );
      }
    },
    [sessionId, draftsClient, compose, confirm, emit, addNotification]
  );

  const inFlightRef = useRef<Promise<void> | null>(null);
  const trackedPersist = useCallback(
    (snapshot: Snapshot) => {
      const run = persist(snapshot);
      inFlightRef.current = run;
      const clear = () => {
        if (inFlightRef.current === run) inFlightRef.current = null;
      };
      run.then(clear, clear);
      return run;
    },
    [persist]
  );

  const persistRef = useRef(trackedPersist);
  persistRef.current = trackedPersist;
  const requeueRef = useRef<(snapshot: Snapshot) => void>(() => {});

  const handleExitFlush = useCallback(
    (data: unknown) => {
      const snapshot = data as Snapshot;
      syncCache();
      const token = authTokenRef.current;
      if (!token || !sessionId) return;
      const exp = tokenExpiry(token);
      if (exp !== null && exp * 1000 <= Date.now()) return;
      const epoch = epochRef.current;
      const send = () => {
        if (epochRef.current !== epoch) return;
        const seq = editSeqRef.current;
        const payload = compose();
        // Conditional like any other save: a stale tab must not overwrite newer text.
        void draftsClient
          .saveDraftOnExit({ ...payload, expectedRev: payload.rev, writeSource: snapshot.source }, token)
          .then((result) => {
            if (epochRef.current !== epoch) return;
            if (result.outcome === "saved" && result.rev !== undefined) {
              confirm({ ...payload, rev: result.rev }, seq);
            } else if (result.outcome !== "saved") {
              // Left the editor inside the app: nothing will requeue, so re-base and resend now.
              if (mountedRef.current) requeueRef.current(snapshot);
              else void persistRef.current(snapshot).catch((): void => undefined);
            }
          });
      };
      // Sent alongside, the in-flight save would land first and turn this one into a conflict.
      const inFlight = inFlightRef.current;
      if (inFlight) void inFlight.then(send, send);
      else send();
    },
    [syncCache, draftsClient, sessionId, compose, confirm]
  );

  // Destructured so saveFields keeps a stable identity across renders.
  const { triggerSave, flush, retry, reset, saveStatus, isDirty, lastSavedAt, error } = useAutoSave({
    delay,
    onExitFlush: persistOnExit ? handleExitFlush : undefined,
  });

  requeueRef.current = (snapshot: Snapshot) =>
    triggerSave(snapshot, (payload) => persistRef.current(payload as Snapshot));

  const saveFields = useCallback(
    (fields: DraftSaveFields, options: SaveOptions = {}) => {
      const seq = ++editSeqRef.current;
      for (const part of Object.keys(fields) as DraftPart[]) dirtyPartsRef.current.set(part, seq);
      for (const name of options.changedSections || []) dirtySectionsRef.current.set(name, seq);
      if (fields.sections && !options.changedSections) replaceSectionsRef.current = seq;

      draftRef.current = { ...(draftRef.current as DocumentDraft), ...fields };
      syncCache();

      const snapshot: Snapshot = {
        ...fields,
        sections: fields.sections ? { ...fields.sections } : undefined,
        source: options.source ?? "autosave",
        // Sorted so an unchanged payload serializes identically and the hook's
        // dirty check can skip the save.
        dirtySections: Array.from(dirtySectionsRef.current.keys()).sort(),
        dirtyParts: Array.from(dirtyPartsRef.current.keys()).sort(),
      };

      triggerSave(snapshot, (payload) => persistRef.current(payload as Snapshot));
      // A failure here is left to the retries and the save indicator; callers that must
      // know the text is stored await flush() instead.
      if (options.immediate) return flush().catch((): void => undefined);
      return Promise.resolve();
    },
    [triggerSave, flush, syncCache]
  );

  /** Seed the known server state after a load, marking nothing dirty and dropping any pending save. */
  const setBaseline = useCallback(
    (draft: DocumentDraft | null) => {
      epochRef.current += 1;
      draftRef.current = draft;
      serverRef.current = draft;
      dirtySectionsRef.current = new Map();
      dirtyPartsRef.current = new Map();
      replaceSectionsRef.current = null;
      reset();
    },
    [reset]
  );

  /** Take a draft the server changed on its own (a restore, a finished AI run) as the new state everywhere. */
  const replaceFromServer = useCallback(
    (draft: DocumentDraft) => {
      setBaseline(draft);
      removeDraftCache(sessionId, ["sections", ...CACHED_PARTS]);
      emit({ reason: "replaced", draft });
    },
    [setBaseline, sessionId, emit]
  );

  const subscribe = useCallback((listener: (event: DraftSyncEvent) => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getDraftSnapshot = useCallback(() => draftRef.current, []);
  const getServerDraft = useCallback(() => serverRef.current, []);
  const isSectionDirty = useCallback(
    (id: string) => dirtySectionsRef.current.has(id) || replaceSectionsRef.current !== null,
    []
  );

  return {
    saveFields,
    setBaseline,
    replaceFromServer,
    subscribe,
    getDraftSnapshot,
    getServerDraft,
    isSectionDirty,
    flush,
    retry,
    saveStatus,
    isDirty,
    lastSavedAt,
    error,
    storageUse,
  };
}

export default useDraftSave;
