import { api, ApiError } from "../../api";

export async function request<T>(path: string, signal?: AbortSignal, options?: Parameters<typeof api<T>>[1]) {
  try {
    return await api<T>(path, { ...options, signal });
  } catch (error) {
    if (error instanceof ApiError || signal?.aborted) throw error;
    throw new ApiError(0, String(error));
  }
}
