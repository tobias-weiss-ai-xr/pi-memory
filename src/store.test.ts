/// <reference types="bun-types" />
// ^ scoped to this file: only the tests run under Bun. The extension itself
// runs inside pi's Node runtime, so we don't load Bun globals project-wide.

/**
 * pi-memory store tests — Bun native test runner.
 *
 * Run with: bun test
 *
 * Isolation model:
 *  - Each test file runs in its own process with its own module registry (Bun).
 *  - The store directory is pinned to a throwaway temp dir by setting
 *    PI_MEMORY_STORE_DIR BEFORE the dynamic import of ./store.js (imports are
 *    hoisted, so a top-level `await import` guarantees the env is set first).
 *  - Store-dependent suites call resetStore() in beforeEach for full isolation.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

// ── Environment must be set before store.js is imported ────────────────────
const TEST_DIR = path.join(os.tmpdir(), `pi-memory-store-test-${process.pid}-${Date.now()}`);
process.env.PI_MEMORY_STORE_DIR = TEST_DIR;

// Dynamic import = guaranteed to run after the env assignment above.
const store = await import("./store.js");
const {
  storeMemory,
  searchMemories,
  searchExplain,
  getStats,
  getContextMemories,
  deleteMemory,
  updateMemory,
  pruneOldMemories,
  suggestedImportance,
  formatMemory,
  exportMemories,
  importMemories,
  getStorePath,
  getTTLDays,
  getMaxContextMemories,
  applyImportanceDecay,
  highlightMatches,
  flush,
  invalidateCache,
  detectProject,
} = store;
type MemoryCategory = import("./store.js").MemoryCategory;

/** Wipe the store file + cache so each test starts from a clean slate.
 *  The store debounces writes (100ms), so we drain any straggler timer from
 *  a previous test before wiping — otherwise it can fire mid-test and
 *  rewrite the file we just deleted, producing flaky failures.
 *
 *  We remove the directory at the module's ACTUAL configured path
 *  (getStorePath) rather than an assumed TEST_DIR: when several test files
 *  share a process, store.ts may have captured whichever env value won the
 *  import race, so only the real path is guaranteed correct. */
async function resetStore(): Promise<void> {
  flush();
  await new Promise((r) => setTimeout(r, 150)); // let any pending debounce fire
  flush();
  fs.rmSync(path.dirname(getStorePath()), { recursive: true, force: true });
  invalidateCache();
}

// ─── detectProject: canonical repo id incl. git worktrees ───────────────

