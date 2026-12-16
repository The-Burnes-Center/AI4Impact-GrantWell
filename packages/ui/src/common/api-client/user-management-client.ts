import { AppConfig } from '../types/app';
import type {
  CurrentFeatureRolloutAccess,
  FeatureRolloutConfig,
  FeatureRolloutMode,
  FeatureRolloutSearchResponse,
} from "../types/feature-rollout";
import type { ManagedUsersResponse, UserRolePreset } from "../types/user-management";
import { requestJson } from "./request";

export class UserManagementClient {
  private readonly baseUrl: string;

  constructor(appConfig: AppConfig) {
    this.baseUrl = appConfig.httpEndpoint;
  }

  /** Reads the status before the body: a failed call may carry an HTML gateway page, not JSON. */
  private request<T>(url: string | URL, init: { method?: string; body?: unknown } = {}): Promise<T> {
    return requestJson<T>(url, {
      ...init,
      bearer: true,
      messageFrom: ["message"],
      fallback: (status) => `Request failed (HTTP ${status})`,
    });
  }

  async listUsers(options?: {
    limit?: number;
    paginationToken?: string | null;
    query?: string;
  }): Promise<ManagedUsersResponse> {
    const url = new URL(`${this.baseUrl}/user-management/users`);
    if (options?.limit) {
      url.searchParams.set("limit", String(options.limit));
    }
    if (options?.paginationToken) {
      url.searchParams.set("paginationToken", options.paginationToken);
    }
    if (options?.query?.trim()) {
      url.searchParams.set("query", options.query.trim());
    }
    return this.request(url);
  }

  async createUser(options: { email: string; state?: string; rolePreset?: UserRolePreset }) {
    return this.request(`${this.baseUrl}/user-management/users`, {
      method: "POST",
      body: {
        email: options.email,
        ...(options.state ? { state: options.state } : {}),
        ...(options.rolePreset ? { rolePreset: options.rolePreset } : {}),
      },
    });
  }

  async deleteUser(username: string) {
    return this.request(`${this.baseUrl}/user-management/users/${encodeURIComponent(username)}`, { method: "DELETE" });
  }

  async resetUserMfa(username: string) {
    return this.request(`${this.baseUrl}/user-management/users/${encodeURIComponent(username)}/mfa-reset`, {
      method: "POST",
    });
  }

  /** Role and state in one request: the server judges the account they add up to. */
  async updateUser(
    username: string,
    changes: { rolePreset?: UserRolePreset; state?: string }
  ): Promise<{ username: string; roles?: string[]; state?: string }> {
    return this.request(`${this.baseUrl}/user-management/users/${encodeURIComponent(username)}/roles`, {
      method: "PATCH",
      body: changes,
    });
  }

  async getCurrentFeatureAccess(): Promise<CurrentFeatureRolloutAccess> {
    return this.request(`${this.baseUrl}/feature-rollouts/me`);
  }

  async getFeatureRollout(featureKey: string): Promise<FeatureRolloutConfig> {
    return this.request(`${this.baseUrl}/feature-rollouts/${encodeURIComponent(featureKey)}`);
  }

  async updateFeatureRollout(featureKey: string, mode: FeatureRolloutMode): Promise<FeatureRolloutConfig> {
    return this.request(`${this.baseUrl}/feature-rollouts/${encodeURIComponent(featureKey)}`, {
      method: "PATCH",
      body: { mode },
    });
  }

  async searchFeatureRolloutUsers(
    featureKey: string,
    query: string,
    role: "" | "admin" | "developer" = ""
  ): Promise<FeatureRolloutSearchResponse> {
    const url = new URL(`${this.baseUrl}/feature-rollouts/${encodeURIComponent(featureKey)}/users`);
    if (query.trim().length > 0) {
      url.searchParams.set("query", query.trim());
    }
    if (role) {
      url.searchParams.set("role", role);
    }
    return this.request(url);
  }

  async grantFeatureRolloutUser(featureKey: string, email: string) {
    return this.request(
      `${this.baseUrl}/feature-rollouts/${encodeURIComponent(featureKey)}/users/${encodeURIComponent(email)}`,
      { method: "PUT" }
    );
  }

  async revokeFeatureRolloutUser(featureKey: string, email: string) {
    return this.request(
      `${this.baseUrl}/feature-rollouts/${encodeURIComponent(featureKey)}/users/${encodeURIComponent(email)}`,
      { method: "DELETE" }
    );
  }
}
