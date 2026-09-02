/**
 * pi-memory: Rate-Distortion optimized forgetting/compaction
 *
 * Research foundation: FadeMem (2026), SCM (2025) rate-distortion,
 * NeuroCache (2026) kv-cache eviction
 *
 * Principle: minimize reconstruction loss subject to a storage budget.
 *   minimize  D(S')  s.t.  |S'| <= B
 * where S' is the compacted memory set, D is distortion (sum of
 * unrecalled-importance), and B is the byte budget.
 */

import { MemoryEntry, MemoryCategory } from "./store";

// ─── Types ─────────────────────────────────────────────────────────────────

export interface ForgetterConfig {
  /** Storage budget in bytes (default 10 MB) */
  budgetBytes: number;
  /** Access half-life in days (how quickly memories fade without access) */
  accessHalfLifeDays: number;
  /** Importance weight in distortion (higher = more important to keep) */
  importanceWeight: number;
  /** Minimum compression ratio (0 = delete, 1 = keep verbatim). Never below this. */
  minCompressionRatio: number;
  /** Whether to summarize content instead of deleting */
  summarizeOnForget: boolean;
  /** Max content length after summarization (chars) */
  summarizeMaxChars: number;
}

const DEFAULT_CONFIG: ForgetterConfig = {
  budgetBytes: 10 * 1024 * 1024, // 10 MB
  accessHalfLifeDays: 30,
  importanceWeight: 0.7,
  minCompressionRatio: 0.15,
  summarizeOnForget: true,
  summarizeMaxChars: 500,
};

// ─── Access tracking ───────────────────────────────────────────────────────

export interface AccessTracker {
  getCount(id: string): number;
  recordAccess(id: string): void;
  getLastAccessed(id: string): string | null;
}

/** Simple in-memory access tracker */
export class MemoryAccessTracker implements AccessTracker {
  private counts: Map<string, number> = new Map();
  private lastAccessed: Map<string, string> = new Map();

  constructor(private persistenceFile?: string) {
    // Load from file if provided
    if (persistenceFile) {
      try {
        const raw = require("node:fs").readFileSync(persistenceFile, "utf-8");
        const data = JSON.parse(raw);
        this.counts = new Map(Object.entries(data.counts || {}));
        this.lastAccessed = new Map(Object.entries(data.lastAccessed || {}));
      } catch {
        // Start fresh
      }
    }
  }

  getCount(id: string): number {
    return this.counts.get(id) || 0;
  }

  recordAccess(id: string): void {
    this.counts.set(id, (this.counts.get(id) || 0) + 1);
    this.lastAccessed.set(id, new Date().toISOString());
    this.save();
  }

  getLastAccessed(id: string): string | null {
    return this.lastAccessed.get(id) || null;
  }

  private save(): void {
    if (!this.persistenceFile) return;
    try {
      const fs = require("node:fs");
      fs.writeFileSync(this.persistenceFile, JSON.stringify({
        counts: Object.fromEntries(this.counts),
        lastAccessed: Object.fromEntries(this.lastAccessed),
      }));
    } catch { /* best-effort */ }
  }
}

// ─── Rate-Distortion Forgetter ─────────────────────────────────────────────

export class RateDistortionForgetter {
  private config: ForgetterConfig;
  private tracker: AccessTracker;