describe("detectProject", () => {
  it("resolves a git WORKTREE to its main repo's remote name", () => {
    // Hand-built fixture: git worktrees have a .git FILE ("gitdir: <main>/.git/worktrees/<n>")
    // whose config lives in the MAIN repo — that's all detectProject reads.
    const tmp = path.join(os.tmpdir(), `pi-mem-dp-${Date.now()}`);
    try {
      const config = "[remote \"origin\"]\n\turl = https://github.com/x/opensme-compose.git\n";
      fs.mkdirSync(path.join(tmp, "main", ".git", "worktrees", "P1"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "main", ".git", "config"), config);
      fs.mkdirSync(path.join(tmp, "wt", "P1"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "wt", "P1", ".git"), `gitdir: ${path.join(tmp, "main", ".git", "worktrees", "P1")}\n`);
      expect(detectProject(path.join(tmp, "main"))).toBe("opensme-compose");
      expect(detectProject(path.join(tmp, "wt", "P1"))).toBe("opensme-compose"); // was: "p1"
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to basename for non-git dirs", () => {
    expect(detectProject("/home/u/some/dir/")).toBe("dir");
  });
});

// ─── Pure logic: suggestedImportance ─────────────────────────────────────────

describe("suggestedImportance", () => {
  const cases: Array<[MemoryCategory, number]> = [
    ["warning", 4],
    ["decision", 4],
    ["insight", 3],
    ["pattern", 3],
    ["todo", 2],
    ["session", 1],
  ];

  for (const [category, expected] of cases) {
    it(`maps ${category} to ${expected}`, () => {
      expect(suggestedImportance(category)).toBe(expected);
    });
  }
});

// ─── Pure logic: formatMemory ─────────────────────────────────────────────────

describe("formatMemory", () => {
  const mock: import("./store.js").MemoryEntry = {
    id: "test",
    timestamp: new Date().toISOString(),
    project: "test-project",
    category: "insight",
    topic: "Test memory",
    content: "This is a test memory entry",
    tags: ["test", "demo"],
    importance: 4,
  };

  it("renders stars, score, project, topic and content", () => {
    const out = formatMemory(mock, 0.85);
    expect(out).toContain("★★★★");
    expect(out).toContain("85%");
    expect(out).toContain("Test memory");
    expect(out).toContain("test-project");
    expect(out).toContain("This is a test");
  });

  it("omits the score when not provided", () => {
    expect(formatMemory(mock)).not.toContain("%");
  });

  it("includes the date and tags", () => {
    const out = formatMemory(mock);
    expect(out).toContain(mock.timestamp.slice(0, 10));
    expect(out).toContain("[test, demo]");
  });
});

// ─── Config: TTL ───────────────────────────────────────────────────────────────

describe("TTL config (PI_MEMORY_TTL_DAYS)", () => {
  afterEach(() => {
    delete process.env.PI_MEMORY_TTL_DAYS;
  });

  it("reads a valid value", () => {
    process.env.PI_MEMORY_TTL_DAYS = "180";
    expect(getTTLDays()).toBe(180);
  });

  it("falls back to 90 for non-numeric input", () => {
    process.env.PI_MEMORY_TTL_DAYS = "invalid";
    expect(getTTLDays()).toBe(90);
  });

  it("falls back to 90 when below the minimum of 7", () => {
    process.env.PI_MEMORY_TTL_DAYS = "0";
    expect(getTTLDays()).toBe(90);
  });

  it("defaults to 90 when unset", () => {
    delete process.env.PI_MEMORY_TTL_DAYS;
    expect(getTTLDays()).toBe(90);
  });
});

// ─── Config: max context memories ─────────────────────────────────────────────

describe("max context config (PI_MEMORY_MAX_CONTEXT)", () => {
  afterEach(() => {
    delete process.env.PI_MEMORY_MAX_CONTEXT;
  });

  it("reads a valid value", () => {
    process.env.PI_MEMORY_MAX_CONTEXT = "12";
    expect(getMaxContextMemories()).toBe(12);
  });

  it("rejects values above the allowed range", () => {
    process.env.PI_MEMORY_MAX_CONTEXT = "99";
    expect(getMaxContextMemories()).toBe(8);
  });

  it("rejects values below the allowed range", () => {
    process.env.PI_MEMORY_MAX_CONTEXT = "0";
    expect(getMaxContextMemories()).toBe(8);
  });

  it("defaults to 8 when unset", () => {
    delete process.env.PI_MEMORY_MAX_CONTEXT;
    expect(getMaxContextMemories()).toBe(8);
  });
});

// ─── Pure logic: applyImportanceDecay ─────────────────────────────────────────

describe("applyImportanceDecay", () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const entry = (importance: number, days: number) => ({
    id: "d",
    timestamp: daysAgo(days),
    project: "test",
    category: "warning" as const,
    topic: "Decay",
    content: "x",
    tags: [],
    importance,
  });

  it("keeps a fresh entry at full importance", () => {
    expect(applyImportanceDecay(entry(5, 0))).toBe(5);
  });

  it("decays a 200-day-old entry by 1", () => {
    expect(applyImportanceDecay(entry(5, 200))).toBe(4);
  });

  it("decays a 400-day-old entry by 2", () => {
    expect(applyImportanceDecay(entry(5, 400))).toBe(3);
  });

  it("floors at importance 1", () => {
    expect(applyImportanceDecay(entry(1, 400))).toBe(1);
  });
});

// ─── Pure logic: highlightMatches ─────────────────────────────────────────────

describe("highlightMatches", () => {
  it("bolds matching terms", () => {
    expect(highlightMatches("Docker networking is tricky", "docker")).toContain("**Docker**");
  });

  it("does not bold non-matching terms", () => {
    const out = highlightMatches("Docker networking is tricky", "docker");
    expect(out).not.toContain("tricky**");
  });

  it("respects word boundaries for prefix matches", () => {
    const out = highlightMatches("Networking and Internet", "net");
    expect(out).toContain("**Net**working");
    expect(out).not.toContain("**Internet**");
    expect(out).not.toContain("**ernet**");
  });

  it("highlights multiple terms", () => {
    const out = highlightMatches("Docker networking issues", "docker net");
    expect(out).toContain("**Docker**");
    expect(out).toContain("**net**working");
  });

  it("returns text unchanged for an empty query", () => {
    expect(highlightMatches("Some text", "")).toBe("Some text");
  });

  it("treats punctuation as a valid boundary", () => {
    expect(highlightMatches("Price is $10.00", "10")).toContain("**10**");
  });

  it("highlights unicode matches", () => {
    expect(highlightMatches("Kubernetes Pod网络", "网络")).toContain("**网络**");
  });

  it("returns text unchanged when nothing matches", () => {
    expect(highlightMatches("Some text here", "xyznonexistent")).toBe("Some text here");
  });

  it("highlights a single character at a word boundary", () => {
    expect(highlightMatches("Docker and K8s", "d")).toContain("**D**ocker");
  });
});

