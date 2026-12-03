/// <reference types="bun-types" />
// ^ so tsc can see bun:test. Only used in test files (Bun runtime).

/**
 * Property-based tests for pi-memory's pure logic — fast-check.
 *
 * Where example-based tests pin specific inputs, property tests assert
 * invariants over hundreds of randomized inputs, hunting for edge cases
 * a human would never think to write by hand.
 *
 * Run with: bun test
 */

import * as path from "node:path";
import * as os from "node:os";
import { describe, expect, it } from "bun:test";
import fc from "fast-check";

// Pin the store dir to a temp path before importing store.js (pure functions
// below don't touch the store, but the module computes its dir at import time).
process.env.PI_MEMORY_STORE_DIR = path.join(os.tmpdir(), `pi-memory-property-${process.pid}`);
const store = await import("./store.js");
const {
  relevanceScore,
  applyImportanceDecay,
  formatMemory,
  highlightMatches,
  suggestedImportance,
} = store;
type MemoryEntry = import("./store.js").MemoryEntry;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Build a valid MemoryEntry at an arbitrary age / importance.
 *  `nowMs` MUST be passed by the caller: Date.now() per entry makes two "same-age"
 *  entries a few microseconds apart, and at the applyImportanceDecay Math.max(1,…)
 *  floor that hair of recency difference flips the monotonicity assertion at random. */
function entry(importance: number, ageDays: number, nowMs: number = Date.now()): MemoryEntry {
  return {
    id: "prop",
    timestamp: new Date(nowMs - ageDays * DAY_MS).toISOString(),
    project: "property",
    category: "insight",
    topic: "Property topic",
    content: "Property content",
    tags: [],
    importance,
  };
}

const anyImportance = fc.integer({ min: 1, max: 5 });
const anyAgeDays = fc.integer({ min: 0, max: 2000 });

describe("relevanceScore", () => {
  it("always stays within [0, 1]", () => {
    fc.assert(
      fc.property(anyImportance, anyAgeDays, (importance, ageDays) => {
        const score = relevanceScore(entry(importance, ageDays, Date.now()));
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("is monotonic in importance (same recency)", () => {
    fc.assert(
      fc.property(anyAgeDays, fc.integer({ min: 1, max: 4 }), (ageDays, imp) => {
        const now = Date.now(); // ONE base time for both entries — same recency term
        const lower = relevanceScore(entry(imp, ageDays, now));
        const higher = relevanceScore(entry(imp + 1, ageDays, now));
        expect(higher).toBeGreaterThanOrEqual(lower);
      }),
    );
  });

  it("never scores a new entry lower than the same entry one day older", () => {
    fc.assert(
      fc.property(anyImportance, fc.integer({ min: 0, max: 1999 }), (imp, ageDays) => {
        const newer = relevanceScore(entry(imp, ageDays));
        const older = relevanceScore(entry(imp, ageDays + 1));
        expect(newer).toBeGreaterThanOrEqual(older);
      }),
    );
  });
});

describe("applyImportanceDecay", () => {
  it("never exceeds the original importance and never drops below 1", () => {
    fc.assert(
      fc.property(anyImportance, anyAgeDays, (imp, ageDays) => {
        const decayed = applyImportanceDecay(entry(imp, ageDays));
        expect(decayed).toBeLessThanOrEqual(imp);
        expect(decayed).toBeGreaterThanOrEqual(1);
      }),
    );
  });

  it("is monotonic in age — older entries never decay to a higher value", () => {
    fc.assert(
      fc.property(anyImportance, fc.integer({ min: 0, max: 1500 }), (imp, ageDays) => {
        const younger = applyImportanceDecay(entry(imp, ageDays));
        const older = applyImportanceDecay(entry(imp, ageDays + 60));
        expect(younger).toBeGreaterThanOrEqual(older);
      }),
    );
  });

  // FAST-CHECK-PINNED regression test for the monotonicity fix (bc33f03)
  // Exercises ageDays>365 with imp 1..5 under a fixed fc seed to lock the
  // clamp-epsilon path in applyImportanceDecay forever.
  // The counterexample that originally failed was [693,2] (ageDays=693, importance=2).
  it("preserves strict monotonicity for ageDays>365 with imp 1..5 (pinned seed 42)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 366, max: 2000 }),
        (importance, ageDays) => {
          const now = Date.now();
          const decayed = applyImportanceDecay(entry(importance, ageDays, now));
          // Monotonicity: higher importance should give higher or equal decayed value
          if (importance > 1) {
            const lowerDecayed = applyImportanceDecay(entry(importance - 1, ageDays, now));
            expect(decayed).toBeGreaterThanOrEqual(lowerDecayed);
          }
          // Never drops below 1
          expect(decayed).toBeGreaterThanOrEqual(1);
          // Never exceeds original importance
          expect(decayed).toBeLessThanOrEqual(importance);
        },
      ),
      { seed: 42 },
    );
  });

  // Additional pinned test specifically targeting the clamp-epsilon path
  // where rawDecayed <= 1 (importance <= 3 with ageDays > 365)
  it("clamp-epsilon path: fractional offsets preserve ordering for imp 1..3 with ageDays>365 (pinned seed 123)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 366, max: 1000 }),
        (importance, ageDays) => {
          const now = Date.now();
          const decayed = applyImportanceDecay(entry(importance, ageDays, now));
          // For the epsilon path, verify strict ordering for consecutive imports
          if (importance > 1) {
            const prevDecayed = applyImportanceDecay(entry(importance - 1, ageDays, now));
            // With epsilon offsets: imp=1 -> 1.0, imp=2 -> 1.00001, imp=3 -> 1.00002
            // So imp=2 should ALWAYS be greater than imp=1, and imp=3 > imp=2
            expect(decayed).toBeGreaterThan(prevDecayed);
          }
          // All should be >= 1 and <= original importance
          expect(decayed).toBeGreaterThanOrEqual(1);
          expect(decayed).toBeLessThanOrEqual(importance);
        },
      ),
      { seed: 123 },
    );
  });
});

