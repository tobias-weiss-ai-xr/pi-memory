import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

/**
 * Session-end LLM distillation (LangMem-style agentive memory): the ended
 * session's transcript is distilled by a cheap LLM (via LiteLLM/OpenAI-
 * compatible chat completions) into a terse memory entry, so sessions that
 * end without an explicit memory_store still leave a durable trace.
 *
 * Configuration (either source; env wins per-field):
 *   - ~/.pi/agent/memory/distill.json  { "url", "apiKey", "model" }
 *   - PI_MEMORY_LITELLM_URL / _KEY / _MODEL env vars
 * Disable entirely with PI_MEMORY_DISTILL=0. Missing config = disabled.
 */

export interface DistillConfig {
    url: string;
    apiKey: string;
    model: string;
}

export function loadDistillConfigFrom(configPath: string): DistillConfig | null {
    if (process.env.PI_MEMORY_DISTILL === "0") return null;
    let base: Partial<DistillConfig> = {};
    try {
        if (fs.existsSync(configPath)) {
            base = JSON.parse(fs.readFileSync(configPath, "utf8"));
        }
    } catch {
        // Unreadable/invalid config means "disabled", not "crash".
    }
    const cfg: DistillConfig = {
        url: process.env.PI_MEMORY_LITELLM_URL ?? base.url ?? "",
        apiKey: process.env.PI_MEMORY_LITELLM_KEY ?? base.apiKey ?? "",
        model: process.env.PI_MEMORY_LITELLM_MODEL ?? base.model ?? "",
    };
    if (!cfg.url || !cfg.apiKey || !cfg.model) return null;
    return cfg;
}

export function loadDistillConfig(): DistillConfig | null {
    return loadDistillConfigFrom(path.join(os.homedir(), ".pi", "agent", "memory", "distill.json"));
}

export interface MinimalMessage {
    role: string;
    content: unknown;
}

/**
 * Extract the user/assistant conversation text from session entries, in
 * order. Skips tool results, custom entries, and non-text blocks — the
 * distillation model wants the narrative, not tool noise.
 */
export function extractTranscript(entries: { type: string; message?: MinimalMessage }[]): string {
    const out: string[] = [];
    for (const e of entries) {
        if (e.type !== "message" || !e.message) continue;
        const m = e.message;
        if (m.role !== "user" && m.role !== "assistant") continue;
        const text = typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
                ? (m.content as { type?: string; text?: string }[])
                    .filter(b => b?.type === "text")
                    .map(b => b.text ?? "")
                    .join(" ")
                : "";
        const t = (text || "").trim();
        if (t) out.push(`${m.role === "user" ? "User" : "Assistant"}: ${t}`);
    }
    return out.join("\n\n");
}

export function buildDistillPrompt(transcript: string, project: string): string {
    return `Distill this coding session (project: ${project}) into a memory entry.
Return ONLY plain text, max 120 words, no markdown headers:
1) What was done (tasks, files, commands)
2) Key decisions and their reasons
3) Gotchas/warnings worth remembering

Transcript:
${transcript}`;
}

const MAX_TRANSCRIPT_CHARS = 24000;
const MIN_TRANSCRIPT_CHARS = 200;

/**
 * Distill outputs that are instructions or meta-text rather than facts —
 * observed 2026-12-04: thin agentflow worktree transcripts produced
 * "Session completed in p1 on …, branch=tf/P1 Key activities, decisions,
 * and outcomes should be stored as separate entries using memory_store.",
 * which then poisoned the store. Rejected (treated as no-distill)
 * rather than stored.
 */
// Each pattern is a known meta-text/instruction shape; ANY match rejects.
// Kept narrow on purpose: "Session completed: fixed the flake" is real content
// and must pass — the poison is the *instruction* tail, not the words alone.
const NON_INFORMATION_DISTILL = [
    /should be stored as separate entries/i,
    /key activities, decisions, and outcomes/i,
    /no notable (activities|decisions|outcomes)/i,
    /nothing (was )?(done|notable)/i,
];

export function isInformativeDistill(text: string): boolean {
    return !NON_INFORMATION_DISTILL.some((re) => re.test(text));
}

/**
 * Distill a transcript via an OpenAI-compatible chat completions endpoint.
 * Returns the distilled text, or null when the transcript is too thin, the
 * call fails, times out (20s), or the response looks empty. Never throws —
 * distillation is best-effort background hygiene.
 */
export async function distillSession(
    transcript: string,
    project: string,
    cfg: DistillConfig,
    fetchFn: typeof fetch = fetch,
): Promise<string | null> {
    if (transcript.trim().length < MIN_TRANSCRIPT_CHARS) return null;
    const clipped = transcript.slice(-MAX_TRANSCRIPT_CHARS);
    const ctrl = new AbortController();
    // ponytail: 20s cap keeps session_shutdown snappy; offload to a detached
    // background write if quit ever feels slow.
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
        const res = await fetchFn(`${cfg.url.replace(/\/+$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${cfg.apiKey}`,
            },
            body: JSON.stringify({
                model: cfg.model,
                max_tokens: 300,
                temperature: 0.2,
                messages: [
                    { role: "system", content: "You distill coding session transcripts into terse memory entries. Plain text only." },
                    { role: "user", content: buildDistillPrompt(clipped, project) },
                ],
            }),
            signal: ctrl.signal,
        });
        if (!res.ok) return null;
        const data = await res.json() as { choices?: { message?: { content?: unknown } }[] };
        const text = data?.choices?.[0]?.message?.content;
        if (typeof text !== "string" || text.trim().length < 20) return null;
        if (!isInformativeDistill(text)) return null; // meta-text, not facts
        return text.trim();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}