// ─── Store: export / import ───────────────────────────────────────────────────

describe("export and import", () => {
  beforeEach(resetStore);

  it("exports entries as valid JSON with an entries array", () => {
    const { entry } = storeMemory({ category: "insight", topic: "Export test", content: "test", tags: ["test"], importance: 3 });
    const parsed = JSON.parse(exportMemories());
    expect(Array.isArray(parsed.entries)).toBe(true);
    expect(parsed.entries.length).toBeGreaterThan(0);
    expect(parsed.entries[0].id).toBe(entry.id);
  });

  it("imports a fresh dump back into an empty store", async () => {
    storeMemory({ category: "insight", topic: "Import me", content: "x", tags: ["t"], importance: 3 });
    const dumped = exportMemories();
    await resetStore();
    const count = importMemories(dumped);
    expect(count).toBe(1);
    expect(searchMemories("Import me", 5).length).toBe(1);
  });

  it("merges without duplicating on re-import", () => {
    storeMemory({ category: "insight", topic: "Dedupe me", content: "x", tags: ["t"], importance: 3 });
    const dumped = exportMemories();
    // Re-importing identical data must add 0 new entries (dedup by id)
    expect(importMemories(dumped)).toBe(0);
  });
});

// ─── Store: findSimilar ───────────────────────────────────────────────────────

describe("findSimilar", () => {
  beforeEach(resetStore);

  it("returns similar entries when an overlapping one is stored", () => {
    storeMemory({
      category: "insight",
      topic: "Docker networking issue",
      content: "Docker containers cannot reach host services on VPN IPs because of network namespaces",
      tags: ["docker"],
      importance: 4,
    });
    const similar = storeMemory({
      category: "insight",
      topic: "Prometheus scrape failing",
      content: "Prometheus on bridge network cannot scrape node_exporter on VPN IP without host networking",
      tags: ["docker", "prometheus"],
      importance: 3,
    });
    expect(similar.similar).toBeDefined();
    expect(similar.similar!.length).toBeGreaterThan(0);
  });

  it("returns no suggestions for a completely unique entry", () => {
    const result = storeMemory({
      category: "insight",
      topic: "Totally unrelated topic xyzabc123",
      content: "Completely different content about something else entirely",
      tags: ["unique"],
      importance: 3,
    });
    expect(result.similar === undefined || result.similar!.length === 0).toBe(true);
  });

  it("finds similarity through content overlap", () => {
    storeMemory({
      category: "insight",
      topic: "Prometheus scraping",
      content: "Networking between containers and VPN hosts",
      tags: ["network"],
      importance: 3,
    });
    const byContent = storeMemory({
      category: "insight",
      topic: "Network performance",
      content: "Container networking and host discovery between VPN endpoints",
      tags: ["network"],
      importance: 3,
    });
    expect(byContent.similar).toBeDefined();
  });
});

// ─── Store: searchMemories ────────────────────────────────────────────────────

