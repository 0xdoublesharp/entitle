import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";

export function testConcurrency(env: NodeJS.ProcessEnv, cpus = availableParallelism()) {
  // Several legacy suites reset this exact database between tests. The
  // default SQLite fixtures and TEST_SAAS_DATABASE_URL use private databases.
  if (env.TEST_DATABASE_URL) return 1;
  const requested = Number(env.ENTITLE_TEST_CONCURRENCY ?? 4);
  const allocated = Number(env.COMPUTE_JOBS ?? cpus);
  if (![requested, allocated].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("ENTITLE_TEST_CONCURRENCY and COMPUTE_JOBS must be positive integers.");
  return Math.min(requested, allocated, cpus);
}

if (import.meta.main) {
  const result = spawnSync(process.execPath, [
    "--test",
    `--test-concurrency=${testConcurrency(process.env)}`,
    ...process.argv.slice(2),
  ], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
