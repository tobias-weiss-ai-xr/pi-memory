/**
 * pi-memory sessions: FTS5 full-text index over pi session JSONL logs.
 *
 * WHY: pi records every conversation as a `.jsonl` transcript under
 * ~/.pi/agent/sessions/<cwd-slug>/*.jsonl. Those logs are the richest
 * source of "what did we already try" signal — but they are large, plain
 * text, and have no index. This module builds an in-memory SQLite FTS5
 * index over the *conversation text* of every session message so the
 * memory layer can search past sessions with BM25 ranking and highlighted
 * snippets, then pull an exact verbatim window via readSession().
 *
 * NODE COMPAT (hard requirement): the extension also loads under plain Node
 * (no Bun). bun:sqlite is Bun-only, so it is NOT imported at the top level;
 * we lazy-load it inside async functions (db()). Every public function is
 * therefore async. Tests run under Bun so the dynamic import resolves there.
 *
 * Conventions: 0600 modes are irrelevant (read-only). No import from store.ts.
 * No new dependencies (bun:sqlite is builtin). Named exports only.
 */

import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// ─── Types ───────────────────────────────────────────────────────────────────

/** A single FTS hit. `snippet` carries >> << highlighting around matches. */
export interface SessionHit {
  session_file: string;
  session_id: string;
  dir: string;
  role: string;
  ts: string | number;
  position: number;
  snippet: string;
}

export interface SessionListing {
  dir: string;
  file: string;
  session_id: string;
  ts: string | number;
  messages: number;
  bytes: number;
}

// ─── Lazy node:sqlite wiring ─────────────────────────────────────────────────
// WHY node:sqlite (not bun:sqlite): pi loads extensions under plain Node
// (#!/usr/bin/env node), where `bun:sqlite` throws at import time; node:sqlite
// (stable surface since Node 22) works under BOTH Node and Bun (bun test
// emulates it). Verified 2026-12-04: FTS5 + snippet() + prepare/run/get/all
// identical API in both runtimes. Lazy + memoized so module load stays cheap
// and a missing runtime (Node < 22) only fails on first tool call.

let _Database: any;
async function db(): Promise<any> {
  if (!_Database) {
    const m: any = await import("node:sqlite");
    _Database = m.DatabaseSync;
  }
  return _Database;
}

// The single in-memory handle + one FTS5 table holding the conversation text
// plus UNINDEXED metadata columns. Keeping metadata in the FTS table (rather
// than a joined rows table) lets snippet()/bm25()/ORDER BY rank work in one
// query while still returning the joinable fields we need.
let _sqlite: any = null;
const SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
    content,
    session_file UNINDEXED,
    dir          UNINDEXED,
    session_id   UNINDEXED,
    role         UNINDEXED,
    ts           UNINDEXED,
    position     UNINDEXED
  );
