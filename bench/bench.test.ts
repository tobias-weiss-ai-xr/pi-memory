/// <reference types="bun-types" />
/**
 * CI gate for the graded retrieval benchmark (bench/fixtures.ts).
 *
 * Gates pin CURRENT keyword-retrieval quality (measured baseline minus ε):
 *  - mrr ≥ 0.80 on gated tiers (exact/partial/multiterm/validity)
 *  - recall@5 ≥ 0.85
 *  - stale_exposed = 0 (superseded entries never surface)
 *  - paraphrase tier is REPORT-ONLY: it measures the keyword ceiling that
 *    embedding-hybrid retrieval (P3) is expected to close. When that lands,
 *    promote it to a gate.
 *
 * Isolation: PI_MEMORY_STORE_DIR is pinned before store is imported
 * (runBench imports it dynamically for exactly this reason).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "bun:test";

const TEST_DIR = path.join(os.tmpdir(), `pi-memory-bench-test-${process.pid}-${Date.now()}`);
process.env.PI_MEMORY_STORE_DIR = TEST_DIR;

const { runBench } = await import("./run-bench.js");

let result: Awaited<ReturnType<typeof runBench>>;

beforeAll(async () => {
  result = await runBench();
});

describe("graded retrieval benchmark", () => {
  it("gated MRR at or above baseline", () => {
    expect(result.mrr).toBeGreaterThanOrEqual(0.80);
  });

  it("gated recall@5 at or above baseline", () => {
    expect(result.recall_at_5).toBeGreaterThanOrEqual(0.85);
  });

  it("superseded entries never surface (validity filtering)", () => {
    expect(result.stale_exposed).toBe(0);
  });

  it("multiterm tier fully discriminates (IDF working)", () => {
    expect(result.tiers.multiterm?.mrr).toBeGreaterThanOrEqual(0.75);
  });

  it("paraphrase tier reported (report-only ceiling)", () => {
    expect(result.tiers.paraphrase?.queries).toBe(2);
  });
});
