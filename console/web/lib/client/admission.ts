import { api } from "./api";
import { useRead } from "./request";
import type { AdmissionQuery, AdmissionSummaryQuery, Poll } from "./types";

export const { listAdmissionEvents, summarizeAdmission } = api;
export const useAdmissionEvents = (query: AdmissionQuery, options?: Poll) => useRead(listAdmissionEvents, query, options);
export const useAdmissionSummary = (query: AdmissionSummaryQuery, options?: Poll) => useRead(summarizeAdmission, query, options);
