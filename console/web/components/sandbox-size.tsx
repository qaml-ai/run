import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { commandPrice, parseSize, sizeDraft, sizeFields, type SizeDraft } from "@/lib/sandbox-size";
import type { SandboxConfig } from "@/lib/api";
import { CUSTOM_VM_LIMITS, isVmSize, VM_SIZES, VM_SIZE_SPECS } from "../../../v2/shared/vm-size";

export function SandboxSize({ saved, draft, onChange }: {
  saved?: SandboxConfig | null;
  draft?: SizeDraft;
  onChange: (draft: SizeDraft) => void;
}) {
  const id = useId();
  const { size, instanceType, errors, idleLimit, unsupported } = parseSize(saved, draft);
  const custom = size && typeof size === "object" ? size : undefined;

  function choose(value: string) {
    if (value !== "custom") return onChange(sizeDraft(VM_SIZES.find(name => name === value)));
    if (typeof saved?.instanceType === "object" && isVmSize(saved.instanceType)) return onChange(sizeDraft(saved.instanceType));
    if (typeof size === "string") {
      const spec = VM_SIZE_SPECS[size];
      return onChange(sizeDraft({ vcpu: spec.vcpu, memoryMib: spec.memoryGib * 1024, diskMb: spec.diskGb * 1000 }));
    }
    onChange({ size: { vcpu: "", memoryMib: "", diskMb: "" } });
  }

  return (
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id}>Sandbox size</Label>
      <Select value={unsupported ? "unsupported" : typeof size === "string" ? size : custom ? "custom" : "default"} onValueChange={choose}>
        <SelectTrigger id={id} className="w-full min-w-0"><SelectValue /></SelectTrigger>
        <SelectContent>
          {unsupported && <SelectItem value="unsupported" disabled>Unsupported size. Choose another.</SelectItem>}
          <SelectItem value="default">Deployment default</SelectItem>
          {VM_SIZES.map(name => {
            const spec = VM_SIZE_SPECS[name];
            return (
              <SelectItem key={name} value={name}>
                {name} · {spec.vcpu} vCPU · {spec.memoryGib} GiB · {spec.diskGb} GB
              </SelectItem>
            );
          })}
          <SelectItem value="custom">Custom</SelectItem>
        </SelectContent>
      </Select>
      {custom && (
        <div className="grid gap-3 sm:grid-cols-3">
          {sizeFields.map(({ key, label }) => {
            const field = `${id}-${key}`;
            const { minimum, maximum } = CUSTOM_VM_LIMITS[key];
            const invalid = errors.has(key);
            return (
              <div key={key} className="grid content-start gap-1">
                <Label htmlFor={field}>{label}</Label>
                <Input id={field} type="number" min={minimum} max={maximum} step={key === "vcpu" ? "any" : 1}
                  className="tabular-nums" aria-invalid={invalid || undefined} aria-describedby={`${field}-range`}
                  value={custom[key]} onChange={event => onChange({ size: { ...custom, [key]: event.target.value } })} />
                <p id={`${field}-range`} className={invalid ? "text-destructive text-xs/4" : "text-muted-foreground text-xs/4"}>
                  {minimum}–{maximum}{key !== "vcpu" && ", whole numbers"}
                </p>
              </div>
            );
          })}
        </div>
      )}
      <p className="text-muted-foreground text-xs/4" aria-live="polite">
        {instanceType && !errors.size ? commandPrice(instanceType) : "Larger sizes cost more while commands run."}
        {custom && " Leave enough disk space for the image and your files."}
      </p>
      {idleLimit !== undefined && (
        <Label className="items-start">
          <Checkbox checked={!!draft?.resetIdle} onCheckedChange={resetIdle => onChange({ size, resetIdle })} />
          Use the default idle timeout. This size allows up to {idleLimit} seconds and the saved timeout is {saved?.idleTimeoutSeconds} seconds.
        </Label>
      )}
    </div>
  );
}
