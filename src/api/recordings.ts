// Recording operations: one method per spec operation, a thin layer over the HTTP core.
import { apiPath, type Http } from "./http.js";
import type { InsightContent, Recording, RecordingsPage } from "./types.js";

/** Query filters shared by the four recordings list operations (spec parameter names). */
export interface RecordingFilters {
  from?: string;
  to?: string;
  ownersUpns?: readonly string[];
  participants?: readonly string[];
  sharedExternalOnly?: boolean;
  sharedWithOrgOnly?: boolean;
  includeFailed?: boolean;
  meetingStatus?: "ready" | "edit";
  systemMeetingId?: string;
  withContent?: boolean;
  limit?: number;
  page?: number;
  sortBy?: "startTime" | "creatorName" | "subject";
  sortDirection?: 1 | -1;
}

export interface RecordingsApi {
  listRecordings(filters?: RecordingFilters): Promise<RecordingsPage>;
  listUserRecordings(upn: string, filters?: RecordingFilters): Promise<RecordingsPage>;
  listRecordingsWithInsights(filters?: RecordingFilters): Promise<RecordingsPage>;
  listUserRecordingsWithInsights(upn: string, filters?: RecordingFilters): Promise<RecordingsPage>;
  getRecording(id: string): Promise<Recording>;
  getRecordingWithInsights(id: string): Promise<Recording>;
  getInsightContent(id: string, insightId: string): Promise<InsightContent>;
  getTemplateContent(id: string, templateId: string): Promise<InsightContent>;
  /** Raw WebVTT text. */
  getTranscript(id: string): Promise<string>;
  /** HTTP status of the transcript request; the body is cancelled unread. */
  probeTranscript(id: string): Promise<number>;
}

/**
 * Builds the recording methods over one shared `Http`. The log methods follow the same
 * pattern, so tools take a single client object: `{ ...createRecordingsApi(http), ...logs }`.
 * Methods are async so an invalid path parameter rejects instead of throwing synchronously.
 */
export function createRecordingsApi(http: Pick<Http, "request">): RecordingsApi {
  return {
    listRecordings: async (filters = {}) =>
      http.request<RecordingsPage>("/recordings", { ...filters }),
    listUserRecordings: async (upn, filters = {}) =>
      http.request<RecordingsPage>(apiPath`/recordings/user/${upn}`, { ...filters }),
    listRecordingsWithInsights: async (filters = {}) =>
      http.request<RecordingsPage>("/recordings/insights", { ...filters }),
    listUserRecordingsWithInsights: async (upn, filters = {}) =>
      http.request<RecordingsPage>(apiPath`/recordings/insights/user/${upn}`, { ...filters }),
    getRecording: async (id) => http.request<Recording>(apiPath`/recordings/${id}`),
    getRecordingWithInsights: async (id) =>
      http.request<Recording>(apiPath`/recordings/${id}/insights`),
    getInsightContent: async (id, insightId) =>
      http.request<InsightContent>(apiPath`/recordings/${id}/insights/${insightId}`),
    getTemplateContent: async (id, templateId) =>
      http.request<InsightContent>(apiPath`/recordings/${id}/templates/${templateId}`),
    getTranscript: async (id) =>
      http.request<string>(apiPath`/recordings/${id}/transcript`, {}, { accept: "text/vtt" }),
    probeTranscript: async (id) =>
      http.request<number>(
        apiPath`/recordings/${id}/transcript`,
        {},
        { accept: "text/vtt", statusOnly: true },
      ),
  };
}
