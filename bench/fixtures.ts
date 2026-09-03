/**
 * Graded retrieval benchmark fixtures for pi-memory.
 *
 * Grounded in the evaluation cluster of ~/git/agent-memory-research
 * (LoCoMo / LongMemEval / PATH-Bench lineage, "Total Recall at What Cost?"):
 * a fixed synthetic corpus + queries with human-judged relevance, scored by
 * MRR and recall@k. Runs fully offline and deterministically in CI.
 *
 * Tiers:
 *  - exact      — distinctive terms appear verbatim in the target
 *  - partial    — target reachable via prefix match ("provision" → "provisioning")
 *  - multiterm  — target matches 2 terms at equal importance; distractors match 1
 *                 (measures IDF / term-count discrimination specifically)
 *  - validity   — the target REPLACED a stale entry (superseded); the stale entry
 *                 must not surface at all (measures temporal-validity filtering)
 *  - paraphrase — semantically obvious but lexically disjoint; EXPECTED misses
 *                 for pure keyword retrieval. Excluded from gates; reported
 *                 separately as the embedding ceiling.
 */

export interface BenchEntry {
  project: string;
  category: "warning" | "decision" | "insight" | "pattern" | "todo";
  topic: string;
  content: string;
  tags?: string[];
  importance: number;
}

export interface BenchQuery {
  id: string;
  tier: "exact" | "partial" | "multiterm" | "validity" | "paraphrase";
  query: string;
  /** Relevant entry topics, primary first, alternates after. */
  relevant: string[];
}

