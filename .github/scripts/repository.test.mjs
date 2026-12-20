import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import test from "node:test";

const tracked = new Set(
  execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean),
);
const isArchive = (path) =>
  path
    .split("/")
    .slice(0, -1)
    .some((dir) => /(?:^|[._ -])(?:plans?|archives?|archived)$/i.test(dir));

test("keep plans and archives out of the tracked tree", () => {
  for (const path of [
    "plans/x",
    "docs/.Plan/a",
    "a/b/ARCHIVES/log",
    "archive/a\nb",
    "docs/archived/v1",
    "design/implementation-plans/feature.md",
    "old/PR_archive/image.png",
  ])
    assert.ok(isArchive(path), path);
  for (const path of [
    "src/plan-features.ts",
    "src/plan-features/index.ts",
    "src/migrations/015_workspace_archive.ts",
    "plans.ts",
  ])
    assert.ok(!isArchive(path), path);
  assert.deepEqual([...tracked].filter(isArchive), []);
});

test("published guides match the reviewed source manifest", () => {
  const guides = (paths) =>
    [...paths].filter((path) => path.startsWith("docs/")).sort();
  const manifest = readFileSync("scripts/source-files.txt", "utf8").split(
    /\r?\n/,
  );
  assert.deepEqual(guides(manifest), guides(tracked));
});

test("local Markdown links resolve and all guides are reachable from a root", () => {
  const docs = new Set(
    [...tracked].filter((path) => /\.(?:md|mdx|mdc|markdown)$/i.test(path)),
  );
  const queue = new Set(
    ["README.md", "AGENTS.md"].filter((path) => docs.has(path)),
  );
  const errors = [];
  for (const source of queue) {
    const body = readFileSync(source, "utf8");
    for (const [, href] of body.matchAll(/\]\(([^\s)#?]+)(?:[?#][^)]*)?\)/g)) {
      if (/^(?:[a-z]+:|\/)/i.test(href)) continue;
      let path = join(dirname(source), decodeURIComponent(href)).replace(
        /\/$/,
        "",
      );
      if (docs.has(path + "/README.md")) path += "/README.md";
      if (docs.has(path)) queue.add(path);
      else if (
        !tracked.has(path) &&
        ![...tracked].some((file) => file.startsWith(path + "/"))
      )
        errors.push(`${source} -> ${href}`);
    }
  }
  for (const path of docs)
    if (!queue.has(path)) errors.push(`Unlinked: ${path}`);
  assert.deepEqual(errors, []);
});