  constructor(config: Partial<ForgetterConfig> = {}, tracker?: AccessTracker) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.tracker = tracker || new MemoryAccessTracker();
  }

  /**
   * Compute the "value" of a memory entry for retention.
   * Formula (rate-distortion inspired):
   *   value = importance_factor * access_factor * recency_factor
   */
  value(entry: MemoryEntry): number {
    const importance = entry.importance || 3;
    const accessCount = this.tracker.getCount(entry.id);

    // Importance factor (normalized 0-1)
    const importanceFactor = importance / 5;

    // Access factor: memories accessed recently get boosted
    const lastAccessed = this.tracker.getLastAccessed(entry.id);
    let accessFactor = 1.0;
    if (lastAccessed) {
      const daysSince = (Date.now() - new Date(lastAccessed).getTime()) / (1000 * 60 * 60 * 24);
      const halfLife = this.config.accessHalfLifeDays;
      accessFactor = Math.exp(-daysSince / halfLife);
    }

    // Recency factor: newer memories slightly favored
    const ageDays = (Date.now() - new Date(entry.timestamp).getTime()) / (1000 * 60 * 60 * 24);
    const recencyFactor = Math.exp(-ageDays / (this.config.accessHalfLifeDays * 3));

    // Access count bonus (diminishing returns)
    const accessBonus = Math.min(1.5, 1 + Math.log10(accessCount + 1) * 0.2);

    return importanceFactor * accessFactor * recencyFactor * accessBonus;
  }

  /**
   * Determine whether to forget a memory and how.
   * Returns: "keep" | "summarize" | "delete"
   */
  decide(entry: MemoryEntry): "keep" | "summarize" | "delete" {
    const v = this.value(entry);
    const size = Buffer.byteLength(entry.content, "utf-8");

    // Very important and recent → always keep
    if (entry.importance >= 5 && v >= 0.3) return "keep";

    // Low value → delete
    if (v < 0.1) return "delete";

    // Medium value with summarize option → summarize
    if (v < 0.3 && this.config.summarizeOnForget) return "summarize";

    // Otherwise keep
    return "keep";
  }

  /**
   * Compress a memory's content (naive extractive summarization:
   * keep first sentence + key terms). In production, this would call
   * an LLM. Here it's a deterministic proxy.
   */
  summarize(entry: MemoryEntry): MemoryEntry {
    const content = entry.content;
    if (content.length <= this.config.summarizeMaxChars) return entry;

    // Split into sentences
    const sentences = content.split(/(?<=[.!?])\s+/);

    // Keep first sentence (usually the most informative) + last sentence (conclusion)
    const first = sentences[0] || "";
    const last = sentences.length > 1 ? sentences[sentences.length - 1] : "";

    // Extract key terms from tags
    const tagTerms = entry.tags.filter(t => t.length > 3).join(", ");

    let summary = first;
    if (last !== first) summary += " " + last;
    if (tagTerms) summary += ` [Key: ${tagTerms}]`;

    // Truncate to budget
    summary = summary.slice(0, this.config.summarizeMaxChars);
    if (summary.length < content.length) summary += " […]";

    return { ...entry, content: summary };
  }

  /**
   * Compress a set of memories to fit within the budget.
   * Greedy: compute value/size ratio, keep highest-value first,
   * delete/summarize the rest.
   */
  compact(entries: MemoryEntry[]): { kept: MemoryEntry[]; deleted: MemoryEntry[]; summarized: MemoryEntry[] } {
    // Sort by value/size ratio (highest first)
    const scored = entries.map(entry => ({
      entry,
      value: this.value(entry),
      size: Buffer.byteLength(entry.content, "utf-8"),
    }));
    scored.sort((a, b) => (b.value / Math.max(b.size, 1)) - (a.value / Math.max(a.size, 1)));

    const kept: MemoryEntry[] = [];
    const deleted: MemoryEntry[] = [];
    const summarized: MemoryEntry[] = [];
    let totalBytes = 0;

    for (const { entry, value, size } of scored) {
      const decision = this.decide(entry);

      if (decision === "delete") {
        deleted.push(entry);
        continue;
      }

      if (decision === "summarize") {
        const summarizedEntry = this.summarize(entry);
        const newSize = Buffer.byteLength(summarizedEntry.content, "utf-8");
        
        if (totalBytes + newSize <= this.config.budgetBytes) {
          totalBytes += newSize;
          summarized.push(summarizedEntry);
          kept.push(summarizedEntry);
        } else {
          deleted.push(entry);
        }
        continue;
      }

      // Keep
      if (totalBytes + size <= this.config.budgetBytes) {
        totalBytes += size;
        kept.push(entry);
      } else {
        // Try to summarize if it still doesn't fit
        if (this.config.summarizeOnForget) {
          const summarizedEntry = this.summarize(entry);
          const newSize = Buffer.byteLength(summarizedEntry.content, "utf-8");
          if (totalBytes + newSize <= this.config.budgetBytes) {
            totalBytes += newSize;
            summarized.push(summarizedEntry);
            kept.push(summarizedEntry);
            continue;
          }
        }
        deleted.push(entry);
      }
    }

    return { kept, deleted, summarized };
  }

  /**
   * Estimate how much memory can be saved by running compaction.
   */
  estimateSavings(entries: MemoryEntry[]): { currentBytes: number; targetBytes: number; savingsPercent: number } {
    const currentBytes = entries.reduce((sum, e) => sum + Buffer.byteLength(e.content, "utf-8"), 0);
    const result = this.compact(entries);
    const targetBytes = result.kept.reduce((sum, e) => sum + Buffer.byteLength(e.content, "utf-8"), 0);

    return {
      currentBytes,
      targetBytes,
      savingsPercent: currentBytes > 0 ? Math.round((1 - targetBytes / currentBytes) * 100) : 0,
    };
  }
}

