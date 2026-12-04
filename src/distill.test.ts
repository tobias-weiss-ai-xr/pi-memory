import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    loadDistillConfigFrom,
    extractTranscript,
    buildDistillPrompt,
    distillSession,
    isInformativeDistill,
} from "./distill.js";

describe("loadDistillConfigFrom", () => {
    const envKeys = ["PI_MEMORY_DISTILL", "PI_MEMORY_LITELLM_URL", "PI_MEMORY_LITELLM_KEY", "PI_MEMORY_LITELLM_MODEL"];
    beforeEach(() => { for (const k of envKeys) delete process.env[k]; });
    afterEach(() => { for (const k of envKeys) delete process.env[k]; });

    it("returns null when nothing is configured", () => {
        expect(loadDistillConfigFrom("/nonexistent/distill.json")).toBeNull();
    });

    it("PI_MEMORY_DISTILL=0 disables even with full config", () => {
        process.env.PI_MEMORY_DISTILL = "0";
        process.env.PI_MEMORY_LITELLM_URL = "http://x/v1";
        process.env.PI_MEMORY_LITELLM_KEY = "k";
        process.env.PI_MEMORY_LITELLM_MODEL = "m";
        expect(loadDistillConfigFrom("/nonexistent/distill.json")).toBeNull();
    });

    it("loads from a config file", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-"));
        const f = path.join(dir, "distill.json");
        fs.writeFileSync(f, JSON.stringify({ url: "http://llm:4000/v1", apiKey: "sk-x", model: "flash" }));
        const cfg = loadDistillConfigFrom(f);
        expect(cfg).toEqual({ url: "http://llm:4000/v1", apiKey: "sk-x", model: "flash" });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("env vars override file fields per-field", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-"));
        const f = path.join(dir, "distill.json");
        fs.writeFileSync(f, JSON.stringify({ url: "http://file:4000/v1", apiKey: "file-key", model: "file-model" }));
        process.env.PI_MEMORY_LITELLM_MODEL = "env-model";
        const cfg = loadDistillConfigFrom(f);
        expect(cfg).toEqual({ url: "http://file:4000/v1", apiKey: "file-key", model: "env-model" });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("invalid JSON means disabled, not crash", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-"));
        const f = path.join(dir, "distill.json");
        fs.writeFileSync(f, "{broken");
        expect(loadDistillConfigFrom(f)).toBeNull();
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("extractTranscript", () => {
    it("keeps user/assistant text in order, skips tool results and custom entries", () => {
        const entries: { type: string; message?: any }[] = [
            { type: "session" },
            { type: "message", message: { role: "user", content: "fix the flaky test" } },
            { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "noise" }] } },
            { type: "custom" },
            { type: "message", message: { role: "assistant", content: [{ type: "text", text: "made the runner retry" }, { type: "image", data: "x" }] } },
            { type: "message", message: { role: "user", content: "   " } },
        ];
        const t = extractTranscript(entries);
        expect(t).toBe("User: fix the flaky test\n\nAssistant: made the runner retry");
    });

    it("returns empty string for sessions without conversation", () => {
        expect(extractTranscript([{ type: "model_change" }])).toBe("");
    });
});

describe("buildDistillPrompt", () => {
    it("includes project and transcript", () => {
        const p = buildDistillPrompt("did things", "pi-memory");
        expect(p).toContain("pi-memory");
        expect(p).toContain("did things");
    });
});

describe("distillSession", () => {
    const cfg = { url: "http://llm:4000/v1/", apiKey: "sk-x", model: "flash" };
    const longTranscript = "x".repeat(300);

    it("returns null for thin transcripts without calling the API", async () => {
        let called = false;
        const fetchFn = (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch;
        expect(await distillSession("too thin", "p", cfg, fetchFn)).toBeNull();
        expect(called).toBe(false);
    });

    it("returns the distilled text on success", async () => {
        const fetchFn = (async () => new Response(JSON.stringify({
            choices: [{ message: { content: "Fixed retry loop; added tests." } }],
        }), { status: 200 })) as unknown as typeof fetch;
        expect(await distillSession(longTranscript, "p", cfg, fetchFn)).toBe("Fixed retry loop; added tests.");
    });

    it("returns null on non-OK responses, fetch errors, and empty content", async () => {
        const bad = (async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
        expect(await distillSession(longTranscript, "p", cfg, bad)).toBeNull();
        const throwing = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
        expect(await distillSession(longTranscript, "p", cfg, throwing)).toBeNull();
        const empty = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "  " } }] }), { status: 200 })) as unknown as typeof fetch;
        expect(await distillSession(longTranscript, "p", cfg, empty)).toBeNull();
    });

    it("rejects meta-text distills (instructions, not facts)", async () => {
        // exact shape observed 2026-12-04 from thin agentflow worktree sessions
        const meta = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "Session completed in p1 on 2026-12-04., branch=tf/P1 Key activities, decisions, and outcomes should be stored as separate entries using memory_store." } }] }), { status: 200 })) as unknown as typeof fetch;
        expect(await distillSession(longTranscript, "p1", cfg, meta)).toBeNull();
        expect(isInformativeDistill("Fixed the CI flake: race in test setup, added explicit barrier.")).toBe(true);
        expect(isInformativeDistill("No notable activities, decisions or outcomes. Should be stored as separate entries.")).toBe(false);
    });
});
