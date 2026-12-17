import { vi } from "vitest";

// These integration fixtures return v2 wire responses, including the shell's shared index.
vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  return selectApi(false);
});
