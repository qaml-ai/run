import { formatUsd } from "@/lib/format";

/** Money in a row or a breakdown: mono, tabular. */
export const Money = ({ usd }: { usd: number | null | undefined }) => <span className="font-mono tabular-nums">{formatUsd(usd)}</span>;
