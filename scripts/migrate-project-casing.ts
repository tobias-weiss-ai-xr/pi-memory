/**
 * Migration: canonicalize project ids to lowercase.
 *
 * Background: detectProject previously returned the git remote basename
 * verbatim, so a repo "TaskFleet" produced project "TaskFleet" while the
 * same repo cloned under a lowercase dirname produced "taskfleet".
 * Project-filtered search is case-sensitive, which silently split entries
 * into two projects (observed live: taskfleet: 6 + TaskFleet: 2).
 *
 * store.ts now lowercases on write; this script fixes existing stores:
 *   1. Backup the store (backups/pre-migration-<ts>.json)
 *   2. Rewrite all project fields to lowercase
 *   3. Merge entries that collide after rewriting (topic+project+category),
 *      using the same semantics as storeMemory dedup (longest content,
 *      max importance, tag union)
 *   4. Audit the migration
 *
 * Usage:  bun run scripts/migrate-project-casing.ts [--dry-run]
 * Store:  PI_MEMORY_STORE_DIR env or default ~/.pi/agent/memory
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const BASE_DIR = process.env.PI_MEMORY_STORE_DIR || path.join(os.homedir(), ".pi", "agent", "memory");
const STORE_FILE = path.join(BASE_DIR, "experiences.json");
const BACKUP_DIR = path.join(BASE_DIR, "backups");

const dryRun = process.argv.includes("--dry-run");

interface Entry {
  id: string;
  category: string;
  timestamp: string;
  project: string;
  topic: string;
  content: string;
  tags: string[];
  importance: number;
  suspicious?: boolean;
  suspicionReasons?: string[];
  [k: string]: unknown;
}

const store = JSON.parse(fs.readFileSync(STORE_FILE, "utf-8")) as { entries: Entry[] };
const before = store.entries.length;

// 1. Backup
if (!dryRun) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const backupPath = path.join(BACKUP_DIR, `pre-migration-${Date.now()}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(store, null, 2), "utf-8");
  console.log(`Backup written: ${backupPath}`);
}

// 2. Rewrite casing
let rewrites = 0;
for (const e of store.entries) {
  const lower = e.project.toLowerCase();
  if (lower !== e.project) {
    e.project = lower;
    rewrites++;
  }
}

// 3. Merge collisions created by the rewrite (topic+project+category)
const byKey = new Map<string, Entry>();
const merged: Entry[] = [];
let merges = 0;
for (const e of store.entries) {
  const key = `${e.project}\u0000${e.topic}\u0000${e.category}`;
  const existing = byKey.get(key);
  if (!existing) {
    byKey.set(key, e);
    merged.push(e);
    continue;
  }
  merges++;
  // Same semantics as storeMemory dedup: newest timestamp, longest content,
  // max importance, tag union, suspicious union
  existing.content = existing.content.length >= e.content.length ? existing.content : e.content;
  existing.importance = Math.max(existing.importance, e.importance);
  existing.tags = [...new Set([...existing.tags, ...e.tags])];
  existing.suspicious = existing.suspicious || e.suspicious;
  existing.suspicionReasons = [...new Set([...(existing.suspicionReasons || []), ...(e.suspicionReasons || [])])];
  if (e.timestamp > existing.timestamp) existing.timestamp = e.timestamp;
  if (e.suspicious) { existing.suspicious = true; existing.suspicionReasons = e.suspicionReasons; }
}

console.log(`Entries: ${before} → ${merged.length} (rewrote ${rewrites} project ids, merged ${merges} collisions)`);

// Report resulting project distribution
const byProject = new Map<string, number>();
for (const e of merged) byProject.set(e.project, (byProject.get(e.project) || 0) + 1);
console.log("Projects:", Object.fromEntries([...byProject.entries()].sort()));

const mixedCase = merged.filter(e => e.project !== e.project.toLowerCase()).length;
if (mixedCase > 0) {
  console.error(`ERROR: ${mixedCase} entries still mixed-case — aborting without write`);
  process.exit(1);
}

if (!dryRun) {
  store.entries = merged;
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), "utf-8");
  const auditLine = JSON.stringify({
    ts: new Date().toISOString(),
    action: "migrate-project-casing",
    rewrites,
    merges,
    before,
    after: merged.length,
  });
  fs.appendFileSync(path.join(BASE_DIR, "memory-audit.jsonl"), auditLine + "\n", "utf-8");
  console.log("Store written + audit logged. ✔");
} else {
  console.log("Dry run — no changes written.");
}
