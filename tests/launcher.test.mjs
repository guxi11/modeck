import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/bin/modeck.mjs", import.meta.url));
const invoke = async (args, env) => run(process.execPath, [bin, ...args], { env: { PATH: process.env.PATH, ...env } }).catch(error => error);

test("the launcher runs the CLI bundle, fills the compile cache, and survives a second cached run", async () => {
  const cache = await realpath(await mkdtemp(join(await realpath(tmpdir()), "modeck-launch-")));
  try {
    const first = await invoke(["--version"], { MODECK_CACHE: cache });
    assert.match(String(first.stdout), /\d+\.\d+\.\d+/);
    await access(join(cache, "compile"));
    assert.ok((await readdir(join(cache, "compile"))).length > 0);
    const second = await invoke(["--version"], { MODECK_CACHE: cache });
    assert.equal(second.stdout, first.stdout);
  } finally { await rm(cache, { recursive: true, force: true }); }
});

test("MODECK_NO_CACHE=1 leaves no compile cache, and the exit code still comes from the CLI", async () => {
  const cache = await realpath(await mkdtemp(join(await realpath(tmpdir()), "modeck-launch-")));
  try {
    const result = await invoke(["--version"], { MODECK_CACHE: cache, MODECK_NO_CACHE: "1" });
    assert.match(String(result.stdout), /\d+\.\d+\.\d+/);
    await assert.rejects(access(join(cache, "compile")));
    const failing = await invoke(["definitely-not-a-command"], { MODECK_CACHE: cache });
    assert.ok(typeof failing.code === "number" && failing.code !== 0, "CLI failure must surface as a non-zero exit");
  } finally { await rm(cache, { recursive: true, force: true }); }
});

test("an unusable cache path is ignored, not fatal", async () => {
  const result = await invoke(["--version"], { MODECK_CACHE: "relative/path" });
  assert.match(String(result.stdout), /\d+\.\d+\.\d+/);
});
