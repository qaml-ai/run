import { getPerson } from "@/lib/client/people";
import { useRead } from "@/lib/client/request";
import { listSessionRuns } from "@/lib/client/sessions";

/** The session's own run records: the index has no inputs, so approvals and denials come from here. */
export const useSessionRecords = (id: string) => useRead(listSessionRuns, id);

/** The person the session is for, once a run names them. */
export const usePersonDetail = (id?: string) => useRead(getPerson, id ?? "", {}, !!id);
