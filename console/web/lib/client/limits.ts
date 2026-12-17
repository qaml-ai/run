import { api } from "./api";
import { useRead } from "./request";
import type { Poll } from "./types";

export const useLimits = (options?: Poll) => useRead(api.getLimits, undefined, options);
