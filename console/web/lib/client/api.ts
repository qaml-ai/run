import type { ConsoleApi } from "./adapter";
import { v2Api } from "./v2/adapter";

export const api: ConsoleApi = v2Api;