`;

async function ensureSqlite(): Promise<any> {
  if (_sqlite) return _sqlite;
  const D = await db();
  _sqlite = new D(":memory:");
  _sqlite.exec(SCHEMA);
  return _sqlite;
}

// mtime guard: absolute file path -> last-seen mtimeMs. Lets indexSessions()
// skip files that have not changed across calls (cheap idempotent reindex).
const seenMtime = new Map<string, number>();

// ─── Default sessions directory ──────────────────────────────────────────────

/**
 * Resolve the pi sessions root. Honors PI_SESSIONS_DIR (used by tests to pin a
 * temp dir before the dynamic import); else ~/.pi/agent/sessions.
 */
export function sessionsDirDefault(): string {
  const env = process.env.PI_SESSIONS_DIR;
  if (env && env.trim()) return env;
  return path.join(os.homedir(), ".pi", "agent", "sessions");
}

// ─── JSONL parsing ───────────────────────────────────────────────────────────

/** True when a top-level JSON object looks like a pi session transcript line. */
function extractMessage(obj: any): { role: string; text: string; ts: any } | null {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type !== "message") return null;
  const msg = obj.message;
  if (!msg || typeof msg !== "object") return null;
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  const ts = msg.timestamp ?? obj.timestamp ?? 0;
  return { role, text: contentToText(msg.content), ts };
}

/** Flatten message content to conversation text. Tool blocks are NOT text. */
function contentToText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n")
      .trim();
  }
  return "";
}

// Summarize tool blocks for readSession without dumping (potentially huge or
// secret) results: just `[tool: name]`.
function toolName(block: any): string {
  const n = block?.name ?? block?.tool ?? block?.id ?? "?";
  return String(n);
}

/** Render one transcript line as a readSession window row. */
function renderLine(lineNo: number, raw: string): string | null {
  let obj: any;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!obj || obj.type !== "message") return null;
  const msg = obj.message;
  if (!msg || typeof msg !== "object") return null;
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  const content = msg.content;
  let rendered: string;
  if (typeof content === "string") {
    rendered = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else if (b.type === "toolCall") parts.push(`[tool: ${toolName(b)}]`);
    }
    rendered = parts.join(" ");
  } else {
    rendered = "";
  }
  return `${lineNo}  ${role}: ${rendered}`;
}

// ─── Directory walk ──────────────────────────────────────────────────────────

/** Collect *.jsonl up to `maxDepth` levels below root. Returns absolute paths. */
async function walkJsonl(root: string, maxDepth = 2): Promise<string[]> {
  const out: string[] = [];
  async function rec(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try { entries = (await fs.readdir(dir, { withFileTypes: true })) as any; }
    catch { return; } // missing/unreadable -> silently skip (never throw)
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await rec(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
    }
  }
  await rec(root, 0);
  return out;
}

// ─── Public: indexSessions ─────────────────────────────────────────────────

/**
 * (Re)build the FTS5 index over every *.jsonl under sessionsDir.
 *
 * Files are re-parsed only when their mtime changed since the last call
 * (seenMtime guard), so repeated calls are cheap and idempotent: an unchanged
 * tree returns the same row count without re-reading the transcripts.
 *
 * @param sessionsDir root to walk (defaults to sessionsDirDefault()).
 * @returns the total number of indexed conversation-message rows.
 */
export async function indexSessions(sessionsDir?: string): Promise<number> {
  const sqlite = await ensureSqlite();
  const root = sessionsDir ?? sessionsDirDefault();

  let missing = false;
  try { await fs.stat(root); } catch { missing = true; }
  if (missing) {
    // Non-existent root: clear any stale index and report zero. Never throw.
    sqlite.exec("DELETE FROM fts;");
    seenMtime.clear();
    return 0;
  }

  const files = await walkJsonl(root, 2);

  const insert = sqlite.prepare(
    "INSERT INTO fts(content, session_file, dir, session_id, role, ts, position) VALUES (?,?,?,?,?,?,?)",
  );

  for (const file of files) {
    let st: fsSync.Stats | null = null;
    try { st = await fs.stat(file); } catch { /* vanished between walk+stat */ }
    if (!st) continue;
    const mtimeMs = st.mtimeMs;
    if (seenMtime.get(file) === mtimeMs) continue; // unchanged since last index

    // Drop old rows for this file, then re-index fresh.
    sqlite.prepare("DELETE FROM fts WHERE session_file = ?").run(file);
    seenMtime.set(file, mtimeMs);

    const dir = path.basename(path.dirname(file));
    let raw: string;
    try { raw = await fs.readFile(file, "utf8"); } catch { continue; }
    const lines = raw.split(/\r?\n/);
    let sessionId = "";
    lines.forEach((line, lineNo) => {
      if (!line.trim()) return;
      let obj: any;
      try { obj = JSON.parse(line); } catch { return; }
      if (!obj || typeof obj !== "object") return;
      if (obj.type === "session" && typeof obj.id === "string") sessionId = obj.id;
      if (obj.type === "message" && obj.sessionId && !sessionId) sessionId = obj.sessionId;
      const m = extractMessage(obj);
      if (!m || !m.text) return; // empty / tool-only messages are not indexed
      insert.run(m.text, file, dir, sessionId, m.role, m.ts, lineNo);
    });
  }

  const countRow = sqlite.prepare("SELECT COUNT(*) AS n FROM fts").get() as { n: number };
  return countRow.n;
}

// ─── Public: searchSessions ────────────────────────────────────────────────

/** Tokenize a free-text query into a safe FTS MATCH expression (AND of quoted
 * phrases). Avoids MATCH syntax errors from stray punctuation/fts operators. */
function toMatch(query: string): string {
  const toks = query
    .split(/\s+/)
    .map((t) => t.replace(/["`*:^(){}[\]]/g, "").trim())
    .filter(Boolean);
  if (!toks.length) return '""';
  return toks.map((t) => `"${t}"`).join(" AND ");
}

/**
 * Full-text search over indexed session messages.
 *
 * @param query   natural-language keywords (tokenized into an AND phrase).
 * @param opts.limit     max hits (default 20).
 * @param opts.dirFilter restrict to one cwd-subdir by matching a fragment of
 *                 the directory name (the cwd-slug), e.g. "pi-memory".
 * @returns ranked SessionHit[] (bm25 rank first, then newest first).
 */
