/**
 * pi-memory: periodic curation — the SCHEDULED caller of the maintenance
 * functions that already exist (prune / compact / tiered promotion).
 *
 * Run by cron (daily 04:17). Everything here was previously only callable;
 * nothing ever called it, so the store grew append-only and the Graphiti
 * long-term tier (src/tiered.ts) never received a single fact.
 *
 * Order matters:
 *   1. prune   — importance < 3 older than TTL (backs up first)        [store.ts]
 *   2. compact — only when the store exceeds its byte budget           [maintenance.ts]
 *   3. promote — importance >= 5 → Graphiti, marked tier=long-term     [tiered.ts]
 *   4. flush   — the store defers writes; a cron process must flush    [store.ts]
 *
 * Idempotency: promotion sets `tier: "long-term"` on the entry, so a daily
 * run re-pushes nothing. The external-edit rebase in flush() keeps a live pi
 * session from resurrecting pruned entries.
 *
 *   bun scripts/curate.ts            # run
 *   bun scripts/curate.ts --dry-run  # report only, write nothing
 */
import {
  compactStoreEntries, flush, getStats, pruneOldMemories, updateMemory, isActive,
  type MemoryEntry,
} from "../src/store";
import { compactStore } from "../src/maintenance";
import { GraphitiClient, DEFAULT_RULES } from "../src/tiered";

const DRY = process.argv.includes("--dry-run") || process.env.PI_MEMORY_CURATE_DRY === "1";
const TTL_DAYS = Number(process.env.PI_MEMORY_TTL_DAYS ?? 365);
// Graphiti processes episodes on a SERIAL per-group worker at ~5 min each (reasoning-model
// extraction). A daily run must trickle, never burst: cap promotions per run; the rest waits for
// tomorrow. First backfill (275 ★5) drains over ~9 days. Raise for a one-off catch-up.
const PROMOTE_LIMIT = Number(process.env.PI_MEMORY_PROMOTE_LIMIT ?? 30);

// graphiti-mcp.sh calls bare `python3`; the agent venv shim on PATH is dead (target gone, exits 0 with empty
// output), which makes GraphitiClient.isAvailable() report "unavailable". Put the real interpreter first.
process.env.PATH = `/usr/bin:${process.env.PATH}`;

// compactStoreEntries() without args is the documented consistent snapshot read.
// ponytail: whole-store scan, O(n) over ~1k entries once a day — fine.
const loadRaw = (): MemoryEntry[] => compactStoreEntries();

function main(): void {
  const before = getStats();
  console.log(`[curate] start: ${before.total} entries, ttl ${TTL_DAYS}d${DRY ? " (dry-run)" : ""}`);

  // 1 ── prune low-importance, old entries (auto-backs up to backups/pre-prune-<ts>.json)
  let pruned = 0;
  if (!DRY) {
    pruned = pruneOldMemories(TTL_DAYS, 3);
  }
  console.log(`[curate] pruned: ${pruned}`);

  // 2 ── compact when over budget (summarize-only unless PI_MEMORY_COMPACTION_DELETE=1)
  let compacted = "skipped";
  if (!DRY) {
    const r = compactStore();
    compacted = r.skipped
      ? `skipped (${(r.storeBytes / 1024).toFixed(0)}K ≤ budget)`
      : `kept ${r.kept}, summarized ${r.summarized}, deleted ${r.deleted}`;
  }
  console.log(`[curate] compact: ${compacted}`);

  // 3 ── promote ★5 (default rule: episodic_to_longterm_importance_threshold) to Graphiti
  const entries = loadRaw().filter(isActive);
  const threshold = DEFAULT_RULES.episodic_to_longterm_importance_threshold;
  const candidates = entries.filter(e => e.importance >= threshold && e.tier !== "long-term");
  console.log(`[curate] promotion candidates: ${candidates.length} of ${entries.length} active (importance >= ${threshold}, not yet long-term)`);
  // oldest first so the backfill is deterministic; capped so the serial worker never gets a burst
  const batch = candidates.sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(0, PROMOTE_LIMIT);
  if (candidates.length > batch.length) console.log(`[curate] capping this run to ${batch.length} (PI_MEMORY_PROMOTE_LIMIT); ${candidates.length - batch.length} wait for the next run`);

  if (batch.length > 0 && !DRY) {
    const graphiti = new GraphitiClient("pimemory"); // no hyphen: see GraphitiClient ctor
    if (!graphiti.isAvailable()) {
      console.warn("[curate] graphiti unavailable — promotion skipped (store still pruned/compacted)");
    } else {
      let promoted = 0, failed = 0;
      for (const e of batch) {
        const tiered = {
          ...e, tier: "long-term" as const,
          tier_timestamp: new Date().toISOString(),
          access_count: e.access_count ?? 0,
          last_accessed: e.last_accessed ?? e.timestamp,
        };
        if (graphiti.store(tiered)) {
          updateMemory(e.id, { tier: "long-term", tier_timestamp: tiered.tier_timestamp });
          promoted++;
        } else {
          failed++;
        }
      }
      console.log(`[curate] promoted to graphiti: ${promoted}${failed ? `, failed ${failed} (left episodic, retried next run)` : ""}`);
    }
  }

  // 4 ── the store defers writes; a short-lived cron process must flush or lose them
  if (!DRY) flush();
  console.log(`[curate] done: ${getStats().total} entries`);
}

main();
