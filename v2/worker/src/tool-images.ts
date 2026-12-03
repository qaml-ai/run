import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BadRequestError } from "./effect/errors.ts";

export interface ToolImageRef {
  digest: string;
  contentType: string;
  size: number;
  width: number;
  height: number;
}

const isImageType = Schema.is(Schema.Literal("image"));

export const toolImageContentEffect = Effect.fn("ToolImages.content")(function*(value: { content: unknown }) {
  const { content } = value;
  if (!Array.isArray(content)) {
    return yield* new BadRequestError({ code: "invalid_tool_content", message: "Tool content must be an array" });
  }
  return content.some((block: unknown) =>
    !!block && typeof block === "object" && "type" in block && isImageType(block.type),
  ) ? content : undefined;
});

export function toolImageContent(value: unknown): unknown[] | undefined {
  if (!value || typeof value !== "object" || !("content" in value)) return;
  return Effect.runSync(toolImageContentEffect(value).pipe(Effect.orElseSucceed(() => undefined)));
}

export function toolImageKey(tenantId: string, ref: Pick<ToolImageRef, "digest">): string {
  return `${tenantId}/tool-images/${ref.digest}`;
}