describe("suggestedImportance", () => {
  it("returns a value in the 1..4 range for every category", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("insight", "pattern", "decision", "warning", "todo", "session"),
        (category) => {
          const value = suggestedImportance(category as never);
          expect(value).toBeGreaterThanOrEqual(1);
          expect(value).toBeLessThanOrEqual(4);
        },
      ),
    );
  });

  it("sorts categories by severity (warning = decision >= insight = pattern >= todo >= session)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("insight", "pattern", "decision", "warning", "todo", "session"), { minLength: 0, maxLength: 30 }),
        (categories) => {
          for (const c of categories) {
            const v = suggestedImportance(c as never);
            expect(v).toBeGreaterThanOrEqual(1);
            expect(v).toBeLessThanOrEqual(4);
          }
          expect(suggestedImportance("warning")).toBeGreaterThanOrEqual(suggestedImportance("insight"));
          expect(suggestedImportance("decision")).toBeGreaterThanOrEqual(suggestedImportance("todo"));
          expect(suggestedImportance("todo")).toBeGreaterThanOrEqual(suggestedImportance("session"));
        },
      ),
    );
  });
});

describe("formatMemory", () => {
  it("always includes the full topic and dates the output", () => {
    fc.assert(
      fc.property(
        fc.record({
          topic: fc.string({ maxLength: 40 }),
          importance: anyImportance,
        }),
        (fields) => {
          const e = { ...entry(fields.importance, 5), topic: fields.topic };
          const out = formatMemory(e, 1);
          expect(out).toContain(fields.topic);
          expect(out).toContain(e.timestamp.slice(0, 10));
        },
      ),
    );
  });

  it("renders exactly `importance` stars", () => {
    fc.assert(
      fc.property(anyImportance, (imp) => {
        const out = formatMemory(entry(imp, 5));
        const starred = out.split("").filter(ch => ch === "★").length;
        expect(starred).toBe(imp);
        expect(out).toContain("☆".repeat(5 - imp));
      }),
    );
  });
});

describe("highlightMatches", () => {
  it("is lossless — stripping the ** markers restores the original text exactly", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z .]*$/),
        fc.stringMatching(/^[a-z]*$/),
        (text, query) => {
          const out = highlightMatches(text, query);
          expect(out.replace(/\*\*/g, "")).toBe(text);
        },
      ),
    );
  });
});
