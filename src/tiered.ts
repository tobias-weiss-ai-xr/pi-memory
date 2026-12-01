/**
 * pi-memory: Hierarchical memory tiers with Graphiti integration
 *
 * Implements 3-tier memory architecture:
 *   - Session: Ephemeral, in-memory (current session only)
 *   - Episodic: Persistent, JSON-file (last ~7 days)
 *   - Long-term: Graphiti MCP (permanent, cross-agent)
 *
 * Research foundation: H-Memory (2026), LongMem (2025)
 * "Hierarchical Memory Systems for LLM Agents"
 */

import * as child_process from "node:child_process";
import * as path from "node:path";
import * as os from "node:os";
import { MemoryEntry, MemoryCategory, storeMemory, getMemoriesByProject, getRecentMemories, deleteMemory } from "./store";

// ─── Tier Types ─────────────────────────────────────────────────────────────

export type MemoryTier = "session" | "episodic" | "long-term";

/** Extended memory entry with tier information */
export interface TieredMemoryEntry extends MemoryEntry {
  tier: MemoryTier;
  tier_timestamp: string;  // When promoted to this tier
  access_count: number;     // For auto-promotion heuristics
  last_accessed: string;    // ISO 8601
}

/** Promotion rules based on research: H-Memory (2026) */
export interface PromotionRules {
  // Promote to episodic if accessed more than N times in session
  session_to_episodic_access_threshold: number;
  // Promote to episodic if importance >= N
  session_to_episodic_importance_threshold: number;
  // Promote to long-term if accessed more than N times in episodic
  episodic_to_longterm_access_threshold: number;
  // Promote to long-term if importance >= N
  episodic_to_longterm_importance_threshold: number;
  // Max session memories before auto-pruning
  max_session_memories: number;
  // Days before episodic memories are candidates for long-term promotion
  episodic_retention_days: number;
}

// Default promotion rules based on H-Memory paper
const DEFAULT_RULES: PromotionRules = {
  session_to_episodic_access_threshold: 3,
  session_to_episodic_importance_threshold: 4,
  episodic_to_longterm_access_threshold: 5,
  episodic_to_longterm_importance_threshold: 5,
  max_session_memories: 100,
  episodic_retention_days: 7,
};

// ─── Graphiti Integration ───────────────────────────────────────────────────

/** Graphiti MCP client for long-term storage */
export class GraphitiClient {
  private scriptPath: string;
  private groupId: string;

  // ponytail: NO hyphen — FalkorDB/RediSearch parses `-` in `(@group_id:"pi-memory")` as a
  // negation operator → "Syntax error near pi", and the server's queue worker silently fails every
  // episode in a hyphenated group (get_episodes then returns nothing, forever).
  constructor(groupId: string = "pimemory") {
    // Try common locations for graphiti-mcp.sh
    const candidates = [
      process.env.GRAPHITI_SCRIPT,
      path.join(os.homedir(), ".config", "opencode", "scripts", "graphiti-mcp.sh"),
      path.join(os.homedir(), ".pi", "agent", "scripts", "graphiti-mcp.sh"),
      "/usr/local/bin/graphiti-mcp.sh",
    ];
    
    this.scriptPath = candidates.find((p) => p && child_process.spawnSync("test", ["-f", p!], { stdio: "pipe" }).status === 0) ||
      candidates[1]!; // fallback to opencode default
    
    this.groupId = groupId;
  }

  /** Check if Graphiti is available */
  isAvailable(): boolean {
    try {
      const result = child_process.spawnSync(this.scriptPath, ["get_status"], {
        stdio: "pipe",
        timeout: 5000,
      });
      return result.status === 0;
    } catch {
      return false;
    }
  }

  /** Store a memory in Graphiti with bitemporal metadata */
  store(entry: TieredMemoryEntry): boolean {
    if (!this.isAvailable()) {
      console.warn("[tiered-memory] Graphiti not available, skipping long-term storage");
      return false;
    }

    try {
      const args = [
        "add_memory",
        entry.topic,
        this.formatContent(entry),
        this.groupId,
        "--valid-from",
        entry.tier_timestamp,
      ];

      const result = child_process.spawnSync(this.scriptPath, args, {
        stdio: "pipe",
        timeout: 10000,
      });

      if (result.status !== 0) {
        console.error("[tiered-memory] Graphiti store failed:", result.stderr.toString());
        return false;
      }

      return true;
    } catch (err) {
      console.error("[tiered-memory] Error storing to Graphiti:", err);
      return false;
    }
  }

