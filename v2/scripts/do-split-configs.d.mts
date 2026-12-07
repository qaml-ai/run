/** The Durable Object transfer's per-step Wrangler configs (do-split-configs.mjs). */
type Config = Record<string, any>;
export type SplitName = "camelfs" | "tenant";
export interface SplitSpec {
  script: SplitName;
  moved: Record<string, string>;
  containerClass: string | null;
}
export declare const SPLITS: Record<SplitName, SplitSpec>;
export declare const MOVED: Record<"CamelfsLineageDO" | "CamelfsContainerDO", string>;
export declare function parseJsonc(text: string): Config;
/** Problems with the committed end-state pair (empty when it has the shape every step assumes). */
export declare function checkEndState(main: Config, target: Config, split?: SplitName | SplitSpec): string[];
/** Rewrites a peer Worker config's bindings for the split's moved classes to point at `ownerScript`. */
export declare function rebindPeerConfig(peer: Config, ownerScript: string, split?: SplitName | SplitSpec): Config;
/** The config one deploy of the transfer uses, and which of the two scripts it deploys. */
export declare function stepConfig(
  step: string,
  main: Config,
  target: Config,
  split?: SplitName | SplitSpec,
): { script: "main" | SplitName; config: Config };
