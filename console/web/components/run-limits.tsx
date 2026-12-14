import { useId } from "react";
import type { RunLimitsConfig } from "@/lib/api";
import { limitFields, limitText, type LimitDraft } from "@/lib/run-limits";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function RunLimitFields({ saved, inherited, draft = {}, errors, disabled, onChange }: {
  saved?: RunLimitsConfig | null;
  inherited?: RunLimitsConfig | null;
  draft?: LimitDraft;
  errors?: LimitDraft;
  disabled?: boolean;
  onChange: (draft: LimitDraft) => void;
}) {
  const prefix = useId();
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {limitFields.map(({ key, label, fallback }) => {
        const id = `${prefix}-${key}`;
        return (
          <div key={key} className="grid content-start gap-2">
            <Label htmlFor={id}>{label}</Label>
            <Input id={id} autoComplete="off" disabled={disabled} className="tabular-nums"
              value={draft[key] ?? limitText(saved?.[key])}
              placeholder={limitText(inherited?.[key]) || fallback}
              aria-invalid={errors?.[key] ? true : undefined}
              aria-describedby={errors?.[key] ? `${id}-error` : undefined}
              onChange={event => onChange({ ...draft, [key]: event.target.value })} />
            {errors?.[key] && <p id={`${id}-error`} role="alert" className="text-destructive text-xs/4">{errors[key]}</p>}
          </div>
        );
      })}
    </div>
  );
}
