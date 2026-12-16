import { AppConfig } from "../types/app";
import { requestJson, type JsonRequest } from "./request";
import type { DocumentRelevance, DocumentType, LibraryDocument } from "../helpers/user-documents";

export interface DocumentTypeInput {
  type: DocumentType;
  description?: string;
}

/** One "This is related" request, as the admins' queue lists it. */
export interface DocumentReview {
  userId: string;
  key: string;
  fileName: string;
  grant: string;
  typeLabel: string | null;
  reason: string | null;
  verdict: string;
  note: string | null;
  status: "pending" | "approved" | "rejected";
  requestedAt: string;
  userEmail: string | null;
  userState: string | null;
  adminNote: string | null;
  decidedAt: string | null;
}

/** Every call takes an object's real key: older uploads keep their per-grant keys. */
export class UserDocumentsClient {
  private readonly API: string;

  constructor(protected _appConfig: AppConfig) {
    this.API = _appConfig.httpEndpoint;
  }

  private post<T>(path: string, body: unknown, failure: string, request: Partial<JsonRequest> = {}): Promise<T> {
    return requestJson<T>(`${this.API}${path}`, { method: "POST", body, fallback: failure, ...request });
  }

  async getUploadURL(key: string, fileType: string, fileSize: number, documentType?: DocumentTypeInput): Promise<string> {
    if (!fileType) {
      throw new Error("Must have valid file type");
    }
    const data = await this.post<{ signedUrl: string }>(
      "/user-documents/upload-url",
      {
        fileName: key,
        fileType,
        fileSize,
        ...(documentType && { documentType: documentType.type, description: documentType.description }),
      },
      "Failed to get upload URL",
      { messageFrom: ["message"] }
    );
    return data.signedUrl;
  }

  async getDownloadURL(key: string): Promise<string> {
    const data = await this.post<{ signedUrl: string }>("/user-documents/download-url", { fileName: key }, "Failed to get download URL");
    return data.signedUrl;
  }

  /** The whole library, older per-grant uploads included. */
  async listDocuments(): Promise<LibraryDocument[]> {
    const data = await this.post<{ documents?: unknown }>("/user-documents/list", {}, "Failed to get files");
    return Array.isArray(data?.documents) ? data.documents : [];
  }

  async setDocumentType(key: string, documentType: DocumentTypeInput): Promise<void> {
    await this.post("/user-documents/type", { key, ...documentType }, "The type couldn't be saved", {
      messageFrom: ["message"],
      discardBody: true,
    });
  }

  /** Each document's standing for the grant; with check (the default) unchecked ones are checked now. */
  async getRelevance(documentIdentifier: string, documentKeys: string[], { check = true } = {}): Promise<DocumentRelevance[]> {
    const data = await this.post<{ documents?: unknown }>(
      "/user-documents/relevance",
      { documentIdentifier, documentKeys, check },
      "The documents couldn't be checked",
      { messageFrom: ["message"] }
    );
    return Array.isArray(data?.documents) ? data.documents : [];
  }

  async requestRelevanceReview(documentIdentifier: string, key: string, note: string): Promise<DocumentRelevance> {
    return this.post("/user-documents/relevance/review", { documentIdentifier, key, note }, "Your request couldn't be sent", {
      messageFrom: ["message"],
    });
  }

  async listDocumentReviews(status: "pending" | "decided"): Promise<DocumentReview[]> {
    const data = await requestJson<{ reviews?: unknown }>(`${this.API}/admin/document-reviews?status=${status}`, {
      noContentType: true,
      messageFrom: ["message"],
      fallback: "Document reviews couldn't be loaded",
    });
    return Array.isArray(data?.reviews) ? data.reviews : [];
  }

  async decideDocumentReview(review: Pick<DocumentReview, "userId" | "key" | "grant">, decision: "approve" | "reject", note: string): Promise<DocumentReview> {
    const data = await this.post<{ review: DocumentReview }>(
      "/admin/document-reviews",
      { action: decision, userId: review.userId, key: review.key, grant: review.grant, note },
      "The decision couldn't be saved",
      { messageFrom: ["message"] }
    );
    return data.review;
  }

  async openReviewedDocument(review: Pick<DocumentReview, "userId" | "key" | "grant">): Promise<string> {
    const data = await this.post<{ url: string }>(
      "/admin/document-reviews",
      { action: "open", userId: review.userId, key: review.key, grant: review.grant },
      "The document couldn't be opened",
      { messageFrom: ["message"] }
    );
    return data.url;
  }

  async deleteFile(key: string) {
    return this.post("/user-documents/delete", { KEY: key }, "Failed to delete file");
  }
}
