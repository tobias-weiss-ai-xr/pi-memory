/// <reference types="bun-types" />
/**
 * sessions.ts FTS5 index tests — Bun native runner.
 *
 * Isolation model (mirrors store.test.ts / hardening.test.ts): PI_SESSIONS_DIR
 * is pinned to a throwaway temp dir BEFORE the dynamic import of ./sessions.js,
 * then fixtures are built under it. Tests must stay < 10s (tiny fixtures).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";

const TEST_DIR = path.join(os.tmpdir(), `pi-memory-sessions-test-${process.pid}-${Date.now()}`);
process.env.PI_SESSIONS_DIR = TEST_DIR; // must be set BEFORE the import below

const mod = await import("./sessions.js");
const { indexSessions, searchSessions, readSession, listSessions, sessionsDirDefault } = mod;

const DIR_A = "--home-user-proj-a--";
const DIR_B = "--home-user-proj-b--";
let FILE_A = "";
let FILE_B = "";
let FILE_C = "";

function L(obj: unknown): string { return JSON.stringify(obj) + "\n"; }

function buildFixtures(): void {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  const a = path.join(TEST_DIR, DIR_A);
  const b = path.join(TEST_DIR, DIR_B);
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });

  // ── file A: session header + exactly 20 message lines (indices 1..20) ──
  const lines: string[] = [];
  lines.push(L({ type: "session", id: "sess-a1", cwd: "/home/user/proj-a", timestamp: 1000 }));
  // idx 1 — distinctive word, string content
  lines.push(L({ type: "message", message: { role: "user", content: "zebraphrase please explain the parser", timestamp: 1001 } }));
  // idx 2 — assistant text block
  lines.push(L({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Sure, the parser splits tokens." }], timestamp: 1002 } }));
  // idx 3..4 plain assistant text
  lines.push(L({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Step three of the walkthrough." }], timestamp: 1003 } }));
  lines.push(L({ type: "message", message: { role: "user", content: "continue please", timestamp: 1004 } }));
  // idx 5 — assistant with text + a toolCall whose ARGS carry a secret word
  //         that must NOT be indexed (tool blocks are excluded from FTS text).
  lines.push(L({ type: "message", message: { role: "assistant", content: [
    { type: "text", text: "running grep now" },
    { type: "toolCall", name: "grep", args: { pattern: "toolsecret" } },
  ], timestamp: 1005 } }));
  // idx 6 — interspersed non-message line (model_change)
  lines.push(L({ type: "model_change", model: "gpt-x", timestamp: 1006 }));
  // idx 7 — PURE toolCall message (no text) -> excluded from the index
  lines.push(L({ type: "message", message: { role: "assistant", content: [
    { type: "toolCall", name: "edit", args: { path: "src/x.ts" } },
  ], timestamp: 1007 } }));
  // idx 8..20 filler messages with text
  for (let i = 8; i <= 20; i++) {
    lines.push(L({ type: "message", message: { role: i % 2 ? "user" : "assistant", content: `filler message number ${i}`, timestamp: 1000 + i } }));
  }
  // idx 21 — final message (the 20th message line)
  lines.push(L({ type: "message", message: { role: "assistant", content: "final zebraphrase summary", timestamp: 1021 } }));

  FILE_A = path.join(a, "sessionA.jsonl");
  fs.writeFileSync(FILE_A, lines.join(""));

  // ── file B: interspersed model_change/custom/context_edit + 2 text msgs ──
  const blines: string[] = [];
  blines.push(L({ type: "session", id: "sess-b2", cwd: "/home/user/proj-b", timestamp: 500 }));
  blines.push(L({ type: "message", message: { role: "user", content: "octopusmodel architecture notes", timestamp: 510 } }));
  blines.push(L({ type: "custom", note: "noise", timestamp: 520 }));
  blines.push(L({ type: "model_change", model: "claude-y", timestamp: 530 }));
  blines.push(L({ type: "context_edit", diff: "x", timestamp: 540 }));
  blines.push(L({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "octopusmodel reviewed" }], timestamp: 600 } }));
  FILE_B = path.join(b, "sessionB.jsonl");
  fs.writeFileSync(FILE_B, blines.join(""));

  // ── file C: tiny, newest timestamp (drives listSessions ordering) ──
  const clines: string[] = [];
  clines.push(L({ type: "session", id: "sess-c3", cwd: "/home/user/proj-b", timestamp: 9000 }));
  clines.push(L({ type: "message", message: { role: "user", content: "tiny hello note", timestamp: 99999 } }));
  FILE_C = path.join(b, "sessionC.jsonl");
  fs.writeFileSync(FILE_C, clines.join(""));
}

beforeAll(() => { buildFixtures(); });
afterAll(() => { fs.rmSync(TEST_DIR, { recursive: true, force: true }); });

describe("sessionsDirDefault", () => {
  it("honors PI_SESSIONS_DIR", () => {
    expect(sessionsDirDefault()).toBe(TEST_DIR);
  });
});

describe("indexSessions", () => {
  beforeEach(() => { buildFixtures(); });

  it("indexes conversation messages (count > 0)", async () => {
    const n = await indexSessions();
    expect(n).toBeGreaterThan(0);
    // file A: 20 message lines but idx7 is a pure toolCall (empty text) -> 19 indexed
    // file B: 2; file C: 1
    expect(n).toBe(19 + 2 + 1);
  });

  it("is idempotent across calls when mtimes are unchanged", async () => {
    const n1 = await indexSessions();
    const n2 = await indexSessions();
    expect(n2).toBe(n1);
  });
});

describe("searchSessions", () => {
  beforeEach(async () => { await buildFixtures(); await indexSessions(); });

  it("highlights the matched word and reports the right file", async () => {
    const hits = await searchSessions("zebraphrase");
    expect(hits.length).toBeGreaterThan(0);
    const h = hits.find((x) => x.snippet.includes(">>zebraphrase<<"));
    expect(h).toBeDefined();
    expect(h!.session_file).toBe(FILE_A);
  });

  it("excludes words that exist only inside a toolCall block", async () => {
    const hits = await searchSessions("toolsecret");
    expect(hits.length).toBe(0);
  });

  it("excludes pure-toolCall messages from the index", async () => {
    const hits = await searchSessions("octopusmodel");
    expect(hits.length).toBe(2); // both from file B
    expect(hits.every((h) => h.session_file === FILE_B)).toBe(true);
  });

  it("respects dirFilter fragments", async () => {
    const hits = await searchSessions("hello", { dirFilter: "proj-b" });
    expect(hits.length).toBe(1);
    expect(hits[0].session_file).toBe(FILE_C);
    expect(hits[0].dir).toBe(DIR_B);
  });
});

describe("readSession", () => {
  beforeEach(async () => { await buildFixtures(); await indexSessions(); });

  it("returns a verbatim window and renders tool blocks as [tool: name]", async () => {
    const win = await readSession(FILE_A, 5, 5);
    expect(win).toContain("5  assistant:");
    expect(win).toContain("running grep now");
    expect(win).toContain("[tool: grep]");
    expect(win).not.toContain("toolsecret"); // tool results/args not dumped

    // A window spanning the non-message model_change line skips it cleanly.
    const win2 = await readSession(FILE_A, 1, 3);
    expect(win2).toContain("1  user: zebraphrase please explain the parser");
    expect(win2).toContain("3  assistant: Step three of the walkthrough.");
  });
});

describe("listSessions", () => {
  beforeEach(() => { buildFixtures(); });

  it("sorts by ts desc with correct message counts", async () => {
    const list = await listSessions();
    expect(list.length).toBe(3);
    // newest first: file C (99999), file A (1020), file B (600)
    expect(list[0].file.endsWith("sessionC.jsonl")).toBe(true);
    expect(list[1].file.endsWith("sessionA.jsonl")).toBe(true);
    expect(list[2].file.endsWith("sessionB.jsonl")).toBe(true);

    const byName = Object.fromEntries(list.map((s) => [path.basename(s.file), s]));
    expect(byName["sessionA.jsonl"].messages).toBe(20);
    expect(byName["sessionA.jsonl"].session_id).toBe("sess-a1");
    expect(byName["sessionB.jsonl"].messages).toBe(2);
    expect(byName["sessionC.jsonl"].messages).toBe(1);
    expect(byName["sessionC.jsonl"].ts).toBe(99999);
    expect(byName["sessionA.jsonl"].bytes).toBeGreaterThan(0);
    expect(byName["sessionC.jsonl"].dir).toBe(DIR_B);
  });
});

describe("missing/empty dir", () => {
  it("indexSessions on a non-existent path returns 0 and never throws", async () => {
    const n = await indexSessions(path.join(TEST_DIR, "does-not-exist-xyz"));
    expect(n).toBe(0);
    const list = await listSessions(path.join(TEST_DIR, "does-not-exist-xyz"));
    expect(list).toEqual([]);
  });
});
