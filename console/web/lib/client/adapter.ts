import type { ApiError } from "./request";
import type {
  Admission, AdmissionQuery, AdmissionSummary, AdmissionSummaryQuery, Agent, Bounds, Budget, Events, EventsQuery,
  Experiment, ExperimentDetail, ExperimentResults, Goal, GoalsQuery, History, HistoryQuery, Issue, IssueDetail,
  IssueDetailQuery, IssueGroups, IssueGroupsQuery, IssueRuns, IssueRunsQuery, Issues, IssuesQuery, Limits, Me, Model,
  ModelsQuery, People, PeopleQuery, PersonDetail, Poll, RecordedRuns, RecordedRunsQuery, Replay, ReplayPoint, ReplayStart,
  RunErrorsQuery, RunLookup, RunQuery,
  Runs, RunsQuery, RunsSummary, RunStepError, ResetSessionModels, SessionDetail, SessionModelResult, SessionQuery, SessionRun, Sessions, SqlResult, Steps,
  SlotHistory, SlotHistoryQuery, StepsQuery, SummaryQuery,
  AttachedFile, InputAnswer, PendingInput, SendMessageOptions, SessionEvent, SessionHistory, SessionHistoryQuery, SessionSchedule,
} from "./types";

export type UsageQuery = { days: number; by?: "session" };

/**
 * Reads are standalone functions so hooks can pass them straight to useRead.
 * For runs and admissions, groupBy "day" uses one analytics SQL query per series.
 * A CASE over event timestamps uses literal local-midnight boundaries, clipped to [since, until).
 * Local YYYY-MM-DD days can be 23 or 25 hours. SQL sees terminal runs at event time. The
 * summary endpoint counts by start time and supplies whole-window totals and percentiles.
 * SQL cannot compute daily percentiles, so those values are null. Ignore UTC summary groups.
 * A 503 leaves groups empty and marks coverage.unavailableTables. In v3 the series reports
 * its own SQL coverage. A start-time index total can differ from the sum of the days.
 */
