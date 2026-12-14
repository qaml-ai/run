import * as z from "zod";
import { lazy } from "../lib/lazy.ts";

export const VOICE_LIMITS = {
  maxMinutes: { default: 30, min: 1, max: 720 },
  perTenant: 50,
  metadataBytes: 4096,
  speakers: 50,
  speakerNameChars: 40,
};

/**
 * The voice API's schemas, built on first use (lib/lazy.ts): VoiceCallDO is exported by the Worker's entry, so these
 * would otherwise be built at every cold isolate's start.
 */
export const voiceSchemas = lazy(() => {
  const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

  const callMetadata = z
    .record(z.string(), z.unknown())
    .refine((value) => byteLength(JSON.stringify(value)) <= VOICE_LIMITS.metadataBytes, "metadata must be at most 4 KB of JSON");

  const callSpeakers = z
    .record(z.string().min(1).max(100), z.string().min(1).max(VOICE_LIMITS.speakerNameChars))
    .refine((value) => Object.keys(value).length <= VOICE_LIMITS.speakers, `speakers must name at most ${VOICE_LIMITS.speakers} users`);

  const VoiceCallInput = z
    .strictObject({
      agent: z.string().regex(/^agt_[a-zA-Z0-9_-]{4,64}$/, "agent must be a valid agent id"),
      provider: z.enum(["openai", "elevenlabs"]),
      model: z.string().optional(),
      voice: z.string().optional(),
      instructions: z.string().max(8_000).optional(),
      language: z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i).optional(),
      subject: z.string().min(1).max(200).refine((value) => !!value.trim(), "subject is required").optional(),
      bucket: z.string().optional(),
      context: z.record(z.string(), z.unknown()).optional(),
      keyScope: z.string().min(1).max(100).optional(),
      maxMinutes: z.number().int().min(VOICE_LIMITS.maxMinutes.min).max(VOICE_LIMITS.maxMinutes.max).optional(),
      spendLimitUsd: z.number().finite().min(0).optional(),
      metadata: callMetadata.optional(),
      speakers: callSpeakers.optional(),
      interruptResponse: z.boolean().optional(),
      sdp: z
        .string()
        .min(1)
        .max(64 * 1024)
        .refine((value) => byteLength(value) <= 64 * 1024, "sdp must be at most 64 KB")
        .optional(),
    })
    .refine((value) => value.provider !== "openai" || value.sdp !== undefined, {
      path: ["sdp"],
      message: "sdp is required for OpenAI calls",
    });

  const VoiceCallUpdate = z.strictObject({
    speakers: callSpeakers.optional(),
    metadata: callMetadata.optional(),
  });

  const VoiceTranscriptInput = z.strictObject({
    speaker: z.string().min(1).max(100),
    text: z.string().min(1).max(4_000),
    seconds: z.number().min(0).max(600).optional(),
    startedAt: z.number().min(0).optional(),
    endedAt: z.number().min(0).optional(),
  });

  const VoiceCallEndInput = z.strictObject({
    reason: z.string().max(100).optional(),
  });
  return { VoiceCallInput, VoiceCallUpdate, VoiceTranscriptInput, VoiceCallEndInput };
});
type VoiceSchemas = ReturnType<typeof voiceSchemas>;
export type VoiceCallInput = z.output<VoiceSchemas["VoiceCallInput"]>;
export interface VoiceCall {
  id: string;
  state: "connecting" | "live" | "ending" | "ended";
  provider: "openai" | "elevenlabs";
  model: string;
  voice: string;
  agent: string;
  subject: string;
  startedAt: number | null;
  endedAt: number | null;
  expiresAt: number;
  maxMinutes: number;
  spendLimitUsd?: number | null;
  reason: string | null;
  turns: number;
  asks: number;
  audioSeconds: number;
  costUsd: number;
  metadata: Record<string, unknown>;
  speakers: Record<string, string>;
}
export interface VoiceCallCreated extends VoiceCall {
  connect: { sdpAnswer: string } | { signedUrl: string; conversationId: string };
}
export type VoiceCallUpdate = z.output<VoiceSchemas["VoiceCallUpdate"]>;
export type VoiceTranscriptInput = z.output<VoiceSchemas["VoiceTranscriptInput"]>;
export type VoiceCallEndInput = z.output<VoiceSchemas["VoiceCallEndInput"]>;
