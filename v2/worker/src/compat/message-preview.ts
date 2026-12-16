export interface TextUpdate {
  text: string;
  reset: boolean;
}

/** A reset covers the whole run. Each vendor message covers just the current generation. */
export function textUpdate(event?: { type?: string; data?: Record<string, unknown> }): TextUpdate | null {
  const data = event?.data;
  if (event?.type === "text_delta" && typeof data?.delta === "string") return { text: data.delta, reset: false };
  if (event?.type !== "text_reset" || typeof data?.text !== "string") return null;
  const start = typeof data.generationTextStart === "number" ? data.generationTextStart : 0;
  return { text: data.text.slice(start), reset: true };
}

/**
 * OpenAI and CMA deltas are append-only. After a rewind, resume sending once the preview catches
 * up. If it diverges, the same item's output_text.done or agent.message replaces the preview.
 */
export class MessagePreview {
  text = "";
  sent = "";

  update({ text, reset }: TextUpdate): string {
    const appending = !reset && this.text === this.sent;
    this.text = reset ? text : this.text + text;
    if (!appending && !this.text.startsWith(this.sent)) return "";
    const delta = appending ? text : this.text.slice(this.sent.length);
    this.sent = this.text;
    return delta;
  }
}
