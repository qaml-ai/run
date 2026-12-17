import { accountSignal } from "../account-session";
import { api, ApiError } from "../api";

// Share four slots across cards, goals and list rows. Reserve the next slot for
// the oldest waiter before letting another page of the same read start.
const waiting: (() => void)[] = [];
let active = 0;

async function read<T>(send: () => Promise<T>, signal?: AbortSignal | null) {
  if (active < 4) active++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    signal?.throwIfAborted();
    return await send();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

export async function request<T>(path: string, signal?: AbortSignal, options?: Parameters<typeof api<T>>[1]) {
  const send = () => api<T>(path, { ...options, signal });
  try {
    // Warehouse reads use POST. Writes and long-lived event streams never wait for or occupy a slot.
    const method = options?.method ?? (options?.body === undefined ? "GET" : "POST");
    const query = method === "GET" || path.endsWith("/analytics/sql");
    return await (query && !options?.read ? read(send, accountSignal(signal)) : send());
  } catch (error) {
    if (error instanceof ApiError || signal?.aborted) throw error;
    throw new ApiError(0, String(error));
  }
}