export async function searchSessions(
  query: string,
  opts?: { limit?: number; dirFilter?: string },
): Promise<SessionHit[]> {
  const sqlite = await ensureSqlite();
  const limit = opts?.limit ?? 20;
  const match = toMatch(query);

  let sql = `
    SELECT session_file, dir, session_id, role, ts, position,
           snippet(fts, 0, '>>', '<<', '…', 12) AS snippet
    FROM fts
    WHERE fts MATCH ?`;
  const params: any[] = [match];
  if (opts?.dirFilter) {
    sql += ` AND dir LIKE ?`;
    params.push(`%${opts.dirFilter}%`);
  }
  sql += ` ORDER BY rank, ts DESC LIMIT ?`;
  params.push(limit);

  const rows = sqlite.prepare(sql).all(...params) as any[];
  return rows.map((r) => ({
    session_file: r.session_file,
    session_id: r.session_id,
    dir: r.dir,
    role: r.role,
    ts: r.ts,
    position: r.position,
    snippet: r.snippet,
  }));
}

// ─── Public: readSession ───────────────────────────────────────────────────

/**
 * Return a verbatim transcript window of a session file.
 *
 * IMPORTANT: fromSeq/toSeq are FILE LINE NUMBERS (0-based, inclusive) — not
 * the DB message `position`. Since every indexed row stores its originating
 * line index, the two coincide for message rows, but readSession reads the
 * raw file so any interleaved model_change/custom lines are addressed too.
 *
 * Each message line is rendered as `pos  role: text`; tool-call blocks are
 * summarized as `[tool: name]` (results are NOT dumped — they can be huge or
 * contain secrets).
 */
export async function readSession(file: string, fromSeq: number, toSeq: number): Promise<string> {
  let raw: string;
  try { raw = await fs.readFile(file, "utf8"); } catch { return ""; }
  const lines = raw.split(/\r?\n/);
  const start = Math.max(0, fromSeq);
  const end = Math.min(lines.length - 1, toSeq);
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    const rendered = renderLine(i, lines[i]);
    if (rendered !== null) out.push(rendered);
  }
  return out.join("\n");
}

// ─── Public: listSessions ──────────────────────────────────────────────────

/**
 * Enumerate session transcripts (newest first).
 *
 * For each *.jsonl it reports the owning cwd-slug dir, session id (from the
 * leading `session`/`sessionId` record), the newest timestamp seen, the count
 * of conversation messages, and the file size in bytes.
 */
export async function listSessions(sessionsDir?: string): Promise<SessionListing[]> {
  const root = sessionsDir ?? sessionsDirDefault();
  let missing = false;
  try { await fs.stat(root); } catch { missing = true; }
  if (missing) return [];

  const files = await walkJsonl(root, 2);
  const out: SessionListing[] = [];

  for (const file of files) {
    let st: fsSync.Stats | null = null;
    try { st = await fs.stat(file); } catch { continue; }
    let raw: string;
    try { raw = await fs.readFile(file, "utf8"); } catch { continue; }
    const dir = path.basename(path.dirname(file));
    let sessionId = "";
    let messages = 0;
    let ts: string | number | undefined; // newest message ts; mtime only as fallback
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!obj || typeof obj !== "object") continue;
      if (obj.type === "session" && typeof obj.id === "string") sessionId = obj.id;
      if (obj.type === "message") {
        messages++;
        const t = obj.message?.timestamp ?? obj.timestamp;
        if (t !== undefined && (ts === undefined || cmpTs(t, ts) > 0)) ts = t;
      }
    }
    if (ts === undefined) ts = st.mtimeMs; // no messages -> fall back to mtime
    out.push({ dir, file, session_id: sessionId, ts, messages, bytes: st.size });
  }

  out.sort((a, b) => cmpTs(b.ts, a.ts));
  return out;
}

/** Compare two timestamps that may be numbers (epoch) or ISO strings. */
function cmpTs(a: any, b: any): number {
  const na = toNum(a), nb = toNum(b);
  if (na !== null && nb !== null) return na - nb;
  return String(a).localeCompare(String(b));
}
function toNum(t: any): number | null {
  if (typeof t === "number") return t;
  if (typeof t === "string") {
    const n = Number(t);
    if (!Number.isNaN(n)) return n;
    const p = Date.parse(t);
    return Number.isNaN(p) ? null : p;
  }
  return null;
}
