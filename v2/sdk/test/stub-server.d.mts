export declare const STUB_KEY: string;
export interface StubServer {
  url: string;
  key: string;
  requests: { method: string; path: string; search: string; ifNoneMatch?: string; traceparent?: string; body?: Record<string, unknown> }[];
  /** Stored credentials by key; `value` is kept only so tests can check what arrived. */
  credentials: Map<string, { record: Record<string, unknown>; value?: string }>;
  close(): Promise<void>;
}
export declare function startStub(options?: { port?: number; host?: string }): Promise<StubServer>;