describe("searchMemories", () => {
  beforeEach(resetStore);

  function seed(): void {
    storeMemory({ category: "warning", topic: "Docker port conflict", content: "Two containers can't bind same port", tags: ["docker", "port"], importance: 4 });
    storeMemory({ category: "insight", topic: "Prometheus networking", content: "Prometheus needs host networking for VPN IP access", tags: ["prometheus", "network"], importance: 5 });
    storeMemory({ category: "decision", topic: "SQLite over JSON", content: "SQLite provides better query performance and FTS", tags: ["database"], importance: 3 });
    storeMemory({ category: "pattern", topic: "Store pattern for state", content: "Centralize state in a single Store module", tags: ["architecture"], importance: 3 });
  }

  it("fuzzy-matches partial words", () => {
    seed();
    const results = searchMemories("net", 10);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some(m => m.topic.includes("network"))).toBe(true);
  });

  it("matches multiple search terms", () => {
    seed();
    expect(searchMemories("docker sql", 10).length).toBeGreaterThanOrEqual(2);
  });

  it("ranks the best exact match first", () => {
    seed();
    const results = searchMemories("prometheus", 10);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].topic.toLowerCase()).toContain("prometheus");
  });

  it("returns no results for a non-existent term", () => {
    seed();
    expect(searchMemories("xyznonexistent12345", 10)).toHaveLength(0);
  });

  it("returns everything sorted by relevance for an empty query", () => {
    seed();
    const all = searchMemories("", 100);
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all[0].importance).toBeGreaterThanOrEqual(all[all.length - 1].importance);
  });

  it("strips punctuation from the query", () => {
    seed();
    expect(searchMemories("docker!@#", 10).length).toBeGreaterThanOrEqual(1);
  });

  it("matches case-insensitively", () => {
    seed();
    expect(searchMemories("DOCKER", 10).length).toBeGreaterThanOrEqual(1);
  });

  it("searches by emoji", () => {
    seed();
    storeMemory({ category: "insight", topic: "Unicode test 🧠", content: "Memory with emoji and 中文", tags: ["unicode", "测试"], importance: 3 });
    expect(searchMemories("🧠", 5).length).toBeGreaterThanOrEqual(1);
  });
});

// ─── Store: searchExplain ─────────────────────────────────────────────────────