export const BENCH_ENTRIES: BenchEntry[] = [
  // ── taskfleet ────────────────────────────────────────────────────────────
  { project: "taskfleet", category: "warning", topic: "jq NDJSON locale pitfall", content: "jq -nc collapses NDJSON receipt records; LC_ALL=C printf is required for floats because the glibc locale rewrites the decimal separator", tags: ["bash", "jq"], importance: 4 },
  { project: "taskfleet", category: "insight", topic: "pi headless E2E pattern", content: "spawn pi --no-extensions -e extension --no-session -p prompt for a single-turn headless roundtrip; timeout 240", importance: 3 },
  { project: "taskfleet", category: "pattern", topic: "scenario sandbox isolation", content: "each scenario gets its own PI_MEMORY_STORE_DIR inside a mktemp sandbox; isolation between scenarios must survive session reuse", importance: 3 },
  { project: "taskfleet", category: "decision", topic: "gate verdicts start with FAIL:", content: "acceptance gate verdicts must start with the literal FAIL: prefix so downstream parsers can detect rejections", importance: 4 },
  { project: "taskfleet", category: "todo", topic: "run suites in parallel", content: "run the whole suite set in parallel once flaky gates are fixed", importance: 2 },
  { project: "taskfleet", category: "insight", topic: "receipt ledger rotation", content: "rotate receipt ledgers weekly under flock to avoid concurrent-write corruption", importance: 2 },
  { project: "taskfleet", category: "warning", topic: "flock stale lockfile recovery", content: "a killed runner leaves a stale lockfile behind; the recovery path must auto-reset infra-failed tasks", importance: 4 },
  { project: "taskfleet", category: "pattern", topic: "retry with full jitter", content: "retries use exponential backoff with full jitter, three attempts maximum", importance: 3 },
  { project: "taskfleet", category: "pattern", topic: "git worktree for parallel agents", content: "give each concurrent agent its own git worktree to avoid index lock contention", importance: 3 },

  // ── scs ──────────────────────────────────────────────────────────────────
  { project: "scs", category: "warning", topic: "SOGo calendar timezone drift", content: "events shift by two hours when the server zone differs from /etc/localtime; re-run sogo-ealarms-notify after any zone change", importance: 4 },
  { project: "scs", category: "insight", topic: "dovecot LMTP sieve ordering", content: "sieve scripts run before LMTP delivery finalizes; quota checks must come first or bounces loop", importance: 3 },
  { project: "scs", category: "pattern", topic: "nginx websocket headers", content: "proxy_set_header Upgrade and Connection are required or SOGo groupware websockets break", importance: 3 },
  { project: "scs", category: "decision", topic: "postgresql 16 for SOGo 6", content: "SOGo 6 rollout standardized on postgresql 16; do not provision 15 anymore", importance: 4 },
  { project: "scs", category: "todo", topic: "migrate sogo6 backups to restic", content: "move nightly dumps to restic with pruning", importance: 2 },
  { project: "scs", category: "warning", topic: "sieve quota bypass", content: "scripts uploaded before the quota plugin loaded skip enforcement; reload in the right order", importance: 3 },
  { project: "scs", category: "warning", topic: "certbot renewal hooks missing", content: "renewal without deploy hooks leaves nginx serving the stale certificate", importance: 3 },

  // ── pi-memory ────────────────────────────────────────────────────────────
  { project: "pi-memory", category: "insight", topic: "store debounce write pattern", content: "writes debounce at 100ms; call flush() before reading the JSON file from outside the module", importance: 3 },
  { project: "pi-memory", category: "decision", topic: "flat JSON over sqlite", content: "the store stays a single flat JSON file; sqlite only if real write contention appears", importance: 4 },
  { project: "pi-memory", category: "warning", topic: "invalidateCache dirty state", content: "PLACEHOLDER-TO-BE-SUPERSEDED", importance: 4 },
  { project: "pi-memory", category: "pattern", topic: "env-before-import isolation", content: "set PI_MEMORY_STORE_DIR before dynamic import so the module captures the test sandbox path", importance: 3 },
  { project: "pi-memory", category: "insight", topic: "IDF partial match ranking", content: "rare terms outweigh ubiquitous terms in multi-word queries since IDF weighting landed", importance: 2 },
  { project: "pi-memory", category: "todo", topic: "vector cache for embeddings", content: "cache embedding vectors keyed by content hash when hybrid retrieval lands", importance: 2 },

  // ── infra ────────────────────────────────────────────────────────────────
  { project: "infra", category: "warning", topic: "ufw blocks nothing for docker", content: "ufw rules do not apply to docker forwarded traffic; published ports are reachable regardless of the firewall", importance: 4 },
  { project: "infra", category: "insight", topic: "wireguard keepalive nat", content: "PersistentKeepalive 25 keeps the homelab tunnel alive behind NAT gateways", importance: 2 },
  { project: "infra", category: "pattern", topic: "dns64 nat64 prefix", content: "ipv6-only segments reach v4 hosts via the well-known dns64 prefix", importance: 2 },
  { project: "infra", category: "insight", topic: "grafana provisioning reload", content: "dashboards provision from files; restart grafana-server to pick up changes", importance: 2 },
  { project: "infra", category: "warning", topic: "prometheus scrape gap", content: "self-monitoring target missing after relabel change; alerts on dead man switch fired", importance: 3 },
  { project: "infra", category: "decision", topic: "single ansible control node", content: "all playbooks run from one control node; a second controller needs a shared vault decision first", importance: 3 },
  { project: "infra", category: "insight", topic: "bun single-file executables", content: "bun build --compile produces static binaries that skip runtime installs on target hosts", importance: 2 },
  { project: "infra", category: "insight", topic: "docker compose healthcheck intervals", content: "interval 30s with start_period 60s prevents restart loops during cold image starts", importance: 2 },
  { project: "infra", category: "warning", topic: "docker volume uid mismatch", content: "bind mounts hit permission errors when the container user differs from the host user", importance: 3 },
  { project: "infra", category: "pattern", topic: "postgres backup verify restore", content: "a backup without a restore drill is not a backup; pg_restore into scratch weekly", importance: 3 },
  { project: "infra", category: "insight", topic: "pgbouncer transaction pooling", content: "transaction pooling breaks postgres prepared statements; use session pooling for psql scripts", importance: 3 },
  { project: "infra", category: "decision", topic: "k8s namespace per environment", content: "one namespace per environment; cross-namespace access goes through explicit network policies", importance: 3 },
  { project: "infra", category: "warning", topic: "kubectl context collisions in CI", content: "CI jobs must pin the kubeconfig context explicitly or deploys hit the wrong cluster", importance: 4 },
  { project: "infra", category: "insight", topic: "helm values layering order", content: "later value files override earlier ones; defaults first, environment last", importance: 2 },
  { project: "infra", category: "pattern", topic: "argocd app-of-apps", content: "the app-of-apps pattern keeps cluster addons declarative via argocd", importance: 3 },
  { project: "infra", category: "insight", topic: "redis maxmemory policy", content: "allkeys-lru evicts sessions under pressure; volatile-ttl keeps the session store predictable", importance: 2 },
  { project: "infra", category: "pattern", topic: "logrotate state after restore", content: "after restoring logs, rotate the logrotate state or files re-compress immediately", importance: 2 },
  { project: "infra", category: "insight", topic: "ssh controlmaster latency", content: "ControlMaster auto with ControlPersist 10m cuts handshake latency in batch jobs", importance: 2 },
  { project: "infra", category: "pattern", topic: "ansible vault secrets", content: "encrypt secrets with ansible-vault; never commit plaintext inventory values", importance: 2 },
  { project: "infra", category: "decision", topic: "hashicorp vault cluster", content: "vault cluster runs single-node with raft storage; revisit HA after the audit", importance: 5 },
];

