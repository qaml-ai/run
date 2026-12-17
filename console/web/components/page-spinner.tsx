import { Loader2 } from "lucide-react";

export function PageSpinner() {
  return (
    <div className="text-muted-foreground flex min-h-[40dvh] items-center justify-center">
      <Loader2 className="animate-spin" />
    </div>
  );
}
