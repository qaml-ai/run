export declare const STUB_KEY: string;
export interface StubServer {
  url: string;
  key: string;
  requests: { method: string; path: string; search: string; ifNoneMatch?: string }[];
  close(): Promise<void>;
}
export declare function startStub(options?: { port?: number; host?: string }): Promise<StubServer>;
