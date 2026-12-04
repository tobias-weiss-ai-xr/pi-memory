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
 *   2. demote  — old never-USED entries with importance >= 4 lose a star [maintenance.ts]
 *   3. compact — only when the store exceeds its trigger fraction of budget [maintenance.ts]
 *   4. promote — importance >= 5 → Graphiti, marked tier=long-term     [tiered.ts]
 *   5. flush   — the store defers writes; a cron process must flush    [store.ts]
 *
 * Idempotency: promotion sets `tier: "long-term"` on the entry, so a daily
 * run re-pushes nothing. The external-edit rebase in flush() keeps a live pi
 * session from resurrecting pruned entries.
 *
 *   bun scripts/curate.ts            # run
 *   bun scripts/curate.ts --dry-run  # report only, write nothing
 *   bun scripts/curate.ts --resend-after 2026-12-01   # re-promote everything queued since that date
 *
 * "Queued" ≠ "landed": Graphiti's queue is in-memory (a server restart drops it) and
 * extraction can fail per episode. --resend-after reopens long-term entries by their
 * promotion timestamp so a known-bad window gets pushed again (Graphiti merges
 * duplicate entities; only the episode nodes duplicate).
 */
import {
  compactStoreEntries, flush, getStats, pruneOldMemories, updateMemory, isActive,
  type MemoryEntry,
} from "../src/store";
import { compactStore, demoteUnusedStars } from "../src/maintenance";
import { GraphitiClient, DEFAULT_RULES } from "../src/tiered";

const DRY = process.argv.includes("--dry-run") || process.env.PI_MEMORY_CURATE_DRY === "1";
const TTL_DAYS = Number(process.env.PI_MEMORY_TTL_DAYS ?? 365);
// Graphiti processes episodes on a SERIAL per-group worker at ~5 min each (reasoning-model
// extraction). A daily run must trickle, never burst: cap promotions per run; the rest waits for
// tomorrow. First backfill (275 ★5) drains over ~9 days. Raise for a one-off catch-up.
const PROMOTE_LIMIT = Number(process.env.PI_MEMORY_PROMOTE_LIMIT ?? 30);
const argvFlag = (flag: string): string | undefined => { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : undefined; };
const resendAfter = argvFlag("--resend-after");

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

  // 2 ── importance decay by evidence: old, never-used ★4+ lose a star
  let demoted = 0;
  if (!DRY) {
    demoted = demoteUnusedStars(30);
  }
  console.log(`[curate] demoted: ${demoted}`);

  // 3 ── compact when over trigger (summarize-only unless PI_MEMORY_COMPACTION_DELETE=1)
  let compacted = "skipped";
  if (!DRY) {
    const r = compactStore();
    compacted = r.skipped
      ? `skipped (${(r.storeBytes / 1024).toFixed(0)}K ≤ budget)`
      : `kept ${r.kept}, summarized ${r.summarized}, deleted ${r.deleted}`;
  }
  console.log(`[curate] compact: ${compacted}`);

  // 4 ── promote ★5 (default rule: episodic_to_longterm_importance_threshold) to Graphiti
  const entries = loadRaw().filter(isActive);
  // keyed on `timestamp` (updateMemory stamps it at promotion time); tier_timestamp is not persisted by every writer
  const reopen = resendAfter ? entries.filter(e => e.tier === "long-term" && e.timestamp >= resendAfter) : [];
  if (reopen.length && !DRY) for (const e of reopen) updateMemory(e.id, { tier: "episodic" });
  console.log(`[curate] resend: ${reopen.length} long-term entries since ${resendAfter ?? "-"}${reopen.length && DRY ? " (dry-run, not reopened)" : ""}`);
  const threshold = DEFAULT_RULES.episodic_to_longterm_importance_threshold;
  const reopened = new Set(reopen.map(e => e.id));
  const candidates = entries.filter(e => e.importance >= threshold && (e.tier !== "long-term" || reopened.has(e.id)));
  console.log(`[curate] promotion candidates: ${candidates.length} of ${entries.length} active (importance >= ${threshold}, not yet long-term)`);
  // oldest first so the backfill is deterministic; capped so the serial worker never gets a burst.
  // A resend goes first: reopened entries are the newest by timestamp and would else wait behind the backlog.
  const batch = candidates
    .sort((a, b) => Number(reopened.has(b.id)) - Number(reopened.has(a.id)) || a.timestamp.localeCompare(b.timestamp))
    .slice(0, PROMOTE_LIMIT);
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
      // accepted by the server's queue only — landing is async and can still fail
      console.log(`[curate] queued to graphiti: ${promoted}${failed ? `, failed ${failed} (left episodic, retried next run)` : ""}`);
    }
  }

  // 5 ── the store defers writes; a short-lived cron process must flush or lose them
  if (!DRY) flush();
  console.log(`[curate] done: ${getStats().total} entries`);
}

main();
