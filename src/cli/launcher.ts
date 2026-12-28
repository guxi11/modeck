#!/usr/bin/env node
// Entry stub shipped as dist/bin/modeck.mjs (the hook command points here, so its text never changes). Its only job is to
// switch on Node's compile cache *before* the 6MB CLI bundle is loaded: a module that is already running cannot cache its
// own compilation, which is why this is a separate file and not a line at the top of the bundle. The bundle
// (dist/bin/modeck-cli.mjs, built from bin.ts, runs main on import) is loaded by a dynamic import so the cache covers it.
// Failing to enable the cache is never an error.
import { enableCompileCache } from "node:module";
import { join } from "node:path";
import { cacheRoot } from "../contracts/cache-root.js";

const root = cacheRoot();
if (root) { try { enableCompileCache(join(root, "compile")); } catch { /* advisory */ } }
await import("./modeck-cli.mjs" as string);
