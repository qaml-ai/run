import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { toolImageKey, type ToolImageRef } from "../tool-images.ts";
import { parseMarker, type ImageReference } from "./image-request-marker.ts";

// Keep Pi's image shape so history exposes the original MIME type on tool
// results. Only server-produced blocks carry this field.
interface StoredPiImage extends ImageContent {
  imageRef: { tenantId: string; digest: string; size: number };
}

const IMAGE_MIME = /^image\/[a-zA-Z0-9.+-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;
const isStoredReference = Schema.is(Schema.Struct({
  tenantId: Schema.String,
  digest: Schema.String.check(Schema.isPattern(DIGEST)),
  size: Schema.Int.check(Schema.isGreaterThan(0)),
}));

class PiImageStorageError extends Schema.TaggedError<PiImageStorageError>()("PiImageStorageError", {
  cause: Schema.Defect(),
}) {}

export function readStoredPiImage(
  block: ImageContent,
  tenantId: string,
): Omit<ImageReference, "nonce"> | undefined {
  if (!("imageRef" in block)) return;
  const ref = (block as StoredPiImage).imageRef;
  if (
    block.data !== "" || !tenantId || !isStoredReference(ref) || ref.tenantId !== tenantId ||
    typeof block.mimeType !== "string" || !IMAGE_MIME.test(block.mimeType)
  ) {
    throw new Error("Invalid stored image reference");
  }
  return { key: toolImageKey(tenantId, ref), size: ref.size, mimeType: block.mimeType };
}

export function storedPiImage(
  tenantId: string,
  ref: Pick<ToolImageRef, "digest" | "size" | "contentType">,
): StoredPiImage {
  return {
    type: "image",
    mimeType: ref.contentType,
    data: "",
    imageRef: { tenantId, digest: ref.digest, size: ref.size },
  };
}

export const persistPiImageEffect = Effect.fn("PiImageStorage.persist")(function*(
  image: ImageContent,
  tenantId: string,
  bucket?: R2Bucket,
): Effect.fn.Return<ImageContent | TextContent, PiImageStorageError> {
  const { data, mimeType } = image;
  if (parseMarker(data)) return { type: "text", text: "[Image omitted: reserved request marker]" };

  // Discard extra fields from untrusted image blocks, including reference metadata.
  if (!bucket || !IMAGE_MIME.test(mimeType)) return { type: "image", data, mimeType };
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length) return yield* Effect.fail(new PiImageStorageError({ cause: new Error("Image has no data") }));
  const digest = createHash("sha256").update(bytes).digest("hex");
  yield* Effect.tryPromise({
    try: () => bucket.put(toolImageKey(tenantId, { digest }), bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: mimeType },
    }),
    catch: (cause) => new PiImageStorageError({ cause }),
  });
  return storedPiImage(tenantId, { digest, size: bytes.length, contentType: mimeType });
});

export function persistPiImage(
  image: ImageContent,
  tenantId: string,
  bucket?: R2Bucket,
): Promise<ImageContent | TextContent> {
  return Effect.runPromise(persistPiImageEffect(image, tenantId, bucket).pipe(Effect.mapError(error => error.cause)));
}
