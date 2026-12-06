/** The Durable Object transfer's per-step Wrangler configs (do-split-configs.mjs). */
type Config = Record<string, any>;
export declare const MOVED: Record<"CamelfsLineageDO" | "CamelfsContainerDO", string>;
export declare function parseJsonc(text: string): Config;
/** Problems with the committed end-state pair (empty when it has the shape every step assumes). */
export declare function checkEndState(main: Config, camelfs: Config): string[];
/** The config one deploy of the transfer uses, and which of the two scripts it deploys. */
export declare function stepConfig(step: string, main: Config, camelfs: Config): { script: "main" | "camelfs"; config: Config };