export interface ConsoleApi {
  listRuns(query: RunsQuery, signal?: AbortSignal): Promise<Runs>;
  summarizeRuns(query: SummaryQuery, signal?: AbortSignal): Promise<RunsSummary>;
  /** Only the legacy adapter needs a session before it can look up a run. */
  requiresRunSession?: boolean;
  getRun(query: RunLookup, signal?: AbortSignal): Promise<SessionRun>;
  listHistory(query: HistoryQuery, signal?: AbortSignal): Promise<History>;
  listReplayPoints(query: RunQuery, signal?: AbortSignal): Promise<ReplayPoint[]>;
  startReplay(query: RunQuery, body: ReplayStart): Promise<{ id: string }>;
  getReplay(id: string, signal?: AbortSignal): Promise<Replay>;
  cancelReplay(id: string): Promise<void>;
  findRuns(query: RecordedRunsQuery, signal?: AbortSignal): Promise<RecordedRuns>;
  listRunErrors(query: RunErrorsQuery, signal?: AbortSignal): Promise<RunStepError[]>;
  listIssues(query: IssuesQuery, signal?: AbortSignal): Promise<Issues>;
  listIssueGroups(query: IssueGroupsQuery, signal?: AbortSignal): Promise<IssueGroups>;
  getIssueDetail(query: IssueDetailQuery, signal?: AbortSignal): Promise<IssueDetail>;
  listIssueRuns(query: IssueRunsQuery, signal?: AbortSignal): Promise<IssueRuns>;
  getIssue(id: string, signal?: AbortSignal): Promise<Issue>;
  /** Resolve, ignore or reopen an issue for the whole team. v3 only. */
  setIssueState(id: string, state: "open" | "resolved" | "ignored", signal?: AbortSignal): Promise<Issue>;
  sql<Row>(query: string, limit: number, signal?: AbortSignal): Promise<SqlResult<Row>>;
  isAnalyticsUnavailable(error: unknown): boolean;
  literal(value: string): string;
  timeFilter(window: Bounds): string;
  listSteps(query: StepsQuery, signal?: AbortSignal): Promise<Steps>;
  listAdmissionEvents(query: AdmissionQuery, signal?: AbortSignal): Promise<Admission>;
  summarizeAdmission(query: AdmissionSummaryQuery, signal?: AbortSignal): Promise<AdmissionSummary>;
  listPeople(query: PeopleQuery, signal?: AbortSignal): Promise<People>;
  getPerson(id: string, signal?: AbortSignal): Promise<PersonDetail>;
  listGoals(query?: GoalsQuery, signal?: AbortSignal): Promise<Goal[]>;
  getGoal(slug: string, signal?: AbortSignal): Promise<Goal>;
  listEvents(query: EventsQuery, signal?: AbortSignal): Promise<Events>;
  listAgents(query?: undefined, signal?: AbortSignal): Promise<Agent[]>;
  getAgent(slug: string, signal?: AbortSignal): Promise<Agent>;
  /** Delete the agent. Its sessions stay. */
  deleteAgent(slug: string): Promise<void>;
  resetSessionModels(body: ResetSessionModels, signal?: AbortSignal): Promise<SessionModelResult>;
  listSessions(query?: SessionQuery, signal?: AbortSignal): Promise<Sessions>;
  getSession(id: string, signal?: AbortSignal): Promise<SessionDetail>;
  getSessionHistory(query: SessionHistoryQuery, signal?: AbortSignal): Promise<SessionHistory>;
  listSessionRuns(id: string, signal?: AbortSignal): Promise<SessionRun[]>;
  listPendingInputs(id: string, signal?: AbortSignal): Promise<PendingInput[]>;
  answerInput(sessionId: string, inputId: string, answer: InputAnswer, options?: { keepalive?: boolean }): Promise<SessionRun>;
  cancelRun(sessionId: string, runId: string): Promise<SessionRun>;
  sendMessage(sessionId: string, text: string, files?: AttachedFile[], options?: SendMessageOptions): Promise<SessionRun>;
  followSession(sessionId: string, onEvent: (event: SessionEvent) => void, signal: AbortSignal): Promise<void>;
  listSessionEvents(query: { id: string; runId: string; after?: number }, signal?: AbortSignal): Promise<SessionEvent[]>;
  listSessionSchedules(id: string, signal?: AbortSignal): Promise<SessionSchedule[]>;
  /** The shell shares an unfiltered list across subscribers. */
  useSessionIndex(options: Poll & { enabled: boolean }): {
    data?: Sessions; loading: boolean; error?: ApiError; reload: () => Promise<void>;
  };
  listExperiments(query?: undefined, signal?: AbortSignal): Promise<Experiment[]>;
  getExperiment(id: string, signal?: AbortSignal): Promise<ExperimentDetail>;
  getExperimentResults(id: string, signal?: AbortSignal): Promise<ExperimentResults>;
  getMe(query?: undefined, signal?: AbortSignal): Promise<Me>;
  getLimits(query?: undefined, signal?: AbortSignal): Promise<Limits>;
  getSlotHistory(query: SlotHistoryQuery, signal?: AbortSignal): Promise<SlotHistory>;
  getBudget(query?: undefined, signal?: AbortSignal): Promise<Budget>;
  modelCatalog(query: { include?: "unavailable"; keyScope?: string }, signal?: AbortSignal): Promise<import("../api").Model[]>;
  /** Models the account can call now, matching `q` in the id or an alias when given. */
  listModels(query?: ModelsQuery, signal?: AbortSignal): Promise<Model[]>;
}

/** Both versions send asynchronously and omit empty attachment lists. */
export function messageBody(text: string, files?: AttachedFile[], options?: SendMessageOptions) {
  return { ...options, prompt: text, wait: false as const, ...(files?.length && { files }) };
}
