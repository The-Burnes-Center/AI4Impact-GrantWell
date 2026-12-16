import { Utils } from "../utils";
import { AppConfig } from "../types/app";
import type { NumberedQuestion, ProjectBasicsData, QuestionnaireAnswer, RawDraftRecord } from "../types/document";
import { apiFetch } from "../session-ended";
import { ACCESS_DENIED_EVENT } from "../access-denied";
import { DailyLimitError, dailyLimitError } from "./daily-limit";
import { GrantInReviewError, grantInReviewError } from "./grant-in-review";
import { refusalMessage, requestJson } from "./request";
import type { SectionRef } from "../helpers/application-sections";

/** A draft start refused because additional information or an answer is too long; the message says which. */
export class InputTooLongError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputTooLongError";
  }
}

function inputTooLongError(status: number, body: unknown): InputTooLongError | null {
  const message = refusalMessage(status, body, 400, "INPUT_TOO_LONG");
  return message ? new InputTooLongError(message) : null;
}

/** A draft start refused because there is nothing to write from; the message says what to add. */
export class NoMaterialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoMaterialError";
  }
}

const NO_MATERIAL_MESSAGE = "Add your project basics or answer some questions first; GrantWell needs something to write from.";

function noMaterialError(status: number, body: unknown): NoMaterialError | null {
  const message = refusalMessage(status, body, 400, "NO_MATERIAL");
  return message === null ? null : new NoMaterialError(message || NO_MATERIAL_MESSAGE);
}

/** The NoMaterialError for a finished job that had nothing to write from, else null. */
export function jobNoMaterialError(job: Pick<DraftJobStatus, "status" | "errorCode" | "error">): NoMaterialError | null {
  if (job.status !== "error" || job.errorCode !== "NO_MATERIAL") return null;
  return new NoMaterialError(job.error || NO_MATERIAL_MESSAGE);
}

/** A draft start the API refused for a reason the applicant can act on; the message says what. */
export function isDraftStartRefusal(error: unknown): error is DailyLimitError | InputTooLongError | GrantInReviewError | NoMaterialError {
  return (
    error instanceof DailyLimitError ||
    error instanceof InputTooLongError ||
    error instanceof GrantInReviewError ||
    error instanceof NoMaterialError
  );
}

/** Sent to the model as the user query when a whole application, or some of its sections, is written. */
export const DRAFT_ALL_SECTIONS_QUERY = "Generate all sections for the grant application";

function draftStartRefusal(status: number, body: unknown): Error | null {
  return (
    dailyLimitError(status, body) ??
    inputTooLongError(status, body) ??
    noMaterialError(status, body) ??
    grantInReviewError(status, body)
  );
}

export interface DraftExport {
  title?: string;
  grantName?: string;
  projectBasics?: ProjectBasicsData;
  sections?: Record<string, string>;
  sectionOrder?: SectionRef[];
  includeContactDetails?: boolean;
}

function exportBody(draftData: DraftExport) {
  return {
    draftData: {
      title: draftData.title || 'Grant application',
      grantName: draftData.grantName,
      projectBasics: draftData.projectBasics || {},
      sections: draftData.sections || {},
      sectionOrder: draftData.sectionOrder,
    },
    includeContactDetails: draftData.includeContactDetails === true,
  };
}

async function exportFile(response: Response, what: string): Promise<Blob> {
  if (response.status !== 200) {
    const errorText = await response.text();
    let errorMessage;
    try {
      const errorData = JSON.parse(errorText);
      errorMessage = errorData.error || errorData.message || `Failed to generate ${what}`;
    } catch {
      errorMessage = errorText || `Failed to generate ${what}: HTTP ${response.status}`;
    }
    console.error(`${what} generation error:`, errorMessage);
    throw new Error(errorMessage);
  }
  return response.blob();
}

const toListItem = (draft: RawDraftRecord, userId: string): DocumentDraft => ({
  sessionId: draft.sessionId,
  userId,
  title: draft.title || '',
  documentIdentifier: draft.documentIdentifier || '',
  status: (draft.status || 'project_basics') as DraftStatus,
  lastModified: draft.lastModified,
});

