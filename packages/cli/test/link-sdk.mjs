// The CLI's tests run its source against the SDK built in this repository (v2/sdk/dist), not a published one:
// link packages/cli/node_modules/@camelai/run to v2/sdk. Build the SDK first (cd v2/sdk && npm run build).
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sdk = fileURLToPath(new URL("../../../v2/sdk/", import.meta.url));
if (!existsSync(`${sdk}dist/index.js`) || !existsSync(`${sdk}dist/v3.js`)) {
  console.error("v2/sdk/dist/index.js or dist/v3.js is missing: build the SDK first (cd v2/sdk && npm run build)");
  process.exit(1);
}
const scope = fileURLToPath(new URL("../node_modules/@camelai/", import.meta.url));
mkdirSync(scope, { recursive: true });
rmSync(`${scope}run`, { recursive: true, force: true });
symlinkSync(sdk, `${scope}run`, "dir");
