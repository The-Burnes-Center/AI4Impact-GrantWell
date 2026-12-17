import { AppConfig } from "../types/app";
import type { GrantOption } from "../types/nofo";
import { requestJson } from "./request";

/** The user-profile function cuts longer department, organization and role values (MAX_FIELD). */
export const PROFILE_FIELD_MAX_LENGTH = 200;

export interface UserProfile {
  agency: string;
  organization: string;
  jobTitle: string;
  /** Empty when unset or when the deployment asks no Region question. */
  region: string;
  state: string;
  profileComplete: boolean;
}

/** The profile on a deployment with the structured profile step (PROFILE_FORM). */
export interface FormProfile {
  /** Empty for a profile saved by the old form, which then counts as incomplete. */
  applicantType: string;
  /** The typed organization name or the chosen entity; empty when the type asks neither. */
  organization: string;
  jobTitle: string;
  locations: string[];
  state: string;
  profileComplete: boolean;
}

export type UserProfileInput = Pick<
  UserProfile,
  "agency" | "organization" | "jobTitle"
> & { region?: string };

export type FormProfileInput = Pick<FormProfile, "applicantType" | "organization" | "jobTitle" | "locations">;

export interface RecentlyViewedItem extends GrantOption {
  /** ISO-8601, except pre-sync rows which hold an already-formatted localized string. */
  lastViewed: string;
}

export class UserProfileClient {
  private readonly API: string;

  constructor(appConfig: AppConfig) {
    this.API = appConfig.httpEndpoint;
  }

  async getProfile(): Promise<UserProfile & Partial<FormProfile>> {
    return requestJson(`${this.API}/user-profile`);
  }

  async updateProfile(profile: UserProfileInput | FormProfileInput): Promise<UserProfile & Partial<FormProfile>> {
    return requestJson(`${this.API}/user-profile`, { method: "PUT", body: profile, messageFrom: ["message"] });
  }

  async getRecentlyViewed(): Promise<RecentlyViewedItem[]> {
    const body = await requestJson<{ items?: RecentlyViewedItem[] }>(`${this.API}/user-profile/recently-viewed`);
    return body.items ?? [];
  }

  /** `replace` overwrites what other devices recorded; correct only when pruning. */
  async putRecentlyViewed(
    items: RecentlyViewedItem[],
    mode: "merge" | "replace" = "merge"
  ): Promise<RecentlyViewedItem[]> {
    const body = await requestJson<{ items?: RecentlyViewedItem[] }>(`${this.API}/user-profile/recently-viewed`, {
      method: "PUT",
      body: { items, mode },
    });
    return body.items ?? [];
  }
}