export interface DraftGenerationRequest {
  /** Defaults to DRAFT_ALL_SECTIONS_QUERY. */
  query?: string;
  documentIdentifier: string;
  projectBasics?: ProjectBasicsData;
  questionnaire?: Record<string, string>;
  questionnaireAnswers?: QuestionnaireAnswer[];
  /** Every question as the applicant sees it numbered, answered or not. */
  questions?: NumberedQuestion[];
  additionalInfo?: string;
  sessionId: string;
  /** The application's selected documents; null keeps the pre-library default (its grant's old folder). */
  documentKeys?: string[] | null;
}

/** A section the AI shortened to fit the grant's stated limit. */
export interface SectionTrim {
  unit: "characters" | "words";
  max: number;
}

// Unified status that represents both the step and state in the grant writing flow
export type DraftStatus = 
  | 'project_basics'        // User is entering project basics
  | 'questionnaire'         // User is answering questionnaire
  | 'uploading_documents'   // User is uploading documents
  | 'generating_draft'      // Draft generation in progress
  | 'editing_sections'      // User is editing sections (draft exists)
  | 'reviewing'            // User is reviewing application
  | 'submitted';            // Application has been submitted

/** Write attribution stamped on the row; the stream consumer cannot infer it. */
export type DraftWriteSource =
  | 'autosave'
  | 'ai_generated'
  | 'ai_regenerated'
  | 'manual'
  | 'restore'
  | 'status_change';

export interface UploadedFileMeta {
  name: string;
  size: number;
  type: string;
  lastModified: number;
}

export interface DocumentDraft {
  sessionId: string;
  userId: string;
  title: string;
  documentIdentifier: string;
  status?: DraftStatus;
  reachedSteps?: string[];
  /** Keyed by section id; keyed by name on an application without `sectionOrder`. */
  sections?: Record<string, string>;
  sectionOrder?: SectionRef[];
  projectBasics?: ProjectBasicsData;
  questionnaire?: Record<string, string>;
  additionalInfo?: string;
  uploadedFiles?: UploadedFileMeta[];
  /** Library documents the AI reads; null for an application saved before the library (see legacySelection). */
  documentKeys?: string[] | null;
  createdAt?: string;
  updatedAt?: string;
  lastModified?: string;
  rev?: number;
  lastWriteSource?: DraftWriteSource;
  /** Approximate stored size after the last save, against the per-application limit. */
  itemBytes?: number;
  itemLimitBytes?: number;
  /** Sections the AI left empty, keyed by id, with the note saying what to fill in. */
  sectionsSkipped?: Record<string, string>;
  /** Sections the AI shortened to fit the grant's stated limit, keyed by id. */
  sectionsTrimmed?: Record<string, SectionTrim>;
  /** Sections the AI rewrote whose other text is kept for a one-step swap, and which text shows now. */
  aiSwap?: AiSwap;
}

export type AiSwap = Record<string, 'ai' | 'before'>;

const asAiSwap = (value: unknown): AiSwap | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as AiSwap) : undefined;

/** Thrown by swapAiText when the section no longer holds the text the swap was kept for. */
export class AiTextChangedError extends Error {
  constructor() {
    super('The section changed since the AI wrote it');
    this.name = 'AiTextChangedError';
  }
}

/** Thrown by updateDraft when the row moved on; `remote` is the server state. */
export class DraftConflictError extends Error {
  readonly remote: DocumentDraft | null;

  constructor(remote: DocumentDraft | null) {
    super('Draft was modified elsewhere');
    this.name = 'DraftConflictError';
    this.remote = remote;
  }
}

/**
 * One snapshot's metadata. `rev` holds the content as of that draft revision and
 * `source` is the write that produced it — so a row with source `ai_regenerated`
 * is the text the AI wrote, not the text it replaced.
 */
export interface DraftVersionMeta {
  rev: number;
  created_at: string;
  source?: DraftWriteSource | 'manual_snapshot' | 'initial';
  label?: string;
  changed_sections?: string[];
  section_word_counts?: Record<string, number>;
  total_word_count?: number;
  oversize?: boolean;
}

export type ExitSaveOutcome =
  | { outcome: 'saved'; rev?: number }
  | { outcome: 'conflict' }
  | { outcome: 'failed' };

