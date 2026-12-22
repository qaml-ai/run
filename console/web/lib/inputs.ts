import { elicitation, questionOf } from "./elicitation";
import { requester } from "./requester";
import type { PendingInputView } from "./api";

/** What an input asks, as one line: the question, or the tool it wants to run. */
export function inputText(input: Pick<PendingInputView, "kind" | "prompt">): string {
  const prompt = input.prompt ?? {};
  if (input.kind === "question" && prompt.clientTool !== true) return questionOf(prompt) || (elicitation(prompt)?.mode === "url" ? "Asked for a sign-in" : "Asked a question");
  if (prompt.clientTool === true && typeof prompt.tool === "string") return `Waiting for the result of ${prompt.tool}`;
  if (input.kind === "approval" && typeof prompt.tool === "string") {
    const summary = typeof prompt.summary === "string" && prompt.summary.trim();
    const text = summary || `Wants to run ${prompt.tool}`;
    const person = requester(prompt.person);
    return person ? `${text} · Requested by ${person.name ? person.name + " (" + person.id + ")" : person.id}` : text;
  }
  if (typeof prompt.message === "string" && prompt.message.trim()) return prompt.message.trim();
  return input.kind === "approval" ? "Wants an approval to go on" : "Asked a question";
}
