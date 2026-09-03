/**
 * Graded retrieval benchmark runner.
 *
 * Library use (bench.test.ts):  import { runBench } from "./run-bench.js"
 * CLI use (package.json bench): bun run bench/run-bench.ts [--json]
 *
 * The caller must set PI_MEMORY_STORE_DIR before importing store — the CLI
 * main() provisions a throwaway dir when unset so the live store is never
 * touched; the test pins a temp dir first (env-before-import discipline).
 *
 * Metrics (gated tiers = exact + partial + multiterm + validity):
 *  - mrr          mean reciprocal rank of the first relevant hit
 *  - recall@5/10  fraction of queries with a relevant hit inside top-k
 *  - stale_exposed  validity queries whose superseded entry surfaced (must be 0)
 *  - paraphrase_mrr reported separately — the keyword-retrieval ceiling
 *    (closing it requires embedding-hybrid retrieval)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BENCH_ENTRIES, BENCH_QUERIES, BENCH_SUPERSEDE, GATED_TIERS, benchFillers, type BenchQuery } from "./fixtures.js";

export interface TierScore {
  queries: number;
  mrr: number;
  recall_at_5: number;
}

export interface BenchResult {
  mrr: number;
  recall_at_5: number;
  recall_at_10: number;
  stale_exposed: number;
  paraphrase_mrr: number;
  tiers: Record<string, TierScore>;
  /** Per-query detail for CLI reporting / regression triage. */
  detail: Array<{
    id: string;
    tier: BenchQuery["tier"];
    query: string;
    rr: number;
    rank_of_first_relevant: number | null;
    stale_surfaced: boolean;
  }>;
}

export async function runBench(): Promise<BenchResult> {
  const S: any = await import("../src/store.js");

  // Seed: graded corpus + deterministic noise fillers (noise floor at scale)
  const topicToId = new Map<string, string>();
  let staleId: string | null = null;
  for (const e of [...BENCH_ENTRIES, ...benchFillers(500)]) {
    const { entry } = S.storeMemory({ tags: [], ...e });
    topicToId.set(entry.topic, entry.id);
    if (entry.topic === BENCH_SUPERSEDE.staleTopic) staleId = entry.id;
  }
  if (!staleId) throw new Error("bench seed: stale entry for supersede not found");
  const sup = S.supersedeMemory(staleId, BENCH_SUPERSEDE.replacement);
  topicToId.set(BENCH_SUPERSEDE.staleTopic, sup.replacement.id); // active claim now owns the topic
  const staleEntryId = sup.superseded.id;
  S.flush();

  // Judge
  const detail: BenchResult["detail"] = [];
  const tiers: Record<string, TierScore> = {};
  let staleExposed = 0;
  let gatedRrSum = 0, gatedCount = 0, gatedR5 = 0, gatedR10 = 0;
  let paraRrSum = 0, paraCount = 0;

  for (const q of BENCH_QUERIES) {
    const hits: any[] = S.searchMemories(q.query, 50);
    const hitIds = hits.map(h => h.id);
    const relevantIds = q.relevant.map(t => topicToId.get(t)!).filter(Boolean);

    const firstIdx = hitIds.findIndex(id => relevantIds.includes(id));
    const rr = firstIdx === -1 ? 0 : 1 / (firstIdx + 1);
    const staleSurfaced = q.tier === "validity" && hitIds.includes(staleEntryId);
    if (staleSurfaced) staleExposed++;

    detail.push({ id: q.id, tier: q.tier, query: q.query, rr, rank_of_first_relevant: firstIdx === -1 ? null : firstIdx + 1, stale_surfaced: staleSurfaced });

    const tier = tiers[q.tier] ??= { queries: 0, mrr: 0, recall_at_5: 0 };
    tier.queries++;
    tier.mrr += rr;
    if (firstIdx !== -1 && firstIdx < 5) tier.recall_at_5++;

    if (GATED_TIERS.includes(q.tier)) {
      gatedRrSum += rr; gatedCount++;
      if (firstIdx !== -1 && firstIdx < 5) gatedR5++;
      if (firstIdx !== -1 && firstIdx < 10) gatedR10++;
    } else {
      paraRrSum += rr; paraCount++;
    }
  }

  for (const t of Object.values(tiers)) {
    t.mrr = t.queries ? round(t.mrr / t.queries) : 0;
    t.recall_at_5 = t.queries ? round(t.recall_at_5 / t.queries) : 0;
  }

  return {
    mrr: round(gatedRrSum / gatedCount),
    recall_at_5: round(gatedR5 / gatedCount),
    recall_at_10: round(gatedR10 / gatedCount),
    stale_exposed: staleExposed,
    paraphrase_mrr: round(paraRrSum / paraCount),
    tiers,
    detail,
  };
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** CLI entry point. */
export async function main(argv: string[]): Promise<void> {
  if (!process.env.PI_MEMORY_STORE_DIR) {
    process.env.PI_MEMORY_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-bench-"));
    if (!argv.includes("--quiet")) console.error(`# isolated store: ${process.env.PI_MEMORY_STORE_DIR}`);
  }
  const r = await runBench();

  if (argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  console.log("╔══════════════════════════════════════════════╗");
  console.log("║ pi-memory graded retrieval benchmark         ║");
  console.log("╚══════════════════════════════════════════════╝");
  console.log(`MRR (gated tiers)      ${r.mrr}`);
  console.log(`recall@5               ${r.recall_at_5}`);
  console.log(`recall@10              ${r.recall_at_10}`);
  console.log(`stale exposed          ${r.stale_exposed}  (superseded entries must never surface)`);
  console.log(`paraphrase MRR         ${r.paraphrase_mrr}  ← keyword ceiling; embedding-hybrid closes this`);
  console.log("");
  for (const [tier, s] of Object.entries(r.tiers)) {
    console.log(`  ${tier.padEnd(12)} MRR ${String(s.mrr).padEnd(6)} recall@5 ${s.recall_at_5}  (${s.queries}q)`);
  }
  const misses = r.detail.filter(d => d.rr === 0);
  if (misses.length) {
    console.log("\nFull misses:");
    for (const m of misses) console.log(`  [${m.tier}] ${m.id} "${m.query}"`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(e => { console.error(e); process.exit(1); });
}
