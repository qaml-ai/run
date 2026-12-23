import {
  isCustomVmResource, isVmSize, maxVmIdleTimeoutS, vmSizeKey, vmUsdPerSecond,
  type CustomVmSize, type NamedVmSize, type VmSize,
} from "../../../v2/shared/vm-size";
import type { SandboxConfig } from "./api";

export type SizeDraft = {
  size: NamedVmSize | null | Record<keyof CustomVmSize, string>;
  resetIdle?: boolean;
};

export type SizeEdit = { instanceType: VmSize | null; idleTimeoutSeconds?: null };

export const sizeFields = [
  { key: "vcpu", label: "vCPU" },
  { key: "memoryMib", label: "Memory (MiB)" },
  { key: "diskMb", label: "Disk (MB)" },
] as const;

export const commandPrice = (size: VmSize) =>
  `$${vmUsdPerSecond(size).toFixed(12).replace(/0+$/, "")} per second while commands run.`;

export function sizeSummary(size: VmSize) {
  if (!isVmSize(size)) return "Unsupported sandbox size. Choose a size before starting a session.";
  const label = typeof size === "string" ? size : `${size.vcpu} vCPU · ${size.memoryMib} MiB · ${size.diskMb} MB`;
  return `${label} · ${commandPrice(size)}`;
}

export function sizeDraft(size?: VmSize | null): SizeDraft {
  if (!size || typeof size === "string") return { size: size ?? null };
  return { size: { vcpu: String(size.vcpu), memoryMib: String(size.memoryMib), diskMb: String(size.diskMb) } };
}

// A size edit is merged into the latest sandbox at save time. Sending a partial sandbox would clear the
// environment, services, idle timeout and prewarm settings. Never shorten a saved timeout without asking.
export function parseSize(saved?: SandboxConfig | null, draft?: SizeDraft) {
  // Older definitions could store unvalidated sizes. Show an error until the user chooses a replacement.
  const unsupported = saved?.instanceType != null && !isVmSize(saved.instanceType);
  const { size } = draft ?? sizeDraft(unsupported ? null : saved?.instanceType);
  const errors = new Set<keyof CustomVmSize>();
  let instanceType: VmSize | null;
  if (size && typeof size === "object") {
    instanceType = { vcpu: Number(size.vcpu), memoryMib: Number(size.memoryMib), diskMb: Number(size.diskMb) };
    for (const { key } of sizeFields) if (!isCustomVmResource(key, instanceType[key])) errors.add(key);
  } else instanceType = size;
  const changed = !!draft && !errors.size && (unsupported || vmSizeKey(instanceType) !== vmSizeKey(saved?.instanceType));
  const maxIdle = changed && instanceType ? maxVmIdleTimeoutS(instanceType) : undefined;
  const conflict = maxIdle !== undefined && (saved?.idleTimeoutSeconds ?? 0) > maxIdle;
  const invalid = errors.size > 0 || (conflict && !draft?.resetIdle) || (unsupported && !draft);
  const edit: SizeEdit | undefined = changed && !invalid
    ? { instanceType, ...(conflict ? { idleTimeoutSeconds: null } : {}) }
    : undefined;
  return { size, instanceType, errors, invalid, edit, unsupported: unsupported && !draft, idleLimit: conflict ? maxIdle : undefined };
}
