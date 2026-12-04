export interface ToolImageRef {
  digest: string;
  contentType: string;
  size: number;
  width: number;
  height: number;
}

export function toolImageContent(value: unknown): unknown[] | undefined {
  if (!value || typeof value !== "object" || !("content" in value) || !Array.isArray(value.content)) return;
  return value.content.some((block: unknown) =>
    !!block && typeof block === "object" && "type" in block && block.type === "image",
  ) ? value.content : undefined;
}

export function toolImageKey(tenantId: string, ref: Pick<ToolImageRef, "digest">): string {
  return `${tenantId}/tool-images/${ref.digest}`;
}