export interface DraftVersionDetail extends DraftVersionMeta {
  content: {
    title?: string;
    status?: DraftStatus;
    sections?: Record<string, string>;
    section_order?: SectionRef[];
    project_basics?: ProjectBasicsData;
    questionnaire?: Record<string, string>;
    additional_info?: string;
    uploaded_files?: UploadedFileMeta[];
  } | null;
}

export interface DraftJobStatus {
  jobId: string;
  status: 'in_progress' | 'completed' | 'partial' | 'error';
  sectionNames?: string[];
  sectionIds?: string[];
  totalSections?: number;
  completedSectionCount?: number;
  sections?: Record<string, string>;
  failedSections?: string[];
  /** Selected documents the AI could not read for this draft, with why. */
  skippedDocuments?: { name: string; reason: string }[];
  sectionsSkipped?: Record<string, string>;
  sectionsTrimmed?: Record<string, SectionTrim>;
  error?: string;
  errorCode?: 'NO_MATERIAL';
  jobType?: 'export';
  downloadUrl?: string;
}

export class DraftsClient {
  private readonly API: string;

  constructor(config: AppConfig) {
    this.API = config.httpEndpoint;
  }

  async createDraft(draft: DocumentDraft) {
    return requestJson(this.API + '/user-draft', {
      method: 'POST',
      bearer: true,
      expectStatus: 200,
      body: {
        operation: 'add_draft',
        session_id: draft.sessionId,
        user_id: draft.userId,
        title: draft.title,
        document_identifier: draft.documentIdentifier,
        sections: draft.sections || {},
        section_order: draft.sectionOrder || [],
        project_basics: draft.projectBasics || {},
        questionnaire: draft.questionnaire || {},
        status: draft.status || 'project_basics',
        reached_step: draft.reachedSteps?.[0],
      },
      messageFrom: ['message', 'error'],
      fallback: (status) => `Failed to create draft: HTTP ${status}`,
    });
  }

  private mapDraft(sessionId: string, userId: string, row: Record<string, unknown>): DocumentDraft {
    return {
      sessionId,
      userId,
      title: (row.title as string) || '',
      documentIdentifier: (row.document_identifier as string) || '',
      status: ((row.status as DraftStatus) || 'project_basics'),
      reachedSteps: Array.isArray(row.reached_steps) ? (row.reached_steps as string[]) : undefined,
      sections: (row.sections as Record<string, string>) || {},
      sectionOrder: Array.isArray(row.section_order) ? (row.section_order as SectionRef[]) : undefined,
      projectBasics: (row.project_basics as ProjectBasicsData) || {},
      questionnaire: (row.questionnaire as Record<string, string>) || {},
      additionalInfo: (row.additional_info as string) ?? '',
      uploadedFiles: (row.uploaded_files as UploadedFileMeta[]) || [],
      documentKeys: Array.isArray(row.document_keys) ? (row.document_keys as string[]) : null,
      lastModified: (row.last_modified as string) || new Date().toISOString(),
      rev: typeof row.rev === 'number' ? row.rev : undefined,
      lastWriteSource: row.last_write_source as DraftWriteSource | undefined,
      sectionsSkipped: (row.sections_skipped as Record<string, string>) || {},
      sectionsTrimmed: (row.sections_trimmed as Record<string, SectionTrim>) || {},
      aiSwap: asAiSwap(row.aiSwap ?? row.ai_swap),
    };
  }

