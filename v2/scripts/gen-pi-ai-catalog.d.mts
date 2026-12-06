/** Writes and checks worker/src/pi-ai-catalog.generated.ts and pi-ai-openai-ids.generated.ts (gen-pi-ai-catalog.mjs). */
export declare const CATALOG_FILE: string;
export declare const OPENAI_IDS_FILE: string;
export declare const PI_AI_PROVIDERS: ReadonlyArray<readonly [provider: string, module: string, exportName: string]>;
/** Each provider's pi-ai models (`Record<id, Model>`), in PI_AI_PROVIDERS order. */
export declare function loadPiAiCatalogs(): Promise<Array<[provider: string, models: Record<string, unknown>]>>;
export declare function compactRow(provider: string, model: unknown): unknown[];
/** The generated files' contents, by absolute path. */
export declare function renderFiles(): Promise<Record<string, string>>;