// ─── KV Cache Management (NeuroCache-inspired) ─────────────────────────────

/**
 * Manage the KV cache (conversation context) size with eviction.
 * Implements sliding-window + importance-based eviction from NeuroCache (2026).
 */
export interface KVCacheEntry {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp: string;
  importance: number;   // 1-5
  tokens: number;        // approx token count (chars/4)
}

export class KVCacheManager {
  private cache: KVCacheEntry[] = [];
  private maxTokens: number;
  private maxEntries: number;

  constructor(maxTokens: number = 200_000, maxEntries: number = 500) {
    this.maxTokens = maxTokens;
    this.maxEntries = maxEntries;
  }

  push(entry: KVCacheEntry): void {
    this.cache.push(entry);
    this.evict();
  }

  getEntries(): KVCacheEntry[] {
    return this.cache;
  }

  /**
   * Evict entries when exceeding limits.
   * Strategy: keep recent system messages + most important context.
   * Uses importance-based selective eviction (NeuroCache 2026).
   */
  private evict(): void {
    // First: check token limit
    let totalTokens = this.cache.reduce((sum, e) => sum + e.tokens, 0);

    if (totalTokens > this.maxTokens) {
      // Keep system messages always
      const systemMsgs = this.cache.filter(e => e.role === "system");
      const nonSystem = this.cache
        .filter(e => e.role !== "system")
        .sort((a, b) => {
          // Sort by importance (desc), then recency (desc)
          const impCompare = b.importance - a.importance;
          if (impCompare !== 0) return impCompare;
          return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
        });

      // Rebuild cache: system + highest importance until budget
      const rebuilt: KVCacheEntry[] = [...systemMsgs];
      let budget = this.maxTokens - systemMsgs.reduce((sum, e) => sum + e.tokens, 0);
      for (const entry of nonSystem) {
        if (budget <= 0) break;
        if (entry.tokens <= budget) {
          rebuilt.push(entry);
          budget -= entry.tokens;
        }
      }
      this.cache = rebuilt;
      totalTokens = this.cache.reduce((sum, e) => sum + e.tokens, 0);
    }

    // Second: check entry count limit
    if (this.cache.length > this.maxEntries) {
      // Remove oldest low-importance entries
      this.cache.sort((a, b) => {
        const impCompare = b.importance - a.importance;
        if (impCompare !== 0) return impCompare;
        return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
      });
      this.cache = this.cache.slice(0, this.maxEntries);
    }
  }

  getTokenUsage(): number {
    return this.cache.reduce((sum, e) => sum + e.tokens, 0);
  }

  getEntryCount(): number {
    return this.cache.length;
  }
}

// ─── Convenience API ───────────────────────────────────────────────────────

/**
 * Compact a list of memories in-place and return stats.
 * One-call convenience covering the main use case.
 */
export function compactMemories(entries: MemoryEntry[], config?: Partial<ForgetterConfig>): {
  compacted: MemoryEntry[];
  pruned: number;
  summarized: number;
  savingsPercent: number;
} {
  const forgetter = new RateDistortionForgetter(config || {});
  const { kept, deleted, summarized } = forgetter.compact(entries);

  return {
    compacted: kept,
    pruned: deleted.length,
    summarized: summarized.length,
    savingsPercent: forgetter.estimateSavings(entries).savingsPercent,
  };
}
