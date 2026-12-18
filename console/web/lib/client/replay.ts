import { api } from "./api";
import { useRead } from "./request";
import type { Poll, RunQuery } from "./types";

export const { listReplayPoints, startReplay, getReplay, cancelReplay } = api;
export const useReplayPoints = (query: RunQuery | undefined) => useRead(listReplayPoints, query!, undefined, !!query);
export const useReplay = (id: string | undefined, options?: Poll) => useRead(getReplay, id!, options, id !== undefined);
