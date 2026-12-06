/**
 * pi-memory: Experiential memory extension for pi.
 *
 * Hooks into session lifecycle to:
 *  - Inject relevant past memories into context at session start
 *  - Auto-store a structured session bookmark at shutdown
 *  - Provide memory_search, memory_store, memory_stats tools
 *  - Provide memory_update, memory_delete, memory_export, memory_prune
 *  - Provide session_search, session_read, session_list tools (FTS over pi session logs)
 *  - Populate session ID from PI_SESSION_ID env var
 *
 * Install:  pi install /path/to/pi-memory
 * Reload:   /reload
 */

import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as path from "node:path";
import * as fs from "node:fs";
import {
  storeMemory,
  detectSessionFile,
  searchMemories,
  getMemoriesByProject,
  getRecentMemories,
  getUsageStats,
  recordUsage,
  findMemoryById,
  getStats,
  getStorePath,
  getPromptDir,
  deleteMemory,
  updateMemory,
  supersedeMemory,
  exportMemories,
  importMemories,
  pruneOldMemories,
  writeContextPrompt,
  formatMemory,
  getAllTags,
  suggestedImportance,
  getTTLDays,
  relevanceScore,
  flush,
  detectProject,
  type MemoryCategory,
} from "../src/store.js";
import { compactStore } from "../src/maintenance.js";
import { loadDistillConfig, extractTranscript, distillSession } from "../src/distill.js";
import {
  searchSessions,
  readSession,
  listSessions,
  sessionsDirDefault,
} from "../src/sessions.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function textResult(text: string): AgentToolResult<any> {
  return { content: [{ type: "text" as const, text }], details: {} };
}

