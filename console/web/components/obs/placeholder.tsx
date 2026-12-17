import { Button } from "@/components/ui/button";
import { setPreview } from "@/lib/preview";

export function PreviewPlaceholder({ name }: { name: string }) {
  return (
    <div className="border-border border border-dashed p-12 text-center break-words">
      <p className="text-[15px]/[22px] font-semibold">{name} is being built</p>
      <p className="text-muted-foreground mt-1 text-sm/5">It's part of the new console preview.</p>
      <Button variant="outline" size="sm" className="mt-4" onClick={() => setPreview(false)}>Turn off the preview</Button>
    </div>
  );
}