describe("searchExplain", () => {
  beforeEach(resetStore);

  it("returns scored results with match detail for matched entries", () => {
    storeMemory({ category: "warning", topic: "Docker port conflict", content: "Two containers can't bind same port", tags: ["docker", "port"], importance: 4 });
    const explained = searchExplain("docker", 3);
    expect(explained.length).toBeGreaterThanOrEqual(1);
    expect(explained[0].score).toBeDefined();
    const matched = explained.filter(r => r.match !== null && r.match.matchedTerms > 0);
    expect(matched.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── Store: updateMemory / deleteMemory ───────────────────────────────────────

describe("updateMemory and deleteMemory", () => {
  beforeEach(resetStore);

  it("returns null when updating a non-existent id", () => {
    expect(updateMemory("nonexistent", { content: "test" })).toBeNull();
  });

  it("returns false when deleting a non-existent id", () => {
    expect(deleteMemory("nonexistent")).toBe(false);
  });

  it("partially updates only the provided fields", () => {
    const { entry } = storeMemory({ category: "insight", topic: "Update partial test", content: "original", tags: ["test"], importance: 2 });
    const updated = updateMemory(entry.id, { importance: 5 });
    expect(updated).not.toBeNull();
    expect(updated!.importance).toBe(5);
    expect(updated!.content).toBe("original");
    expect(updated!.topic).toBe("Update partial test");
  });

  it("is safe under repeated deletes of the same id", () => {
    expect(deleteMemory("nonexistent")).toBe(false);
    expect(deleteMemory("nonexistent2")).toBe(false);
  });
});

// ─── Store: getStats ──────────────────────────────────────────────────────────

describe("getStats", () => {
  beforeEach(resetStore);

  it("reports totals, per-category counts and top tags", () => {
    storeMemory({ category: "warning", topic: "Port conflict", content: "x", tags: ["docker", "port"], importance: 4 });
    storeMemory({ category: "insight", topic: "Networking", content: "x", tags: ["docker", "network"], importance: 3 });
    const stats = getStats();
    expect(stats.total).toBeGreaterThan(0);
    expect(stats.byCategory["warning"]).toBeGreaterThan(0);
    expect(stats.byCategory["insight"]).toBeGreaterThan(0);
    expect(stats.topTags.length).toBeGreaterThan(0);
    expect(stats.topTags).toContain("docker");
  });
});

// ─── Store: flush / persistence ───────────────────────────────────────────────

describe("flush and persistence", () => {
  beforeEach(resetStore);

  it("flush merges disk-only entries instead of clobbering (stale writer)", () => {
    // Session A stores one memory, then goes idle (cache holds 1 entry).
    storeMemory({ category: "insight", topic: "A's memory", content: "from session A", tags: ["a"], importance: 3 });
    flush();
    invalidateCache();

    // Meanwhile an import adds an entry directly to the store file.
    const disk = JSON.parse(fs.readFileSync(getStorePath(), "utf-8"));
    disk.entries.push({
      id: "imported-1", timestamp: new Date().toISOString(), project: "p",
      category: "decision", topic: "Imported memory", content: "from import",
      tags: [], importance: 4,
    });
    fs.writeFileSync(getStorePath(), JSON.stringify(disk));

    // Session A wakes up, stores again, flushes its now-stale cache —
    // the imported entry must survive.
    storeMemory({ category: "warning", topic: "A's second", content: "still session A", tags: ["a"], importance: 4 });
    flush();
    const after = JSON.parse(fs.readFileSync(getStorePath(), "utf-8"));
    const topics = after.entries.map((e: { topic: string }) => e.topic);
    expect(topics).toContain("Imported memory");
    expect(topics).toContain("A's memory");
    expect(topics).toContain("A's second");
  });

  it("flush leaves no temp file behind (atomic rename)", () => {
    storeMemory({ category: "insight", topic: "atomic", content: "x", tags: [], importance: 3 });
    flush();
    expect(fs.existsSync(getStorePath() + ".tmp")).toBe(false);
    expect(() => JSON.parse(fs.readFileSync(getStorePath(), "utf-8"))).not.toThrow();
  });

  it("persists current state to disk and survives a cache reset", () => {
    storeMemory({ category: "insight", topic: "Persist me", content: "x", tags: [], importance: 2 });
    expect(() => flush()).not.toThrow();
    // Reload from disk — entry must still be there
    invalidateCache();
    expect(searchMemories("Persist me", 5).length).toBeGreaterThanOrEqual(1);
  });
});

// ─── Store: getContextMemories ────────────────────────────────────────────────

describe("getContextMemories", () => {
  beforeEach(resetStore);

  it("never surfaces entries belonging to the queried unknown project", () => {
    storeMemory({ category: "warning", topic: "Some cross-project warning", content: "x", tags: ["w"], importance: 4 });
    const ctx = getContextMemories("nonexistent-project-xyz", 5);
    expect(Array.isArray(ctx)).toBe(true);
    expect(ctx.some(m => m.project === "nonexistent-project-xyz")).toBe(false);
  });
});

// ─── Store: pruneOldMemories ──────────────────────────────────────────────────

describe("pruneOldMemories", () => {
  beforeEach(resetStore);

  it("prunes only old low-importance entries and keeps fresh ones", () => {
    // Seed legacy entries with fixed old timestamps via import (no cast hacks)
    const oldDay = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const oldLow: import("./store.js").MemoryEntry = { id: "old-1", timestamp: oldDay(400), project: "unknown", category: "insight", topic: "Old low-importance", content: "x", tags: [], importance: 1 };
    const oldHigh: import("./store.js").MemoryEntry = { id: "old-2", timestamp: oldDay(400), project: "unknown", category: "insight", topic: "Old but important", content: "x", tags: [], importance: 5 };
    importMemories(JSON.stringify({ entries: [oldLow, oldHigh] }), false);
    // Fresh low-importance entry
    storeMemory({ category: "insight", topic: "Fresh low-importance", content: "x", tags: [], importance: 1 });

    const pruned = pruneOldMemories(90);
    expect(pruned).toBe(1);
    // Assert via the exported JSON (search is fuzzy — words like "old" and
    // "important" match other entries, so text search is the wrong probe).
    const after = JSON.parse(exportMemories()) as { entries: import("./store.js").MemoryEntry[] };
    const topics = after.entries.map(e => e.topic);
    expect(topics).not.toContain("Old low-importance");
    expect(topics).toContain("Old but important");
    expect(topics).toContain("Fresh low-importance");
  });
});

// ─── Hardening / edge cases ───────────────────────────────────────────────────

describe("hardening / edge cases", () => {
  beforeEach(resetStore);

  it("handles very long content", () => {
    const longEntry = "x".repeat(10000);
    const { entry } = storeMemory({ category: "insight", topic: "Long content test", content: longEntry, tags: ["long"], importance: 2 });
    expect(entry.content.length).toBe(10000);
  });

  it("stores an empty tags array as-is", () => {
    const { entry } = storeMemory({ category: "insight", topic: "No tags test", content: "test", tags: [], importance: 2 });
    expect(entry.tags).toHaveLength(0);
  });

  it("handles unicode content and tags", () => {
    const { entry } = storeMemory({ category: "insight", topic: "Unicode test 🧠", content: "Memory with emoji and 中文", tags: ["unicode", "测试"], importance: 3 });
    expect(entry.topic).toContain("🧠");
    expect(entry.tags).toContain("测试");
    expect(searchMemories("🧠", 5).length).toBeGreaterThanOrEqual(1);
  });

  it("does not crash on a very long query", () => {
    expect(() => searchMemories("x".repeat(1000))).not.toThrow();
    expect(Array.isArray(searchMemories("x".repeat(1000)))).toBe(true);
  });

  it("does not crash on regex special characters in the query", () => {
    const out = searchMemories(".*+?^${}()|[]\\");
    expect(Array.isArray(out)).toBe(true);
  });

  it("returns an array for an empty query on an empty store", () => {
    expect(Array.isArray(searchMemories(""))).toBe(true);
  });

  it("batches 50 rapid stores without slow writes", () => {
    const start = Date.now();
    for (let i = 0; i < 50; i++) {
      storeMemory({ category: "insight", topic: `Rapid test ${i}`, content: "x", tags: ["rapid"], importance: 1 });
    }
    const duration = Date.now() - start;
    expect(duration).toBeLessThan(2000);
    expect(searchMemories("rapid", 100).length).toBeGreaterThanOrEqual(50);
  });

  it("recovers from a corrupted store file (backs it up first)", () => {
    const storeFile = getStorePath();
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    fs.writeFileSync(storeFile, "{ this is not valid json !!!");
    invalidateCache();
    expect(getStats().total).toBe(0);
    const backups = fs.readdirSync(path.join(path.dirname(storeFile), "backups"));
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── Performance smoke checks ────────────────────────────────────────────────

describe("performance smoke", () => {
  beforeEach(resetStore);

  it("runs 100 searches averaging under 50ms", () => {
    storeMemory({ category: "warning", topic: "Docker port conflict", content: "Two containers can't bind same port", tags: ["docker", "port"], importance: 4 });
    storeMemory({ category: "insight", topic: "Prometheus networking", content: "Prometheus needs host networking for VPN IP access", tags: ["prometheus", "network"], importance: 5 });
    storeMemory({ category: "decision", topic: "SQLite over JSON", content: "SQLite provides better query performance and FTS", tags: ["database"], importance: 3 });
    const start = Date.now();
    for (let i = 0; i < 100; i++) {
      searchMemories("docker network port", 10);
    }
    const avgMs = (Date.now() - start) / 100;
    expect(avgMs).toBeLessThan(50);
  });
});

// ─── Pinned memories (Letta-style core blocks) ──────────────────────────────

describe("pinned memories", () => {
  beforeEach(resetStore);

  it("pinned entry is injected into unrelated projects first", () => {
    storeMemory({ category: "decision", topic: "Never force-push", content: "Force-pushing main is forbidden", tags: ["git"], importance: 4, project: "alpha" });
    const id = searchMemories("Never force-push", 1)[0].id;
    updateMemory(id, { pinned: true });
    const ctx = getContextMemories("totally-other-project", 8);
    expect(ctx[0]?.pinned).toBe(true);
    expect(ctx[0]?.topic).toBe("Never force-push");
  });

  it("pinned entries count toward the context limit and win slots", () => {
    storeMemory({ category: "decision", topic: "Pinned A", content: "a", tags: [], importance: 3, project: "alpha" });
    storeMemory({ category: "insight", topic: "Filler", content: "f", tags: [], importance: 5, project: "beta" });
    updateMemory(searchMemories("Pinned A", 1)[0].id, { pinned: true });
    const ctx = getContextMemories("beta", 1);
    expect(ctx.length).toBe(1);
    expect(ctx[0].topic).toBe("Pinned A");
  });

  it("pin cap: at most getMaxPinned() pinned entries are served", () => {
    for (let i = 0; i < 12; i++) {
      storeMemory({ category: "insight", topic: `Pin ${i}`, content: `c${i}`, tags: [], importance: 3, project: "p" });
    }
    for (let i = 0; i < 12; i++) {
      updateMemory(searchMemories(`Pin ${i}`, 1)[0].id, { pinned: true });
    }
    const ctx = getContextMemories("other", 20);
    expect(ctx.filter(e => e.pinned).length).toBe(store.getMaxPinned());
  });

  it("superseded pinned entry no longer surfaces", () => {
    storeMemory({ category: "decision", topic: "Old claim", content: "wrong", tags: [], importance: 4, project: "a" });
    const id = searchMemories("Old claim", 1)[0].id;
    updateMemory(id, { pinned: true });
    expect(store.supersedeMemory(id, { content: "corrected" })).not.toBeNull();
    const ctx = getContextMemories("b", 8);
    expect(ctx.some(e => e.id === id)).toBe(false);
  });
});

// ─── Per-project quota (write-time flood guard) ─────────────────────────────

describe("per-project quota", () => {
  beforeEach(resetStore);

  function seedProject(project: string, n: number) {
    const entries = Array.from({ length: n }, (_, i) => ({
      id: `${project}-seed-${i}`,
      category: "session" as const,
      timestamp: new Date().toISOString(),
      project,
      topic: `Seed ${i}`,
      content: `seed content ${i}`,
      tags: [],
      importance: 2,
    }));
    importMemories(JSON.stringify({ entries }), true);
  }

  it("rejects low-importance stores once the project is over cap", () => {
    const cap = store.getMaxPerProject();
    seedProject("flood", cap);
    const res = storeMemory({ category: "insight", topic: "Over cap low", content: "x", tags: [], importance: 3, project: "flood" });
    expect(res.rejected).toBeDefined();
    expect(getStats().total).toBe(cap);
  });

  it("accepts importance >= 4 over cap", () => {
    const cap = store.getMaxPerProject();
    seedProject("flood", cap);
    const res = storeMemory({ category: "warning", topic: "Over cap critical", content: "x", tags: [], importance: 4, project: "flood" });
    expect(res.rejected).toBeUndefined();
    expect(getStats().total).toBe(cap + 1);
  });

  it("merging an existing topic is allowed over cap (no new entry)", () => {
    const cap = store.getMaxPerProject();
    seedProject("flood", cap);
    const res = storeMemory({ category: "session", topic: "Seed 1", content: "much longer replacement content that should win the merge", tags: [], importance: 5, project: "flood" });
    expect(res.updated).toBe(true);
    expect(getStats().total).toBe(cap);
  });

  it("quota does not affect other projects", () => {
    const cap = store.getMaxPerProject();
    seedProject("flood", cap);
    const res = storeMemory({ category: "insight", topic: "Other project fine", content: "x", tags: [], importance: 2, project: "quiet" });
    expect(res.rejected).toBeUndefined();
  });

  it("env override PI_MEMORY_MAX_PER_PROJECT", () => {
    process.env.PI_MEMORY_MAX_PER_PROJECT = "2";
    try {
      seedProject("tiny", 2);
      const res = storeMemory({ category: "insight", topic: "Third", content: "x", tags: [], importance: 2, project: "tiny" });
      expect(res.rejected).toBeDefined();
    } finally {
      delete process.env.PI_MEMORY_MAX_PER_PROJECT;
    }
  });
});

// ─── Fuzzy dedupe (mem0-inspired pollution control) ─────────────────────────

describe("fuzzy dedupe", () => {
  beforeEach(resetStore);

  it("same topic in different case merges (not a new entry)", () => {
    storeMemory({ category: "insight", topic: "Docker Port Conflict", content: "Two containers cannot bind the same host port", tags: [], importance: 3, project: "a" });
    const res = storeMemory({ category: "insight", topic: "docker port conflict ", content: "Two containers cannot bind the same host port", tags: [], importance: 3, project: "a" });
    expect(res.updated).toBe(true);
    expect(getStats().total).toBe(1);
  });

  it("near-identical content with different topic fuzzy-merges", () => {
    storeMemory({ category: "warning", topic: "Postgres port", content: "Never publish 5433 on this host: host-native postgres binds it; use 5434 for containers", tags: ["docker"], importance: 4, project: "infra" });
    const res = storeMemory({ category: "warning", topic: "Port 5433 reserved", content: "Never publish 5433 on this host: host-native postgres binds it; use 5434 for containers", tags: ["ports"], importance: 3, project: "infra" });
    expect(res.updated).toBe(true);
    expect(getStats().total).toBe(1);
    expect(res.entry.importance).toBe(4);
    expect(res.entry.tags).toContain("ports");
    expect(res.entry.tags).toContain("docker");
  });

  it("different facts with overlapping words are stored separately", () => {
    storeMemory({ category: "insight", topic: "Bun install", content: "bun install with frozen lockfile requires that the lockfile is committed to the repository before CI can pass", tags: [], importance: 3, project: "js" });
    const res = storeMemory({ category: "insight", topic: "Bun test", content: "bun test runs property based tests with fast-check when it is installed as a dev dependency first", tags: [], importance: 3, project: "js" });
    expect(res.updated).toBe(false);
    expect(getStats().total).toBe(2);
  });

  it("fuzzy dedupe stays within project+category", () => {
    storeMemory({ category: "warning", topic: "A", content: "the quick brown fox jumps over the lazy dog again and again every single time", tags: [], importance: 3, project: "one" });
    const res = storeMemory({ category: "insight", topic: "B", content: "the quick brown fox jumps over the lazy dog again and again every single time", tags: [], importance: 3, project: "two" });
    expect(res.updated).toBe(false);
    expect(getStats().total).toBe(2);
  });

  it("env override PI_MEMORY_FUZZY_THRESHOLD=1 disables fuzzy merging", () => {
    process.env.PI_MEMORY_FUZZY_THRESHOLD = "1";
    try {
      storeMemory({ category: "warning", topic: "X", content: "alpha beta gamma delta epsilon zeta eta theta iota kappa", tags: [], importance: 3, project: "p" });
      const res = storeMemory({ category: "warning", topic: "Y", content: "alpha beta gamma delta epsilon zeta eta theta iota kappa", tags: [], importance: 3, project: "p" });
      expect(res.updated).toBe(false);
      expect(getStats().total).toBe(2);
    } finally {
      delete process.env.PI_MEMORY_FUZZY_THRESHOLD;
    }
  });
});

describe("flush vs external store changes (mtime rebase)", () => {
  beforeEach(resetStore);

  const readDisk = (): { entries: { id: string; importance?: number }[] } =>
    JSON.parse(fs.readFileSync(getStorePath(), "utf-8"));

  it("respects an external purge instead of resurrecting deleted entries", () => {
    storeMemory({ category: "insight", topic: "A", content: "keep me around for the purge test", tags: [], importance: 3, project: "p" });
    storeMemory({ category: "insight", topic: "B", content: "purge victim with distinct content entirely", tags: [], importance: 3, project: "p" });
    flush();

    // External curation removes B directly on disk
    const disk = readDisk();
    expect(disk.entries.length).toBe(2);
    const external = disk.entries.filter(e => !(e as { content?: string }).content?.includes("purge victim"));
    fs.writeFileSync(getStorePath(), JSON.stringify({ entries: external }, null, 2));

    // This process then stores something new and flushes
    storeMemory({ category: "insight", topic: "C", content: "written after the external purge happened", tags: [], importance: 3, project: "p" });
    flush();

    const after = readDisk();
    expect(after.entries.length).toBe(2);
    expect(after.entries.some(e => (e as { content?: string }).content?.includes("purge victim"))).toBe(false);
    expect(after.entries.some(e => (e as { content?: string }).content?.includes("external purge happened"))).toBe(true);
  });

  it("preserves local edits across an external change", () => {
    const { entry } = storeMemory({ category: "insight", topic: "E", content: "editable entry for the rebase test", tags: [], importance: 3, project: "p" });
    flush();

    // External touch (mtime bump) without touching our entry
    const disk = readDisk();
    fs.writeFileSync(getStorePath(), JSON.stringify(disk, null, 2));

    updateMemory(entry.id, { importance: 5 });
    flush();

    const after = readDisk();
    expect(after.entries.find(e => e.id === entry.id)?.importance).toBe(5);
  });

  it("keeps local deletions across an external change and keeps external additions", () => {
    const { entry: doomed } = storeMemory({ category: "insight", topic: "D", content: "deleted locally then externally touched store", tags: [], importance: 3, project: "p" });
    flush();

    // External writer adds an entry
    const disk = readDisk();
    const added = { id: "ext-1", type: "memory", topic: "ext", content: "external import adds this entry to the store", category: "insight", tags: [], importance: 2, project: "p", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), access_count: 0 };
    disk.entries.push(added);
    fs.writeFileSync(getStorePath(), JSON.stringify(disk, null, 2));

    expect(deleteMemory(doomed.id)).toBe(true);
    flush();

    const after = readDisk();
    expect(after.entries.some(e => e.id === doomed.id)).toBe(false);
    expect(after.entries.some(e => e.id === "ext-1")).toBe(true);
  });
});
