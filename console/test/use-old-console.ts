import { beforeEach } from "vitest";
import { consumePreview } from "@/lib/preview";

// These tests render old console pages directly, bypassing the shell's sign-in step.
beforeEach(() => {
  localStorage.setItem("camelrun.preview:test", "off");
  consumePreview({ tenantId: "test" });
});