// An export IS the store (personal knowledge) — never world-readable.
function writePrivateExport(outPath: string, json: string): void {
  const fd = fs.openSync(outPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
  try { fs.writeSync(fd, json); } finally { fs.closeSync(fd); }
}

// ─── Extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {

  // Periodic flush timer: ensures pending writes don't get lost if pi crashes
  const flushInterval = setInterval(() => { flush(); }, 5000);

  // ── Session start: write prompt file (loaded by resources_discover) ──────
  // resources_discover fires after session_start, so the prompt file is written
  // first, then automatically loaded into the model's context on the same session.
  // This ensures the model sees relevant memories without having to call a tool.

  pi.on("session_start", async (_event, ctx) => {
    const cwd = ctx.cwd || process.cwd();
    const project = detectProject(cwd);
    const stats = getStats();
    if (stats.total === 0) return;

    // Write context prompt file (loaded via resources_discover)
    const promptFile = writeContextPrompt(project);
    const projectMemories = getMemoriesByProject(project, 5);

    if (ctx.hasUI) {
      const short = projectMemories.length > 0
        ? `\u{1F9E0} ${projectMemories.length} memories for ${project} (${stats.total} total across ${Object.keys(stats.byProject).length} projects)`
        : `\u{1F9E0} ${stats.total} memories across ${Object.keys(stats.byProject).length} projects`;
      ctx.ui.setStatus("pi-memory", short);

      if (promptFile) {
        ctx.ui.notify(`\u{1F9E0} ${projectMemories.length} relevant memories loaded into context`, "info");
      }
    }
  });

  // ── Resources discover: serve prompt file to model's context ─────────────
  // Fires after session_start. Returns the prompt file path that was just written
  // by session_start, which gets loaded into the model's system prompt.

  pi.on("resources_discover", (_event, ctx) => {
    const project = detectProject(ctx.cwd);
    const promptPath = path.join(getPromptDir(), `${project}.md`);
    if (fs.existsSync(promptPath)) {
      return { promptPaths: [promptPath] };
    }
    return {};
  });

  // ── Session end: auto-store enriched bookmark ────────────────────────────

  function getGitBranch(cwd: string): string {
    try {
      const { execSync } = require("node:child_process");
      return execSync("git rev-parse --abbrev-ref HEAD 2>/dev/null", { cwd, encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch { return ""; }
  }

  pi.on("session_shutdown", async (_event, ctx) => {
    const cwd = ctx.cwd || process.cwd();
    const project = detectProject(cwd);
    const now = new Date().toISOString().slice(0, 10);
    const branch = getGitBranch(cwd);
    const branchTag = branch ? `, branch=${branch}` : "";

    // LLM distillation of the ended session (LangMem-style): replaces the
    // thin fixed bookmark when configured (memory/distill.json or
    // PI_MEMORY_LITELLM_* env; PI_MEMORY_DISTILL=0 disables). Sessions with
    // no conversation store no bookmark at all — zero-activity teardowns
    // previously wrote junk entries.
    let transcript = "";
    try {
      transcript = extractTranscript(ctx.sessionManager.getEntries() as { type: string; message?: { role: string; content: unknown } }[]);
    } catch { /* session access is best-effort */ }

    let distilled: string | null = null;
    const distillCfg = loadDistillConfig();
    if (distillCfg && transcript) {
      distilled = await distillSession(transcript, project, distillCfg);
    }

    if (distilled || transcript.trim().length > 0) {
      storeMemory({
        category: "session",
        topic: `Session in ${project} — ${now}${branch ? ` (${branch})` : ""}`,
        content: distilled
          ?? `Session completed in ${project} on ${now}.${branchTag}`
            + ` Key activities, decisions, and outcomes should be stored as separate entries using memory_store.`,
        tags: [project, "session", now, ...(distilled ? ["distilled"] : []), ...(branch ? [branch] : [])],
        importance: 2,
        cwd,
        sessionFile: detectSessionFile(process.env.PI_SESSION_ID),
      });
    }

    // Prune old low-importance entries (auto-maintenance, TTL from PI_MEMORY_TTL_DAYS)
    const ttlDays = getTTLDays();
    const pruned = pruneOldMemories(ttlDays, 3);
    if (pruned > 0 && ctx.hasUI) {
      ctx.ui.notify(`\u{1F9E0} Pruned ${pruned} old low-importance memories (TTL: ${ttlDays}d)`, "info");
    }

    // Rate-distortion compaction (FadeMem/SCM): only acts when the store
    // exceeds its byte budget (default 10 MB). Disable with PI_MEMORY_COMPACTION=off.
    if (process.env.PI_MEMORY_COMPACTION !== "off") {
      try {
        const compaction = compactStore();
        if (!compaction.skipped && ctx.hasUI) {
          ctx.ui.notify(
            `\u{1F9E0} Compacted memory: ${compaction.summarized} summarized, ${compaction.deleted} deleted (budget ${Math.round(compaction.budgetBytes / 1024)} KB)`,
            "info",
          );
        }
      } catch (err) {
        console.error("[pi-memory] compaction failed:", err);
      }
    }

    // Flush pending writes to disk before session exits
    flush();
    clearInterval(flushInterval);
  });

  // ── Register: memory_search tool ───────────────────────────────────────────

  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description: "Search pi-memory's experiential database for past learnings, decisions, patterns, and warnings. Use at session start to retrieve prior context.",
    promptSnippet: "memory_search: Retrieve prior experiential learnings from past sessions. Call at session start to load relevant context.",
    parameters: Type.Object({
      query: Type.String({ description: "Search keywords (matches topic, content, tags, project). Empty string returns all sorted by relevance." }),
      limit: Type.Optional(Type.Number({ description: "Max results (default 10)" })),
      category: Type.Optional(Type.String({ description: "Filter by category: insight, pattern, decision, warning, todo" })),
      project: Type.Optional(Type.String({ description: "Filter by project name" })),
      includeSuperseded: Type.Optional(Type.Boolean({ description: "Also return superseded/expired entries (audit/forensics; excluded by default)" })),
    }),
    async execute(
      _id: string,
      params: { query: string; limit?: number; category?: string; project?: string; includeSuperseded?: boolean },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      let results = searchMemories(params.query, params.limit || 10, { includeSuperseded: params.includeSuperseded });

      if (params.category) {
        results = results.filter(r => r.category === params.category);
      }
      if (params.project) {
        // Canonical project ids are lowercase (store.ts lowercases on write); compare
        // case-insensitively so a caller passing "World-Office" does not silently lose entries.
        const want = params.project.toLowerCase();
        results = results.filter(r => r.project.toLowerCase() === want);
      }

      if (results.length === 0) {
        return textResult("No matching memories found.");
      }

      // Compute relevance scores for display
      const lines = results.map(m => {
        const score = relevanceScore(m);
        return formatMemory(m, score);
      });

      return textResult(`Found ${results.length} memory entr${results.length === 1 ? "y" : "ies"} (sorted by relevance):\n\n${lines.join("\n\n")}`);
    },
  });

  // ── Register: memory_store tool ────────────────────────────────────────────

  pi.registerTool({
    name: "memory_store",
    label: "Memory Store",
    description: "Store an experiential learning, decision, pattern, warning, or todo into pi-memory. Auto-deduplicates: if same topic+project+category exists, updates it. Use after completing a task, discovering a workaround, or making an architectural decision.",
    promptSnippet: "memory_store: Persist learnings, patterns, and decisions for future sessions. Auto-deduplicates.",
    parameters: Type.Object({
      topic: Type.String({ description: "Short title for this memory (e.g., 'UFW blocks Docker port 9090')" }),
      content: Type.String({ description: "Detailed description of what was learned, decided, or observed" }),
      category: Type.String({ description: "insight, pattern, decision, warning, or todo" }),
      tags: Type.Optional(Type.String({ description: "Comma-separated tags for search (e.g., 'docker,ufw,networking')" })),
      importance: Type.Optional(Type.Number({ description: "Importance 1-5 (default 3). Use 4-5 for critical learnings." })),
      due: Type.Optional(Type.String({ description: "ISO 8601 datetime when this becomes actionable (prospective memory — surfaces automatically in 'Due now' at session start, e.g. '2026-03-20', '2026-03-20T09:00Z')" })),
    }),
    async execute(
      _id: string,
      params: { topic: string; content: string; category: string; tags?: string; importance?: number; due?: string },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const validCategories: MemoryCategory[] = ["insight", "pattern", "decision", "warning", "todo", "session"];
      const cat = params.category as MemoryCategory;
      if (!validCategories.includes(cat)) {
        const hint = getAllTags().filter(t => t.includes(params.category.toLowerCase())).slice(0, 5);
        const tagHint = hint.length ? `\nDid you mean tags: ${hint.join(", ")}?` : "";
        return textResult(`Invalid category. Choose: ${validCategories.join(", ")}.${tagHint}`);
      }

      // Auto-suggest importance if not provided
      const importance = params.importance !== undefined
        ? Math.min(5, Math.max(1, params.importance))
        : suggestedImportance(cat);

      // Suggest existing tags if none provided
      const tags = params.tags
        ? params.tags.split(",").map(t => t.trim()).filter(Boolean)
        : [];

      const { entry, updated, similar, rejected } = storeMemory({
        category: cat,
        topic: params.topic,
        content: params.content,
        tags,
        importance,
        due: params.due,
        cwd: ctx.cwd,
        sessionFile: detectSessionFile(process.env.PI_SESSION_ID),
      });

      if (rejected) {
        if (ctx.hasUI) {
          ctx.ui.notify(`\u{1F6A7} Rejected by quota: ${params.topic}`, "info");
        }
        return textResult(`⚠️ Not stored: ${rejected}`);
      }

      if (ctx.hasUI) {
        ctx.ui.notify(`\u{1F9E0} ${updated ? "Updated" : "Stored"}: ${params.topic}`, "info");
      }

      const tagTip = tags.length === 0 && getAllTags().length > 0
        ? `\nTip: Add tags to improve search. Existing: ${getAllTags().slice(0, 8).join(", ")}`
        : "";

      // Show similar existing memories (potential duplicates)
      const similarTip = similar && similar.length > 0
        ? `\n\nRelated existing memories:\n${similar.map(m => `  [${m.importance}★] ${m.topic} (${m.timestamp.slice(0, 10)})`).join("\n")}`
        : "";

      return textResult(`${updated ? "Updated" : "Stored"} as [${entry.category}] with id ${entry.id} in project ${entry.project}.${tagTip}${similarTip}`);
    },
  });

  // ── Register: memory_stats tool ────────────────────────────────────────────

  pi.registerTool({
    name: "memory_stats",
    label: "Memory Stats",
    description: "Show pi-memory statistics: total entries, breakdown by category, top projects, and tags. Use to check if memory is populated.",
    promptSnippet: "memory_stats: Show experiential memory statistics",
    parameters: Type.Object({}),
    async execute(
      _id: string,
      _params: object,
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const stats = getStats();
      // Count entries from the current session. Guard the env var: when
      // PI_SESSION_ID is unset, `e.sessionId === undefined` matches every
      // entry with no sessionId and reports the whole store as "this session".
      const sessionId = process.env.PI_SESSION_ID;
      const sessionCount = sessionId
        ? searchMemories("", 99999).filter(e => e.sessionId === sessionId).length
        : 0;
      const lines: string[] = [
        `\u{1F9E0} Pi Memory Stats`,
        `Total entries: ${stats.total}`,
        `Storage: ${getStorePath()}`,
        `This session: ${sessionCount} entries stored`,
        ``,
        `By category:`,
      ];

      for (const [cat, count] of Object.entries(stats.byCategory).sort((a, b) => b[1] - a[1])) {
        lines.push(`  ${cat}: ${count}`);
      }

      lines.push(``, `By project (top 10):`);
      for (const [proj, count] of Object.entries(stats.byProject).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
        lines.push(`  ${proj}: ${count}`);
      }

      if (stats.topTags.length > 0) {
        lines.push(``, `Top tags: ${stats.topTags.join(", ")}`);
      }

      const usage = getUsageStats();
      if (usage.total > 0) {
        lines.push(
          ``,
          `Usage: ${usage.used}/${usage.surfaced} surfaced memories were ever used (${(usage.usedRatio * 100).toFixed(0)}%)`,
        );
      }

      return textResult(lines.join("\n"));
    },
  });

  // ── Register: memory_update tool ──────────────────────────────────────────

  pi.registerTool({
    name: "memory_update",
    label: "Memory Update",
    description: "Update an existing memory entry by ID, or (supersede=true) replace a stale fact with a corrected claim — the old entry stops surfacing but stays for audit. Use supersede when a memory is wrong or outdated, plain update to supplement.",
    promptSnippet: "memory_update: Update or supplement an existing memory entry",
    parameters: Type.Object({
      id: Type.String({ description: "ID of the memory to update (from memory_search results)" }),
      content: Type.Optional(Type.String({ description: "New content (replace existing)" })),
      importance: Type.Optional(Type.Number({ description: "New importance 1-5" })),
      tags: Type.Optional(Type.String({ description: "New comma-separated tags" })),
      supersede: Type.Optional(Type.Boolean({ description: "Create a corrected replacement entry that supersedes this one (for wrong/outdated facts), instead of editing in place" })),
      pinned: Type.Optional(Type.Boolean({ description: "Pin/unpin: pinned memories are always injected into every session's context as standing instructions, regardless of project or relevance" })),
    }),
    async execute(
      _id: string,
      params: { id: string; content?: string; importance?: number; tags?: string; supersede?: boolean; pinned?: boolean },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const updates: Record<string, any> = {};
      if (params.content) updates.content = params.content;
      if (params.importance) updates.importance = Math.min(5, Math.max(1, params.importance));
      if (params.tags) updates.tags = params.tags.split(",").map(t => t.trim()).filter(Boolean);
      if (params.pinned !== undefined) updates.pinned = params.pinned;

      // Updating by id = deliberate consumption → counts as usage
      recordUsage(params.id);

      if (params.supersede) {
        const sup = supersedeMemory(params.id, updates);
        if (!sup) {
          return textResult(`Memory ${params.id} not found. Use memory_search to find valid IDs.`);
        }
        if (_ctx?.hasUI) {
          _ctx.ui.notify(`\u{1F9E0} Superseded: ${sup.superseded.topic} → ${sup.replacement.topic}`, "info");
        }
        return textResult(`Superseded ${params.id} with ${sup.replacement.id}: ${sup.replacement.topic}. The old entry no longer surfaces in searches.`);
      }

      const result = updateMemory(params.id, updates);
      if (!result) {
        return textResult(`Memory ${params.id} not found. Use memory_search to find valid IDs.`);
      }

      if (_ctx?.hasUI) {
        _ctx.ui.notify(`\u{1F9E0} Updated: ${result.topic}`, "info");
      }

      return textResult(`Updated memory ${params.id}: ${result.topic}`);
    },
  });

  // ── Register: memory_delete tool ──────────────────────────────────────────

  pi.registerTool({
    name: "memory_delete",
    label: "Memory Delete",
    description: "Delete a memory entry by ID. Irreversible — use with care.",
    promptSnippet: "memory_delete: Remove a memory entry from the store",
    parameters: Type.Object({
      id: Type.String({ description: "ID of the memory to delete (from memory_search results)" }),
    }),
    async execute(
      _id: string,
      params: { id: string },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const ok = deleteMemory(params.id);
      if (!ok) {
        return textResult(`Memory ${params.id} not found.`);
      }
      return textResult(`Deleted memory ${params.id}.`);
    },
  });

  // ── Register: memory_export tool ──────────────────────────────────────────

  pi.registerTool({
    name: "memory_export",
    label: "Memory Export",
    description: "Export all memories as JSON. Returns a file path to the exported backup.",
    promptSnippet: "memory_export: Backup all memories to a JSON file",
    parameters: Type.Object({}),
    async execute(
      _id: string,
      _params: object,
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const json = exportMemories();
      const outPath = path.join(getStorePath(), "..", `pi-memory-export-${Date.now()}.json`);
      writePrivateExport(outPath, json);
      const stats = getStats();
      return textResult(`Exported ${stats.total} entries to ${outPath}`);
    },
  });

  // ── Register: memory_import tool ──────────────────────────────────────────

  pi.registerTool({
    name: "memory_import",
    label: "Memory Import",
    description: "Import memories from a JSON backup file. Merges with existing memories (no duplicates by ID).",
    promptSnippet: "memory_import: Restore memories from a JSON backup file",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the JSON export file to import" }),
    }),
    async execute(
      _id: string,
      params: { path: string },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      try {
        const content = fs.readFileSync(params.path, "utf-8");
        const imported = importMemories(content, true);
        const stats = getStats();
        return textResult(`Imported ${imported} new entries from ${params.path}. Total: ${stats.total}`);
      } catch (err: any) {
        return textResult(`Import failed: ${err.message}`);
      }
    },
  });

  // ── Register: memory_find tool ────────────────────────────────────────────

  pi.registerTool({
    name: "memory_find",
    label: "Memory Find",
    description: "Look up a memory entry by its ID. Use after memory_search to get full details of a specific result.",
    promptSnippet: "memory_find: Get full details of a memory entry by ID",
    parameters: Type.Object({
      id: Type.String({ description: "ID of the memory to retrieve (from memory_search results)" }),
    }),
    async execute(
      _id: string,
      params: { id: string },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      // Direct id lookup — searchMemories would record access on the whole
      // result set and score the store for no reason.
      const found = findMemoryById(params.id);
      if (!found) {
        return textResult(`Memory ${params.id} not found.`);
      }
      // Looking up by id = deliberate consumption → counts as usage
      recordUsage(params.id);
      const formatted = formatMemory(found, relevanceScore(found));
      return textResult(`Found memory ${params.id}:\n\n${formatted}`);
    },
  });

  // ── Register: session_search tool ─────────────────────────────────────────

  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description: "Full-text search pi's past session transcripts (the .jsonl logs under ~/.pi/agent/sessions). Returns ranked BM25 hits with highlighted snippets. Use to recall what was already tried/said in earlier sessions; pull the verbatim window with session_read.",
    promptSnippet: "session_search: Full-text search past pi session logs to recall what was already tried. Use session_read on a hit for verbatim context.",
    parameters: Type.Object({
      query: Type.String({ description: "Search keywords (matched against conversation text, BM25 ranked)" }),
      limit: Type.Optional(Type.Number({ description: "Max hits (default 20)" })),
      dir: Type.Optional(Type.String({ description: "Restrict to sessions whose cwd-slug dir name contains this substring (e.g. 'pi-memory')" })),
    }),
    async execute(
      _id: string,
      params: { query: string; limit?: number; dir?: string },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const hits = await searchSessions(params.query, {
        limit: params.limit ?? 20,
        dirFilter: params.dir,
      });
      if (hits.length === 0) {
        return textResult(`No matching session messages for "${params.query}".`);
      }
      const lines = hits.map(h =>
        `[${h.session_id}] ${h.dir} | ${h.ts} | ${h.role} pos=${h.position}\n> ${h.snippet}`,
      );
      const hint = `\n\nUse session_read with the session file name and a position range to see the verbatim context. Session files: ${sessionsDirDefault()}.`;
      return textResult(lines.join("\n\n") + hint);
    },
  });

  // ── Register: session_read tool ───────────────────────────────────────────

  pi.registerTool({
    name: "session_read",
    label: "Session Read",
    description: "Read a verbatim line-range window of a pi session transcript (.jsonl). from/to are 0-based file line numbers (inclusive). Pass a bare basename from session_search or a full path.",
    promptSnippet: "session_read: Read the verbatim lines of a past session transcript (use with ranges from session_search hits).",
    parameters: Type.Object({
      file: Type.String({ description: "Basename of a .jsonl session file (resolved against the sessions dir subdirs) or an absolute/relative path" }),
      from: Type.Number({ description: "First file line number (0-based, inclusive)" }),
      to: Type.Number({ description: "Last file line number (0-based, inclusive); capped at a 200-line window" }),
    }),
    async execute(
      _id: string,
      params: { file: string; from: number; to: number },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      let filePath = params.file;
      // A bare basename resolves against each subdir of the sessions dir
      // (first match wins); a path containing a separator is used as given.
      if (path.basename(params.file) === params.file) {
        const root = sessionsDirDefault();
        let resolved = "";
        try {
          for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const cand = path.join(root, ent.name, params.file);
            if (fs.existsSync(cand)) { resolved = cand; break; }
          }
          if (!resolved) {
            const direct = path.join(root, params.file);
            if (fs.existsSync(direct)) resolved = direct;
          }
        } catch { /* sessions dir may not exist yet */ }
        if (resolved) filePath = resolved;
      }

      let from = Math.max(0, Math.floor(params.from));
      let to = Math.floor(params.to);
      let clamped = false;
      if (to - from > 200) { to = from + 199; clamped = true; }

      const out = await readSession(filePath, from, to);
      let text = out.length > 0 ? out : `No transcript window found for ${params.file} (lines ${from}-${to}).`;
      if (clamped) text += `\n(range clamped to ${to - from + 1} lines; max window is 200 — request a narrower range)`;
      return textResult(text);
    },
  });

  // ── Register: session_list tool ───────────────────────────────────────────

  pi.registerTool({
    name: "session_list",
    label: "Session List",
    description: "List recent pi session transcripts (newest first) with their cwd-slug dir, session id, timestamp, message count, and byte size.",
    promptSnippet: "session_list: List recent past session transcripts to pick one to read/search.",
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ description: "Max sessions to list (default 20)" })),
    }),
    async execute(
      _id: string,
      params: { limit?: number },
      _sig: AbortSignal | undefined,
      _up: AgentToolUpdateCallback<any> | undefined,
      _ctx: ExtensionContext,
    ): Promise<AgentToolResult<any>> {
      const all = await listSessions();
      const rows = all.slice(0, params.limit ?? 20);
      if (rows.length === 0) {
        return textResult("No session transcripts found.");
      }
      const lines = rows.map(s =>
        `${s.dir} | ${s.session_id} | ${s.ts} | ${s.messages} msgs | ${s.bytes} B`,
      );
      return textResult(lines.join("\n"));
    },
  });

  // ── Register: /memory command ──────────────────────────────────────────────

  pi.registerCommand("memory", {
    description: "Show pi-memory status and recent entries. Usage: /memory [stats|search <query>|export|prune]",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const stats = getStats();
      const parts = args.trim().toLowerCase();

      if (parts === "stats" || parts === "") {
        const msg = [
          `\u{1F9E0} Pi Memory: ${stats.total} entries, ${Object.keys(stats.byProject).length} projects`,
          `Latest: ${getRecentMemories(3).map(m => `[${m.category}] ${m.topic}`).join(" | ")}`,
          `Storage: ${getStorePath()}`,
        ].join("\n");
        const usage = getUsageStats();
        if (usage.total > 0 && ctx.hasUI) {
          ctx.ui.notify(
            `Usage: ${usage.used}/${usage.surfaced} surfaced memories were ever used (${(usage.usedRatio * 100).toFixed(0)}%)`,
            "info",
          );
        }
        if (ctx.hasUI) ctx.ui.notify(msg, "info");
      } else if (parts.startsWith("search ")) {
        const query = parts.slice(7);
        const results = searchMemories(query, 5);
        const msg = results.length
          ? results.map(m => `[${m.importance}★] ${m.topic}`).join("\n")
          : "No results.";
        if (ctx.hasUI) ctx.ui.notify(msg, "info");
      } else if (parts === "export") {
        const json = exportMemories();
        const outPath = path.join(getStorePath(), "..", `pi-memory-export-${Date.now()}.json`);
        writePrivateExport(outPath, json);
        if (ctx.hasUI) ctx.ui.notify(`\u{1F9E0} Exported to ${outPath}`, "info");
      } else if (parts === "prune") {
        const pruned = pruneOldMemories(90, 3);
        if (ctx.hasUI) ctx.ui.notify(`\u{1F9E0} Pruned ${pruned} old low-importance entries`, "info");
      } else {
        if (ctx.hasUI) ctx.ui.notify("Usage: /memory [stats|search <query>|export|prune]", "info");
      }
    },
  });
}