  /** Search memories from Graphiti */
  search(query: string, limit: number = 10): string {
    if (!this.isAvailable()) {
      return "";
    }

    try {
      const result = child_process.spawnSync(this.scriptPath, [
        "search_nodes",
        query,
        this.groupId,
      ], {
        stdio: "pipe",
        timeout: 10000,
      });

      if (result.status === 0) {
        return result.stdout.toString();
      }
      return "";
    } catch {
      return "";
    }
  }

  /** Format entry for Graphiti storage (include all metadata as YAML frontmatter) */
  private formatContent(entry: TieredMemoryEntry): string {
    const meta = [
      `id: ${entry.id}`,
      `category: ${entry.category}`,
      `project: ${entry.project}`,
      `tier: ${entry.tier}`,
      `tier_timestamp: ${entry.tier_timestamp}`,
      `importance: ${entry.importance}`,
      `access_count: ${entry.access_count}`,
      `tags: [${entry.tags.map(t => `"${t}"`).join(", ")}]`,
      `session_id: ${entry.sessionId || ""}`,
      `original_timestamp: ${entry.timestamp}`,
    ].join("\n");

    return `---\n${meta}\n---\n\n${entry.content}`;
  }

  /** Parse Graphiti content back to entry (simplified) */
  static parseContent(content: string): Partial<TieredMemoryEntry> | null {
    // Simple YAML frontmatter parser for metadata
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
    if (!frontmatterMatch) return null;

    const meta = frontmatterMatch[1];
    const data: Record<string, string> = {};
    
    for (const line of meta.split("\n")) {
      const [key, ...valueParts] = line.split(": ").filter(p => p);
      if (key && valueParts.length > 0) {
        data[key] = valueParts.join(": ");
      }
    }

    return {
      id: data["id"],
      category: data["category"] as MemoryCategory,
      project: data["project"],
      tier: data["tier"] as MemoryTier,
      tier_timestamp: data["tier_timestamp"],
      importance: parseInt(data["importance"] || "3"),
      access_count: parseInt(data["access_count"] || "0"),
      sessionId: data["session_id"] || undefined,
      tags: data["tags"] ? JSON.parse(data["tags"].replace(/'/g, '"')) : [],
      timestamp: data["original_timestamp"] || new Date().toISOString(),
      content: content.replace(frontmatterMatch[0], "").trim(),
    };
  }
}

// ─── Session Memory (In-Memory) ────────────────────────────────────────────

/** In-memory session store (cleared at session end) */
export class SessionMemory {
  private entries: Map<string, TieredMemoryEntry> = new Map();
  private accessCounts: Map<string, number> = new Map();
  private rules: PromotionRules;

  constructor(rules: Partial<PromotionRules> = {}) {
    this.rules = { ...DEFAULT_RULES, ...rules };
  }

  add(entry: Omit<TieredMemoryEntry, "id" | "tier" | "tier_timestamp" | "access_count" | "last_accessed">): TieredMemoryEntry {
    const now = new Date().toISOString();
    const baseEntry: TieredMemoryEntry = {
      ...entry as MemoryEntry,
      id: `sess_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      tier: "session",
      tier_timestamp: now,
      access_count: 0,
      last_accessed: now,
    };

    this.entries.set(baseEntry.id, baseEntry);
    this.accessCounts.set(baseEntry.id, 0);

    // Auto-prune if exceeding max
    if (this.entries.size > this.rules.max_session_memories) {
      this.prune();
    }

    return baseEntry;
  }

  get(id: string): TieredMemoryEntry | null {
    const entry = this.entries.get(id);
    if (entry) {
      const count = (this.accessCounts.get(id) || 0) + 1;
      this.accessCounts.set(id, count);
      entry.access_count = count;
      entry.last_accessed = new Date().toISOString();
    }
    return entry || null;
  }

  search(query: string): TieredMemoryEntry[] {
    const q = query.toLowerCase();
    return [...this.entries.values()]
      .filter(e => 
        e.topic.toLowerCase().includes(q) ||
        e.content.toLowerCase().includes(q) ||
        e.tags.some(t => t.toLowerCase().includes(q))
      )
      .sort((a, b) => b.access_count - a.access_count);
  }

  /** Promote session memory to episodic storage */
  promoteToEpisodic(id: string): MemoryEntry | null {
    const entry = this.entries.get(id);
    if (!entry) return null;

    // Create episodic copy without tier metadata (for compatibility)
    const episodicEntry: Omit<MemoryEntry, "id" | "timestamp" | "project"> = {
      category: entry.category,
      topic: entry.topic,
      content: entry.content,
      tags: entry.tags,
      importance: entry.importance,
      filePaths: entry.filePaths,
      sessionId: entry.sessionId,
    };

    // Store to episodic via main pi-memory store
    const result = storeMemory({
      ...episodicEntry,
      project: entry.project,
      cwd: undefined, // will auto-detect
    });

    // Remove from session
    this.entries.delete(id);
    this.accessCounts.delete(id);

    return result.entry;
  }

  /** Auto-promote eligible session memories */
  autoPromote(): MemoryEntry[] {
    const promoted: MemoryEntry[] = [];
    const now = new Date();

    for (const [id, entry] of this.entries) {
      const shouldPromoteByAccess = entry.access_count >= this.rules.session_to_episodic_access_threshold;
      const shouldPromoteByImportance = entry.importance >= this.rules.session_to_episodic_importance_threshold;

      if (shouldPromoteByAccess || shouldPromoteByImportance) {
        const result = this.promoteToEpisodic(id);
        if (result) promoted.push(result);
      }
    }

    return promoted;
  }

  /** Prune lowest-access session memories */
  private prune(): void {
    const threshold = this.rules.max_session_memories * 0.8; // keep 80%
    const toRemove = [...this.entries.entries()]
      .sort((a, b) => a[1].access_count - b[1].access_count)
      .slice(0, this.entries.size - Math.floor(threshold))
      .map(([id]) => id);

    for (const id of toRemove) {
      this.entries.delete(id);
      this.accessCounts.delete(id);
    }
  }

  /** Clear all session memories (called at session end) */
  clear(): void {
    this.entries.clear();
    this.accessCounts.clear();
  }

  size(): number {
    return this.entries.size;
  }
}

// ─── Tiered Memory Manager ─────────────────────────────────────────────────

/** Unified tiered memory manager */
export class TieredMemoryManager {
  private session: SessionMemory;
  private graphiti: GraphitiClient;
  private rules: PromotionRules;

  constructor(rules: Partial<PromotionRules> = {}) {
    this.rules = { ...DEFAULT_RULES, ...rules };
    this.session = new SessionMemory(this.rules);
    this.graphiti = new GraphitiClient();
  }

  /** Store a memory with automatic tier placement */
  store(entry: Omit<TieredMemoryEntry, "id" | "tier" | "tier_timestamp" | "access_count" | "last_accessed">): TieredMemoryEntry | MemoryEntry {
    // Route to appropriate tier based on importance
    const importance = entry.importance || 3;

    if (importance >= this.rules.episodic_to_longterm_importance_threshold) {
      // High importance → store directly in Graphiti (long-term)
      const tieredEntry: TieredMemoryEntry = {
        ...entry as MemoryEntry,
        id: this.generateId(),
        tier: "long-term",
        tier_timestamp: new Date().toISOString(),
        access_count: 0,
        last_accessed: new Date().toISOString(),
      };

      if (this.graphiti.store(tieredEntry)) {
        return tieredEntry;
      }
      // Fallback to episodic if Graphiti unavailable
    }

    // Store in session with potential auto-promotion
    return this.session.add(entry);
  }

  /** Search across all tiers */
  search(query: string, limit: number = 20): Array<TieredMemoryEntry | MemoryEntry> {
    const results: Array<TieredMemoryEntry | MemoryEntry> = [];

    // Search session first (fastest, most relevant)
    const sessionResults = this.session.search(query);
    results.push(...sessionResults.slice(0, limit / 2));

    // Search episodic (JSON file)
    const episodicResults = getRecentMemories(limit / 2).filter(e =>
      e.topic.toLowerCase().includes(query.toLowerCase()) ||
      e.content.toLowerCase().includes(query.toLowerCase())
    );
    results.push(...episodicResults.slice(0, limit / 2));

    // Search Graphiti if available (long-term)
    if (this.graphiti.isAvailable()) {
      const graphitiRaw = this.graphiti.search(query, limit / 2);
      // Parse Graphiti results (simplified for now)
      // In practice, we'd parse the MCP response and convert to TieredMemoryEntry
    }

    return results.sort((a, b) => {
      // Sort by access count (if available) and timestamp
      const aAccess = (a as TieredMemoryEntry).access_count || 0;
      const bAccess = (b as TieredMemoryEntry).access_count || 0;
      const aTime = new Date((a as TieredMemoryEntry).last_accessed || a.timestamp).getTime();
      const bTime = new Date((b as TieredMemoryEntry).last_accessed || b.timestamp).getTime();
      return bAccess - aAccess || bTime - aTime;
    }).slice(0, limit);
  }

  /** Promote episodic memories to long-term (Graphiti) */
  async promoteToLongTerm(project: string, daysOld: number = 7): Promise<number> {
    if (!this.graphiti.isAvailable()) {
      console.warn("[tiered-memory] Graphiti not available, skipping long-term promotion");
      return 0;
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - daysOld);

    const episodicMemories = getMemoriesByProject(project, 100);
    let promoted = 0;

    for (const entry of episodicMemories) {
      const entryDate = new Date(entry.timestamp);
      
      if (entryDate < cutoff) {
        // Check if should promote based on importance
        if (entry.importance >= this.rules.episodic_to_longterm_importance_threshold) {
          const tieredEntry: TieredMemoryEntry = {
            ...entry,
            id: entry.id,
            tier: "long-term",
            tier_timestamp: entry.timestamp,
            access_count: 0, // TODO: track access counts
            last_accessed: entry.timestamp,
          };

          if (this.graphiti.store(tieredEntry)) {
            // Delete from episodic after successful promotion
            deleteMemory(entry.id);
            promoted++;
          }
        }
      }
    }

    return promoted;
  }

  /** Periodic maintenance: auto-promote and prune */
  async maintenance(): Promise<{ sessionPromoted: number; episodicPromoted: number }> {
    // Auto-promote session memories
    const sessionPromoted = this.session.autoPromote().length;

    // Promote old episodic memories to Graphiti
    const episodicPromoted = await this.promoteToLongTerm("all", this.rules.episodic_retention_days);

    return { sessionPromoted, episodicPromoted };
  }

  /** Get all entries across tiers for a project */
  getProjectMemories(project: string): Array<TieredMemoryEntry | MemoryEntry> {
    const results: Array<TieredMemoryEntry | MemoryEntry> = [];

    // Add session memories for this project
    for (const entry of this.session.search(project)) {
      if (entry.project === project) {
        results.push(entry);
      }
    }

    // Add episodic memories for this project
    results.push(...getMemoriesByProject(project, 50));

    return results;
  }

  /** Clear session memories (called at session end) */
  sessionEnd(): void {
    // Auto-promote before clearing
    this.session.autoPromote();
    this.session.clear();
  }

  /** Generate a unique ID for tiered entries */
  private generateId(): string {
    return `tiered_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  /** Get statistics across all tiers */
  getStats(): { session: number; episodic: number; longTermAvailable: boolean } {
    return {
      session: this.session.size(),
      episodic: getRecentMemories(1000).length, // estimate
      longTermAvailable: this.graphiti.isAvailable(),
    };
  }
}

// ─── Exports ────────────────────────────────────────────────────────────────

export { DEFAULT_RULES };

// Create a singleton manager for easy use
export const tieredMemory = new TieredMemoryManager();
