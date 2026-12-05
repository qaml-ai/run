#!/usr/bin/env node
// The "thin entry" variant: the API Worker's full module set is uploaded (big.ts and camelfs.ts built together, shared
// chunks), but the main module is camelfs.js, so the isolate statically imports only the camelfs closure. Answers:
// does an isolate pay for uploaded modules it never imports? Output: .out/thin/ with main module "index.js".
import { renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSplit } from "../split-build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outdir = join(here, ".out", "thin");
await buildSplit({ entryPoints: { big: join(here, "big.ts"), index: join(here, "camelfs.ts") }, outdir });