/**
 * Deterministic filler corpus: raises the noise floor so gates measure
 * ranking quality AT SCALE, not on a 40-entry toy store. 500 entries built
 * from word-pair combinations — unique, boring, never relevant to queries.
 */
const FILLER_A = ["journal", "note", "report", "memo", "digest", "summary", "logbook", "minutes", "briefing", "minutes-of-meeting"];
const FILLER_B = ["cycling", "gardening", "pottery", "chess", "choir", "beekeeping", "origami", "aquarium", "archery", "calligraphy"];

export function benchFillers(count = 500): BenchEntry[] {
  const out: BenchEntry[] = [];
  for (let i = 0; i < count; i++) {
    const a = FILLER_A[i % FILLER_A.length];
    const b = FILLER_B[(i * 7 + 3) % FILLER_B.length];
    out.push({
      project: `filler-${i % 5}`,
      category: i % 2 === 0 ? "insight" : "pattern",
      topic: `${a} ${b} ${i}`,
      content: `routine ${a} about ${b}; entry number ${i} of the deterministic filler block`,
      importance: (i % 3) + 1,
    });
  }
  return out;
}

/**
 * Supersede instruction applied during seeding: the entry with topic
 * `supersedeStale.topic` gets replaced by `supersedeStale.replacement`.
 */
export const BENCH_SUPERSEDE = {
  staleTopic: "invalidateCache dirty state",
  replacement: {
    content: "invalidateCache now flushes pending writes before dropping the cache; losing just-written entries is impossible by construction",
    importance: 4,
  },
};

export const BENCH_QUERIES: BenchQuery[] = [
  // exact — distinctive verbatim terms
  { id: "E1", tier: "exact", query: "jq NDJSON receipts", relevant: ["jq NDJSON locale pitfall"] },
  { id: "E2", tier: "exact", query: "calendar timezone drift", relevant: ["SOGo calendar timezone drift"] },
  { id: "E3", tier: "exact", query: "kubeconfig context pinning", relevant: ["kubectl context collisions in CI"] },
  { id: "E4", tier: "exact", query: "certbot deploy hooks", relevant: ["certbot renewal hooks missing"] },

  // partial — prefix / subset matching
  { id: "P1", tier: "partial", query: "docker published firewall", relevant: ["ufw blocks nothing for docker"] },
  { id: "P2", tier: "partial", query: "cert renewal", relevant: ["certbot renewal hooks missing"] },
  { id: "P3", tier: "partial", query: "provision dashboards", relevant: ["grafana provisioning reload"] },
  { id: "P4", tier: "partial", query: "ephemeral parallel agents", relevant: ["git worktree for parallel agents"] },

  // multiterm — target matches 2 terms, distractors exactly 1 (same importance)
  { id: "M1", tier: "multiterm", query: "postgres pooling", relevant: ["pgbouncer transaction pooling"] },           // distractors: postgresql 16, postgres backup (1 term each)
  { id: "M2", tier: "multiterm", query: "worktree parallel", relevant: ["git worktree for parallel agents"] },      // distractor: run suites in parallel
  { id: "M3", tier: "multiterm", query: "session isolation", relevant: ["scenario sandbox isolation"] },            // distractor: env-before-import isolation
  { id: "M4", tier: "multiterm", query: "backup restore", relevant: ["postgres backup verify restore"] },           // distractor: migrate sogo6 backups to restic
  { id: "M5", tier: "multiterm", query: "vault secrets", relevant: ["ansible vault secrets"] },                      // 2★ target must outrank a 5★ single-term distractor

  // validity — stale entry superseded; replacement must surface, stale must not
  { id: "V1", tier: "validity", query: "invalidateCache dirty state", relevant: ["invalidateCache dirty state"] },  // relevance topic shared; runBench maps to the ACTIVE id

  // paraphrase — lexically disjoint, semantically obvious (expected misses)
  { id: "T1", tier: "paraphrase", query: "work that vanished after a crash should reappear unattended", relevant: ["flock stale lockfile recovery"] },
  { id: "T2", tier: "paraphrase", query: "expenses of remembering everything forever", relevant: ["flat JSON over sqlite"] },
];

export const GATED_TIERS: BenchQuery["tier"][] = ["exact", "partial", "multiterm", "validity"];
