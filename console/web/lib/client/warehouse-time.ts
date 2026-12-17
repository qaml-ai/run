// Basin can return UTC timestamps without a zone and with a space instead of T.
export function warehouseTimestamp(value: string | null) {
  if (!value) return null;
  const iso = value.replace(" ", "T");
  const ms = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : iso + "Z");
  return Number.isFinite(ms) ? ms : null;
}

/** A missing timestamp on a required column makes the row unusable. */
export function requireWarehouseTime(value: string) {
  const ms = warehouseTimestamp(value);
  if (ms === null) throw new Error("Invalid warehouse timestamp");
  return ms;
}