  /** Single-shot read; null when there is no such row. See waitForDraft. */
  async getDraft(params: { sessionId: string; userId: string }): Promise<DocumentDraft | null> {
    const auth = await Utils.authenticate();
    const response = await apiFetch(this.API + '/user-draft', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + auth,
      },
      body: JSON.stringify({
        operation: 'get_draft',
        session_id: params.sessionId,
        user_id: params.userId,
      }),
    });

    if (response.status === 404) return null;

    if (response.status !== 200) {
      let detail = `HTTP ${response.status}`;
      try {
        detail = JSON.stringify(await response.json());
      } catch {
        /* non-JSON error body */
      }
      throw new Error(`Failed to fetch draft: ${detail}`);
    }

    const output = await response.json();

    // A missing row comes back as 200 with an empty object, or as a
    // "No record found" string from the older handler.
    if (!output || typeof output === 'string' || Object.keys(output).length === 0) {
      return null;
    }

    return this.mapDraft(params.sessionId, params.userId, output);
  }

  /** Polls until the row exists, for the window where the generation fan-out
   *  has not written it yet. */
  async waitForDraft(params: {
    sessionId: string;
    userId: string;
    onProgress?: (message: string, attempt: number, maxAttempts: number) => void;
    maxAttempts?: number;
    intervalMs?: number;
  }): Promise<DocumentDraft | null> {
    const maxAttempts = params.maxAttempts ?? 150; // ~5 minutes at 2s
    const intervalMs = params.intervalMs ?? 2000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const draft = await this.getDraft(params);
        if (draft) {
          if (params.onProgress && attempt > 1) {
            params.onProgress('Application loaded.', attempt, maxAttempts);
          }
          return draft;
        }
        params.onProgress?.(
          attempt === 1
            ? 'Waiting for draft generation to complete...'
            : attempt <= 15
              ? 'Draft generation in progress...'
              : attempt <= 30
                ? 'Draft generation is taking longer than expected...'
                : 'Still waiting for draft generation...',
          attempt,
          maxAttempts
        );
      } catch (error) {
        console.warn(`[waitForDraft] attempt ${attempt} failed:`, error);
        params.onProgress?.('Retrying...', attempt, maxAttempts);
      }

      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }

    params.onProgress?.('Draft generation timed out', maxAttempts, maxAttempts);
    return null;
  }

  private buildUpdatePayload(draft: DocumentDraft & { expectedRev?: number; writeSource?: DraftWriteSource }) {
    return {
      operation: 'update_draft',
      session_id: draft.sessionId,
      user_id: draft.userId,
      title: draft.title,
      document_identifier: draft.documentIdentifier,
      sections: draft.sections || {},
      section_order: draft.sectionOrder,
      project_basics: draft.projectBasics || {},
      questionnaire: draft.questionnaire || {},
      additional_info: draft.additionalInfo,
      uploaded_files: draft.uploadedFiles,
      document_keys: draft.documentKeys ?? undefined,
      last_modified: draft.lastModified || new Date().toISOString(),
      status: draft.status,
      expected_rev: draft.expectedRev,
      last_write_source: draft.writeSource,
    };
  }

  /** Pass expectedRev to make the write conditional; a losing write throws
   *  DraftConflictError carrying the current server state. */
  async updateDraft(
    draft: DocumentDraft & { expectedRev?: number; writeSource?: DraftWriteSource }
  ): Promise<DocumentDraft> {
    const auth = await Utils.authenticate();
    const response = await apiFetch(this.API + '/user-draft', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + auth,
      },
      body: JSON.stringify(this.buildUpdatePayload(draft)),
    });

    if (response.status === 409) {
      let remote: DocumentDraft | null = null;
      try {
        const conflict = await response.json();
        if (conflict?.current) {
          remote = this.mapDraft(draft.sessionId, draft.userId, conflict.current);
        }
      } catch {
        /* fall through with remote=null; caller will re-read */
      }
      throw new DraftConflictError(remote);
    }

    if (response.status === 413) {
      const body = await response.json().catch((): null => null);
      throw new Error(body?.message || 'This application is too large to save. Shorten a long section and try again.');
    }

    if (response.status !== 200) {
      let detail = `HTTP ${response.status}`;
      try {
        detail = JSON.stringify(await response.json());
      } catch {
        /* non-JSON error body */
      }
      throw new Error(`Failed to save draft: ${detail}`);
    }

    const data = await response.json();
    return {
      ...draft,
      title: data.title ?? draft.title,
      sections: data.sections ?? draft.sections,
      sectionOrder: Array.isArray(data.sectionOrder) ? data.sectionOrder : draft.sectionOrder,
      projectBasics: data.projectBasics ?? draft.projectBasics,
      questionnaire: data.questionnaire ?? draft.questionnaire,
      additionalInfo: data.additionalInfo ?? draft.additionalInfo,
      uploadedFiles: data.uploadedFiles ?? draft.uploadedFiles,
      documentKeys: Array.isArray(data.documentKeys) ? data.documentKeys : draft.documentKeys,
      status: (data.status ?? draft.status) as DraftStatus,
      reachedSteps: data.reachedSteps ?? draft.reachedSteps,
      lastModified: data.lastModified ?? draft.lastModified,
      rev: typeof data.rev === 'number' ? data.rev : draft.rev,
      itemBytes: typeof data.itemBytes === 'number' ? data.itemBytes : undefined,
      itemLimitBytes: typeof data.itemLimitBytes === 'number' ? data.itemLimitBytes : undefined,
      aiSwap: asAiSwap(data.aiSwap ?? data.ai_swap),
    };
  }

  /**
   * Save for page-exit paths; the outcome only matters if the page lives on
   * (a hidden tab). The caller supplies a token because `beforeunload` cannot
   * await one, and this uses keepalive rather than sendBeacon because
   * sendBeacon cannot set an Authorization header.
   */
  saveDraftOnExit(
    draft: DocumentDraft & { expectedRev?: number; writeSource?: DraftWriteSource },
    authToken: string
  ): Promise<ExitSaveOutcome> {
    return apiFetch(this.API + '/user-draft', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + authToken,
      },
      body: JSON.stringify(this.buildUpdatePayload(draft)),
      keepalive: true,
    }).then(
      async (response): Promise<ExitSaveOutcome> => {
        if (response.status === 409) return { outcome: 'conflict' };
        if (response.status !== 200) return { outcome: 'failed' };
        const data = await response.json().catch((): null => null);
        return { outcome: 'saved', rev: typeof data?.rev === 'number' ? data.rev : undefined };
      },
      (error): ExitSaveOutcome => {
        console.warn('Exit-path draft save failed:', error);
        return { outcome: 'failed' };
      }
    );
  }

  private draftOperation<T>(body: Record<string, unknown>, what: string): Promise<T> {
    return requestJson<T>(this.API + '/user-draft', {
      method: 'POST',
      bearer: true,
      expectStatus: 200,
      body,
      refusal: (status, data) => {
        const error = (data as { error?: unknown } | null)?.error;
        if (status === 409 && error === 'ai_text_changed') return new AiTextChangedError();
        if (status === 409 && error === 'conflict') {
          const current = (data as { current?: Record<string, unknown> }).current;
          return new DraftConflictError(current ? this.mapDraft(String(body.session_id ?? ''), '', current) : null);
        }
        return null;
      },
      messageFrom: ['message', 'error'],
      fallback: (status) => `Failed to ${what}: HTTP ${status}`,
    });
  }

  async listVersions(params: { sessionId: string; limit?: number }): Promise<DraftVersionMeta[]> {
    const data = await this.draftOperation<{ versions: DraftVersionMeta[] }>(
      { operation: 'list_draft_versions', session_id: params.sessionId, limit: params.limit },
      'list versions'
    );
    return data?.versions || [];
  }

  async getVersion(params: { sessionId: string; rev: number }): Promise<DraftVersionDetail> {
    return this.draftOperation<DraftVersionDetail>(
      { operation: 'get_draft_version', session_id: params.sessionId, rev: params.rev },
      'read version'
    );
  }

  async restoreVersion(params: {
    sessionId: string;
    rev: number;
    sectionsOnly?: string[];
    /** Makes the restore conditional; a stale one throws DraftConflictError. */
    expectedRev?: number;
  }): Promise<{ restoredFrom: number; restoredSections: string[]; rev?: number }> {
    return this.draftOperation(
      {
        operation: 'restore_draft_version',
        session_id: params.sessionId,
        rev: params.rev,
        sections_only: params.sectionsOnly,
        expected_rev: params.expectedRev,
      },
      'restore version'
    );
  }

  /** Swaps a section the AI rewrote between the AI's text and the text it replaced. */
  async swapAiText(params: { sessionId: string; sectionId: string; expectedRev?: number }): Promise<{
    draft: DocumentDraft;
    rev?: number;
    aiSwap: AiSwap;
  }> {
    const data = await this.draftOperation<{ draft?: Record<string, unknown>; rev?: number; aiSwap?: unknown }>(
      {
        operation: 'swap_ai_text',
        session_id: params.sessionId,
        section_id: params.sectionId,
        expected_rev: params.expectedRev,
      },
      'switch the text'
    );
    const aiSwap = asAiSwap(data?.aiSwap) ?? asAiSwap(data?.draft?.aiSwap ?? data?.draft?.ai_swap) ?? {};
    const draft = this.mapDraft(params.sessionId, '', data?.draft ?? {});
    const rev = typeof data?.rev === 'number' ? data.rev : draft.rev;
    return { draft: { ...draft, rev, aiSwap }, rev, aiSwap };
  }

  async labelVersion(params: { sessionId: string; rev: number; label?: string }) {
    return this.draftOperation(
      {
        operation: 'label_draft_version',
        session_id: params.sessionId,
        rev: params.rev,
        label: params.label ?? null,
      },
      'label version'
    );
  }

  async markStepReached(params: { sessionId: string; step: string }) {
    return this.draftOperation(
      { operation: 'mark_step_reached', session_id: params.sessionId, reached_step: params.step },
      'record reached step'
    );
  }

  async createVersion(params: { sessionId: string; label?: string }) {
    return this.draftOperation<{ rev: number; label: string | null; oversize: boolean }>(
      { operation: 'create_draft_version', session_id: params.sessionId, label: params.label },
      'save version'
    );
  }

  async deleteDraft(sessionId: string, userId: string) {
    try {
      const auth = await Utils.authenticate();
      const response = await apiFetch(this.API + '/user-draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + auth,
        },
        body: JSON.stringify({
          operation: 'delete_draft',
          session_id: sessionId,
          user_id: userId
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const contentType = response.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
        throw new Error("Response was not JSON");
      }

      const data = await response.json();
      
      if (!data.deleted) {
        throw new Error(data.message || 'Failed to delete draft');
      }

      return data;
    } catch (error) {
      console.error('Error deleting draft:', error);
      throw error;
    }
  }

  async getDrafts(userId: string, documentIdentifier?: string | null, all: boolean = false): Promise<DocumentDraft[]> {
    try {
      const auth = await Utils.authenticate();
      const response = await apiFetch(this.API + '/user-draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + auth,
        },
        body: JSON.stringify({
          operation: all ? 'list_all_drafts_by_user_id' : 'list_drafts_by_user_id',
          user_id: userId,
          document_identifier: documentIdentifier || undefined
        })
      });

      const data = await response.json();

      if (response.status !== 200) {
        const errorMessage = data.error || data.body || 'Unknown error';
        console.error('Draft API Error:', {
          status: response.status,
          data: data
        });
        throw new Error(`Failed to fetch drafts: ${errorMessage}`);
      }

      if (Array.isArray(data)) {
        return data.map((draft: RawDraftRecord) => toListItem(draft, userId));
      }

      if (data.body) {
        const drafts = typeof data.body === 'string' ? JSON.parse(data.body) : data.body;
        if (!Array.isArray(drafts)) {
          console.error('Invalid drafts format');
          throw new Error('Invalid response format: body is not an array');
        }
        return drafts.map((draft: RawDraftRecord) => toListItem(draft, userId));
      }

      throw new Error('Invalid response format: missing body');
    } catch (error) {
      console.error('Error in getDrafts:', error);
      throw error;
    }
  }

  private postDraftGeneration(
    params: DraftGenerationRequest & { sectionIds?: string[] },
    announceAccessDenied: boolean
  ): Promise<{ jobId: string }> {
    return requestJson(this.API + '/draft-generation', {
      method: 'POST',
      bearer: true,
      expectStatus: 200,
      body: {
        query: params.query ?? DRAFT_ALL_SECTIONS_QUERY,
        documentIdentifier: params.documentIdentifier,
        projectBasics: params.projectBasics || {},
        questionnaire: params.questionnaire || {},
        questionnaireAnswers: params.questionnaireAnswers || [],
        questions: params.questions || [],
        additionalInfo: params.additionalInfo || '',
        sessionId: params.sessionId,
        sectionIds: params.sectionIds,
        documentKeys: params.documentKeys ?? null,
      },
      refusal: (status, body) => {
        if (announceAccessDenied && status === 403 && (body as { error?: unknown } | null)?.error === 'ACCESS_DENIED_STATE') {
          window.dispatchEvent(new CustomEvent(ACCESS_DENIED_EVENT, { detail: body }));
        }
        return draftStartRefusal(status, body);
      },
      messageFrom: ['error'],
      fallback: 'Failed to start draft generation',
    });
  }

  /** Starts a draft generation job and returns its jobId without waiting for it. */
  async startDraftGeneration(params: DraftGenerationRequest): Promise<string> {
    return (await this.postDraftGeneration(params, false)).jobId;
  }

  /** Writes the application's sections, or only `sectionIds`, and polls the job until it finishes. */
  async generateDraft(params: DraftGenerationRequest & {
    /** Rewrite only these sections; the rest of the application is left alone. */
    sectionIds?: string[];
    onProgress?: (status: string, pollCount?: number, maxPolls?: number) => void;
    onJobUpdate?: (jobStatus: DraftJobStatus) => void;
  }): Promise<{ jobId: string; sections: Record<string, string> }> {
    const { onProgress, onJobUpdate, ...request } = params;
    const { jobId } = await this.postDraftGeneration(request, true);
    const auth = await Utils.authenticate();

    let pollCount = 0;
    const maxPolls = 150; // ~5 minutes at 2s
    const pollInterval = 2000;

    onProgress?.('in_progress', 0, maxPolls);

    while (pollCount < maxPolls) {
      await new Promise(resolve => setTimeout(resolve, pollInterval));
      pollCount++;

      let failure: Error | null = null;
      try {
        const statusResponse = await apiFetch(this.API + `/draft-generation-jobs/${jobId}`, {
          method: 'GET',
          headers: {
            'Authorization': 'Bearer ' + auth,
          },
        });

        if (!statusResponse.ok) {
          console.warn(`[Polling] Job status check failed: ${statusResponse.status}`);
          onProgress?.('in_progress', pollCount, maxPolls);
          continue;
        }

        const statusData = await statusResponse.json();
        onJobUpdate?.(statusData as DraftJobStatus);

        if (statusData.status === 'completed' || statusData.status === 'partial') {
          onProgress?.(statusData.status, pollCount, maxPolls);
          return { jobId, sections: statusData.sections || {} };
        } else if (statusData.status === 'error') {
          failure = jobNoMaterialError(statusData) ?? new Error(statusData.error || 'Draft generation failed');
        } else {
          onProgress?.('in_progress', pollCount, maxPolls);
        }
      } catch (err) {
        console.error('[Polling] Error checking job status:', err);
        onProgress?.('in_progress', pollCount, maxPolls);
      }
      // Outside the try, which keeps polling through transient errors: a failed job is final.
      if (failure) throw failure;
    }

    throw new Error('Draft generation timed out. Please try again.');
  }

  /** One read of a draft generation job, for live section updates. */
  async pollDraftJob(jobId: string): Promise<DraftJobStatus> {
    const auth = await Utils.authenticate();
    const response = await apiFetch(this.API + `/draft-generation-jobs/${jobId}`, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + auth },
    });

    if (!response.ok) {
      throw new Error(`Job status check failed: ${response.status}`);
    }

    return await response.json() as DraftJobStatus;
  }

  async generateDOCX(draftData: DraftExport): Promise<Blob> {
    const auth = await Utils.authenticate();
    const response = await apiFetch(this.API + '/generate-docx', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + auth,
      },
      body: JSON.stringify(exportBody(draftData)),
    });
    return exportFile(response, 'DOCX');
  }

  /** Async because Chromium PDF generation does not fit API Gateway's 30s ceiling. */
  async startPdfExport(draftData: DraftExport): Promise<string> {
    const auth = await Utils.authenticate();
    const response = await apiFetch(this.API + '/generate-pdf', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + auth,
      },
      body: JSON.stringify({ async: true, ...exportBody(draftData) }),
    });

    const data = await response.json().catch((): null => null);
    if (response.status !== 202 || !data?.jobId) {
      throw new Error(
        data?.error || data?.message || `Failed to start PDF export: HTTP ${response.status}`
      );
    }
    return data.jobId as string;
  }

  /** A tagged PDF in one request; API Gateway decodes the base64 body. */
  async generatePDF(draftData: DraftExport): Promise<Blob> {
    const auth = await Utils.authenticate();
    const response = await apiFetch(this.API + '/generate-pdf', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + auth,
      },
      body: JSON.stringify(exportBody(draftData)),
    });
    return exportFile(response, 'PDF');
  }
}
