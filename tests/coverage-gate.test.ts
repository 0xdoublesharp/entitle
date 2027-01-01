import test from "node:test";
import assert from "node:assert/strict";
import { testConcurrency } from "../scripts/run-tests.ts";
import {
  coverageFailures,
  type CoverageSummary,
} from "../scripts/coverage-gate.ts";

test("test workers respect CPU and broker limits and serialize shared databases", () => {
  assert.equal(testConcurrency({}, 12), 4);
  assert.equal(testConcurrency({}, 2), 2);
  assert.equal(testConcurrency({ COMPUTE_JOBS: "2", ENTITLE_TEST_CONCURRENCY: "8" }, 12), 2);
  assert.equal(testConcurrency({ ENTITLE_TEST_CONCURRENCY: "1" }, 12), 1);
  assert.equal(testConcurrency({ TEST_DATABASE_URL: "sqlite:shared", ENTITLE_TEST_CONCURRENCY: "4" }, 12), 1);
  for (const value of ["0", "-2", "2.5", "many"]) {
    assert.throws(() => testConcurrency({ ENTITLE_TEST_CONCURRENCY: value }), /positive integers/);
  }
});

const covered = {
  coveredLinePercent: 100,
  coveredBranchPercent: 100,
  coveredFunctionPercent: 100,
};
const summary = (patch: Partial<typeof covered> = {}): CoverageSummary => ({
  files: [{ path: "/app/critical.ts", ...covered, ...patch }],
  totals: covered,
});
test("coverage gates every file and every metric instead of accepting a high aggregate", () => {
  for (const metric of Object.keys(covered)) {
    const failures = coverageFailures(summary({ [metric]: 99.99 }), [
      "/app/critical.ts",
    ]);
    assert.equal(failures.length, 1);
    assert.match(failures[0]!, new RegExp(metric));
  }
  assert.deepEqual(
    coverageFailures(
      summary({
        coveredLinePercent: 100,
        coveredBranchPercent: 100,
        coveredFunctionPercent: 100,
      }),
      ["/app/critical.ts"],
    ),
    [],
  );
});
test("missing or duplicate files and invalid totals cannot produce a passing coverage result", () => {
  assert.match(
    coverageFailures(summary(), ["/app/new-file.ts"])[0]!,
    /found 0/,
  );
  const duplicated = summary();
  duplicated.files.push(duplicated.files[0]!);
  assert.match(
    coverageFailures(duplicated, ["/app/critical.ts"])[0]!,
    /found 2/,
  );
  const invalid = summary();
  invalid.totals = { ...covered, coveredBranchPercent: NaN };
  assert.match(coverageFailures(invalid, ["/app/critical.ts"])[0]!, /invalid/);
  assert.match(coverageFailures(summary(), [])[0]!, /No application/);
});
