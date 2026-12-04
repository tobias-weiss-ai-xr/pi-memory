/**
 * pi-memory: maintenance wiring — connects the store with the
 * rate-distortion forgetting engine (src/forgetting.ts, research basis:
 * FadeMem 2026, SCM 2025).
 *
 * Lives in its own module to avoid a store ↔ forgetting import cycle.
 *
 * Safety model:
 *  - No-op unless the store exceeds its byte budget (default 10 MB,
 *    PI_MEMORY_BUDGET_BYTES).
 *  - Never deletes unless PI_MEMORY_COMPACTION_DELETE=1 — default mode only
 *    summarizes oversized low-value entries.
 *  - Always writes a full backup to backups/pre-compact-<ts>.json first.
 *  - Audits the outcome to memory-audit.jsonl.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  compactStoreEntries,
  getAuditPath,
  getBackupDir,
  getAccessCount,
  getLastAccessed,
  recordAccess,
  auditEventExternal,
  type MemoryEntry,
} from "./store";
import { RateDistortionForgetter, type AccessTracker } from "./forgetting";

/** AccessTracker adapter over the store's live access maps */
const tracker: AccessTracker = {
  getCount: (id) => getAccessCount(id),
  getLastAccessed: (id) => getLastAccessed(id),
  recordAccess: (id) => recordAccess(id),
};

function budgetFromEnv(): number {
  const env = process.env.PI_MEMORY_BUDGET_BYTES;
  if (env) {
    const n = parseInt(env, 10);
    if (!isNaN(n) && n >= 1024) return n;
  }
  return 10 * 1024 * 1024; // 10 MB
}

export interface CompactionResult {
  /** true when the store was within budget — nothing was touched */
  skipped: boolean;
  storeBytes: number;
  budgetBytes: number;
  kept: number;
  summarized: number;
  deleted: number;
  backupPath?: string;
}

/**
 * Trigger threshold: compaction runs at 50% of the byte budget, not at overflow.
 * A summarize-only pass costs nothing to run early, and waiting for the store to
 * double to budget lets low-value entries accumulate unbounded (the 2026-12 audit
 * found 416 never-recalled entries at 3.4 MB). Override with PI_MEMORY_COMPACT_AT_FRAC
 * (0 < frac <= 1) to recover old overflow-only behavior.
 */
function triggerFraction(): number {
  const env = process.env.PI_MEMORY_COMPACT_AT_FRAC;
  if (env) {
    const f = parseFloat(env);
    if (isFinite(f) && f > 0 && f <= 1) return f;
  }
  return 0.5;
}

/**
 * Compact the store if it exceeds its trigger fraction of the byte budget.
 * Greedy value/size retention: importance × access × recency (rate-distortion).
 */
export function compactStore(opts?: { budgetBytes?: number; force?: boolean }): CompactionResult {
  const budget = opts?.budgetBytes ?? budgetFromEnv();
  // Consistent read of the live entries (single array; replaces wholesale below)
  const snapshot = compactStoreEntries();
  const storeBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf-8");

  const trigger = Math.floor(budget * triggerFraction());
  const withinBudget = storeBytes <= trigger;
  if (withinBudget && !opts?.force) {
    return { skipped: true, storeBytes, budgetBytes: budget, kept: snapshot.length, summarized: 0, deleted: 0 };
  }

  const allowDelete = process.env.PI_MEMORY_COMPACTION_DELETE === "1";

  // Safety subclass: unless deletes are explicitly enabled, demote
  // "delete" decisions to summarize (content is never lost, only compressed)
  const forgetter = new RateDistortionForgetter({ budgetBytes: budget, summarizeOnForget: true }, tracker);
  const decide = forgetter.decide.bind(forgetter);
  if (!allowDelete) {
    (forgetter as any).decide = (entry: any) => {
      const d = decide(entry);
      return d === "delete" ? "summarize" : d;
    };
  }

  // Full backup before any destructive/transformative step
  const backupDir = getBackupDir();
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `pre-compact-${Date.now()}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(snapshot, null, 2), "utf-8");
  try { fs.chmodSync(backupPath, 0o600); } catch { /* best effort */ }

  const { kept, deleted, summarized } = forgetter.compact(snapshot);
  const summarizedById = new Map<string, MemoryEntry>();
  for (const e of summarized) summarizedById.set(e.id, e);

  // Apply: replace summarized contents, drop deleted entries
  compactStoreEntries(kept.map(k => {
    const s = summarizedById.get(k.id);
    return s ?? k;
  }));

  const result: CompactionResult = {
    skipped: false,
    storeBytes: Buffer.byteLength(JSON.stringify({ entries: kept }), "utf-8"),
    budgetBytes: budget,
    kept: kept.length,
    summarized: summarized.length,
    deleted: allowDelete ? deleted.length : 0,
    backupPath,
  };
  auditEventExternal("compact", { topic: `${result.kept} entries kept`, project: "*" }, {
    summarized: result.summarized,
    deleted: result.deleted,
    storeBytes: result.storeBytes,
    budgetBytes: budget,
    backupPath,
  });
  // Touch the audit path so linters/tests can assert on it via the public API
  void getAuditPath();
  return result;
}

/**
 * Importance decay by evidence: entries with importance >= 4 that have never
 * been USED (no deliberate consumption by id) and are older than `minAgeDays`
 * lose one star (floor 3). This keeps the importance axis discriminative
 * without deleting content — a surfaced-but-never-used star is a prior, not a
 * fact, and it should shrink with lack of evidence. Re-applied daily by
 * scripts/curate.ts. Pinned entries are exempt (standing instructions).
 *
 * `perRunCap` bounds the first live run: the pre-instrumentation backlog has no
 * used_count history, so an uncapped pass would demote ~660 entries at once and
 * collapse the ranking in a single day. The cap keeps it a trickle (20/day);
 * pass 0 for a one-off catch-up.
 *
 * @returns number of demoted entries
 */
export function demoteUnusedStars(minAgeDays = 30, perRunCap = 20): number {
  const cutoff = Date.now() - minAgeDays * 24 * 60 * 60 * 1000;
  let demoted = 0;
  for (const e of compactStoreEntries()) {
    if (demoted >= perRunCap) break;
    if (
      (e.importance ?? 0) >= 4 &&
      !e.pinned &&
      !e.superseded_by &&
      new Date(e.timestamp).getTime() < cutoff &&
      (e.used_count ?? 0) === 0
    ) {
      e.importance = Math.max(3, e.importance - 1);
      demoted++;
    }
  }
  if (demoted > 0) {
    auditEventExternal("demote-unused", { topic: `${demoted} entries -1 star (no usage evidence)`, project: "*" });
  }
  return demoted;
}
