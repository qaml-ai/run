// 0.23.1 shipped these unexported transitive dependencies of two type imports in
// client-protocol.ts. Preserve their bytes without rebuilding the retired backend.
import { cpSync } from "node:fs";

for (const path of ["src", "shared/apply-scope.js", "shared/apply-scope.d.ts"]) {
  cpSync(new URL("../node_modules/legacy-baseline/dist/" + path, import.meta.url),
    new URL("../sdk/dist/" + path, import.meta.url), { recursive: true });
}
