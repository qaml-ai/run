import { api } from "./api";
import { useRead } from "./request";
import type { Poll } from "./types";

export const { getMe } = api;
export const useMe = (options?: Poll) => useRead(getMe, undefined, options);
