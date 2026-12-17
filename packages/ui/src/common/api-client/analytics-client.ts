import { AppConfig } from "../types/app";
import { requestJson } from "./request";

export type AnalyticsWindow = 7 | 30 | 90;

export interface StateUsage {
  state: string;
  stateName: string;
  registered: number;
  active: number;
}

export interface RankedItem {
  label: string;
  count: number;
}

export interface ApplicantTypeUsage {
  applicantType: string;
  state: string;
  events: number;
}

export interface AgencyUsage {
  agency: string;
  state: string;
  events: number;
}

export interface DraftFunnelStage {
  stage: string;
  count: number;
}

export interface DraftFunnel {
  stages: DraftFunnelStage[];
  total: number;
  completed: number;
  abandoned: number;
  completionRate: number;
}

export interface AnalyticsData {
  window: AnalyticsWindow;
  generatedAt: string;
  usersByState: StateUsage[];
  totalRegistered: number;
  activeUsers: number;
  topSearches: RankedItem[];
  topViewedNofos: RankedItem[];
  topPursuedNofos: RankedItem[];
  draftsCreated: number;
  draftsDownloaded: number;
  draftsCompleted: number;
  usageByAgency: AgencyUsage[];
  /** Grouped by the structured profile step's applicant type; absent from older backends. */
  usageByApplicantType?: ApplicantTypeUsage[];
  draftFunnel: DraftFunnel;
}

export class AnalyticsClient {
  private readonly API: string;

  constructor(appConfig: AppConfig) {
    this.API = appConfig.httpEndpoint;
  }

  async getAnalytics(
    windowDays: AnalyticsWindow,
    state?: string
  ): Promise<AnalyticsData> {
    const url = new URL(`${this.API}/admin/analytics`);
    url.searchParams.append("window", String(windowDays));
    if (state) {
      url.searchParams.append("state", state);
    }
    return requestJson(url, { messageFrom: ["message", "error"] });
  }
}
