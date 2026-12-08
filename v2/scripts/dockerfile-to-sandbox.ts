// Prints the sandbox environment a Dockerfile translates to (worker/src/lib/sandbox-dockerfile.ts) as JSON:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/dockerfile-to-sandbox.ts <Dockerfile>
// `{ translation, sandbox }`: what the sandbox takes, and what it cannot (`translation.unsupported`).
import { readFileSync } from "node:fs";
import { sandboxFromTranslation, translateDockerfile } from "../worker/src/lib/sandbox-dockerfile.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: dockerfile-to-sandbox.ts <Dockerfile>");
  process.exit(2);
}
const translation = translateDockerfile(readFileSync(file, "utf8"));
process.stdout.write(JSON.stringify({ translation, sandbox: sandboxFromTranslation(translation) }, null, 2) + "\n");
