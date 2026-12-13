import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("the packed SDK imports in a Node consumer without a TypeScript loader", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "entitle-sdk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "source");
  const consumer = join(dir, "consumer");
  const installed = join(consumer, "node_modules/@entitle/sdk");
  await mkdir(installed, { recursive: true });
  for (const file of ["src", "package.json", "tsconfig.json"])
    await cp(join("packages/sdk", file), join(source, file), { recursive: true });
  await symlink(resolve("node_modules"), join(source, "node_modules"), "dir");
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--json"], {
    cwd: source, encoding: "utf8",
  }));
  assert.ok(pack.files.some((file) => file.path === "dist/index.d.ts"));
  execFileSync("tar", ["-xzf", join(source, pack.filename), "--strip-components=1", "-C", installed]);
  execFileSync(process.execPath, [
    "--input-type=module", "-e",
    'import { EntitleClient, createPkcePair } from "@entitle/sdk";' +
    'if (typeof EntitleClient !== "function" || !createPkcePair().codeChallenge) process.exit(1);',
  ], { cwd: consumer });
});
