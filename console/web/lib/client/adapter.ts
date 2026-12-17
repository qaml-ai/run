import type { ApiError } from "./request";
import type {
  Admission, AdmissionQuery, AdmissionSummary, AdmissionSummaryQuery, Agent, Bounds, Events, EventsQuery,
  Experiment, ExperimentDetail, ExperimentResults, Goal, GoalsQuery, Issues, IssuesQuery, Limits, Me, People,
  PeopleQuery, PersonDetail, Poll, Runs, RunsQuery, RunsSummary, SessionDetail, SessionQuery, Sessions,
  SqlResult, Steps, StepsQuery, SummaryQuery,
} from "./types";

/**
 * Reads are standalone functions so hooks can pass them straight to useRead.
 * For runs and admissions, groupBy "day" means local YYYY-MM-DD calendar days. v2 takes
 * each bucket from a separate summary's totals between consecutive local midnights,
 * clipped to the half-open window. Days can be 23 or 25 hours. Whole-window totals
 * come from the original summary so distinct counts and percentiles remain accurate.
 */
export interface ConsoleApi {
  listRuns(query: RunsQuery, signal?: AbortSignal): Promise<Runs>;
  summarizeRuns(query: SummaryQuery, signal?: AbortSignal): Promise<RunsSummary>;
  listIssues(query: IssuesQuery, signal?: AbortSignal): Promise<Issues>;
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
  listSessions(query?: SessionQuery, signal?: AbortSignal): Promise<Sessions>;
  getSession(id: string, signal?: AbortSignal): Promise<SessionDetail>;
  /** The shell shares an unfiltered list across subscribers. */
  useSessionIndex(options: Poll & { enabled: boolean }): {
    data?: Sessions; loading: boolean; error?: ApiError; reload: () => Promise<void>;
  };
  listExperiments(query?: undefined, signal?: AbortSignal): Promise<Experiment[]>;
  getExperiment(id: string, signal?: AbortSignal): Promise<ExperimentDetail>;
  getExperimentResults(id: string, signal?: AbortSignal): Promise<ExperimentResults>;
  getMe(query?: undefined, signal?: AbortSignal): Promise<Me>;
  getLimits(query?: undefined, signal?: AbortSignal): Promise<Limits>;
}
