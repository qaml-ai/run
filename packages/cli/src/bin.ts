#!/usr/bin/env node
import { NodeRuntime } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import { cliEffect } from "./cli.ts";

NodeRuntime.runMain(cliEffect().pipe(Effect.map(code => { process.exitCode = code; })));
