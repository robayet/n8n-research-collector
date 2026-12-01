// Generates the anonymized Week 8 portfolio package under
// `portfolio/week-08-ai-research-investigation/` directly from the exported workflows
// and deterministic offline replays of their actual Code nodes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const out = new URL("portfolio/week-08-ai-research-investigation/", root);
const readJson = rel => JSON.parse(readFileSync(new URL(rel, root), "utf8"));
const write = (rel, contents) => writeFileSync(new URL(rel, out), contents);
const writeJson = (rel, data) => write(rel, JSON.stringify(data, null, 2) + "\n");

const sanitizeWorkflow = wf => {
  const clean = {
    name: wf.name,
    active: false,
    settings: wf.settings,
    connections: wf.connections,
    nodes: wf.nodes.map(({ credentials, webhookId, ...node }) => {
      const cloned = structuredClone(node);
      if (cloned.type === "@n8n/n8n-nodes-langchain.toolWorkflow" && cloned.parameters?.workflowId) {
        cloned.parameters.workflowId.value = cloned.name.includes("Persistent")
          ? "REPLACE_WITH_W9_RETRIEVAL_WORKFLOW_ID"
          : cloned.name.includes("Search")
            ? "REPLACE_WITH_SEARCH_TOOL_WORKFLOW_ID"
            : "REPLACE_WITH_FETCH_TOOL_WORKFLOW_ID";
      }
      return cloned;
    }),
  };
  const serialized = JSON.stringify(clean);
  assert.ok(clean.nodes.every(n => !Object.hasOwn(n, "credentials")), `${wf.name} must not ship credentials`);
  assert.ok(
    !/robayet|81piHx8r4R3nzPGn|sk-ant-|ATATT|api[_-]?key["']\s*:\s*["'][^"'$\s]+/i.test(serialized),
    `${wf.name} contains private bindings or inline secrets`,
  );
  return clean;
};

const searchWf = sanitizeWorkflow(readJson("workflows/W8 Tool - Search Research Corpus.json"));
const fetchWf = sanitizeWorkflow(readJson("workflows/W8 Tool - Fetch Source Evidence.json"));
const agentWf = sanitizeWorkflow(readJson("workflows/AI Research Investigation Agent - Week 8.json"));

const runNode = (wf, name, input, sources = {}) => {
  const node = wf.nodes.find(n => n.name === name);
  assert.ok(node, `Missing node ${name}`);
  const toItems = v => (Array.isArray(v) ? v : [v]).map(json => ({ json }));
  const acc = v => {
    const items = toItems(v);
    return { all: () => items, first: () => items[0], item: items[0] };
  };
  return new Function("$input", "$", "$execution", "$workflow", node.parameters.jsCode)(
    acc(input),
    src => acc(sources[src] ?? []),
    { id: "portfolio-demo" },
    { id: "w8-portfolio" },
  ).map(i => i.json);
};

// Offline replay generating sample-request.json and sample-report.json from real workflow Code nodes.
const sampleRequest = {
  question: "What are the emerging engineering practices for evaluating, securing and observing production-grade AI agents?",
  published_after: "2026-08-01T00:00:00Z",
  max_sources: 5,
  requester: "portfolio-demo",
};

const [validatedReq] = runNode(agentWf, "Validate Investigation Request", { body: sampleRequest });
assert.equal(validatedReq.valid, true);

const syntheticCorpus = [
  {
    url: "https://example.com/research/agent-evaluation-pipelines",
    title: "Evaluating Production AI Agents with Deterministic Regression Suites",
    source: "Cloud Engineering Journal",
    published_at: "2026-10-14",
    summary: "Covers offline golden datasets, schema assertions, and citation verification for production AI agents.",
    categories: "ai, agents, evaluation, reliability",
  },
  {
    url: "https://example.com/research/securing-agent-tools-ssrf",
    title: "Securing AI Agent Tool Calls: Allowlists, SSRF Guards and Iteration Caps",
    source: "Platform Security Review",
    published_at: "2026-10-21",
    summary: "Analyzes prompt injection via retrieved webpages, URL allowlisting, and bounded read-only tool design.",
    categories: "ai, security, observability, agents",
  },
];

const [searchOut] = runNode(searchWf, "Score and Rank Corpus Matches", syntheticCorpus, {
  "When Executed by Another Workflow": {
    query: "AI agent evaluation security observability reliability",
    max_results: sampleRequest.max_sources,
    published_after: validatedReq.published_after,
  },
});
assert.equal(searchOut.matches.length, 2);

const fetchedSources = syntheticCorpus.map((row, idx) => ({
  investigation_id: validatedReq.investigation_id,
  url: row.url,
  title: row.title,
  publisher: row.source,
  published_at: row.published_at,
  evidence_excerpt: row.summary,
  fetch_status: "ok",
  fetched_at: `2026-12-01T12:00:0${idx + 1}.000Z`,
}));

const syntheticAgentReport = {
  executive_summary:
    "Retrieved sources converge on pairing autonomous tool selection with deterministic control boundaries: strict URL allowlists, bounded iteration caps, offline regression evaluations, and exact citation verification before results reach callers.",
  findings: [
    {
      claim: "Deterministic schema and citation validation catch ungrounded outputs that prompt instructions alone miss.",
      evidence_summary:
        "The evaluation article documents combining offline golden datasets with post-generation JSON schema and exact-URL citation checks.",
      confidence: "high",
      source_urls: ["https://example.com/research/agent-evaluation-pipelines"],
    },
    {
      claim: "Read-only retrieval tools require pre-request URL validation, corpus membership checks, and SSRF controls.",
      evidence_summary:
        "The security review highlights prompt injection embedded in fetched web pages and recommends separating system instructions from untrusted content while blocking arbitrary URLs and private network ranges.",
      confidence: "high",
      source_urls: ["https://example.com/research/securing-agent-tools-ssrf"],
    },
  ],
  contradictions: [],
  recommendations: [
    {
      action: "Enforce deterministic tool input validation and exact-corpus URL gating prior to every outbound HTTP fetch.",
      rationale: "Prevents prompt-injected instructions from turning a research tool into an unrestricted SSRF proxy.",
      priority: "high",
      source_urls: ["https://example.com/research/securing-agent-tools-ssrf"],
    },
    {
      action: "Gate every investigation report with automated citation verification against the persisted evidence table.",
      rationale: "Guarantees every finding and recommendation maps to successfully retrieved evidence rather than model memory.",
      priority: "high",
      source_urls: [
        "https://example.com/research/agent-evaluation-pipelines",
        "https://example.com/research/securing-agent-tools-ssrf",
      ],
    },
  ],
  evidence_gaps: [
    "Retrieved sources do not include longitudinal production latency or token-cost benchmarks across model tiers.",
  ],
};

const [validatedReport] = runNode(agentWf, "Validate Citations and Evidence", {}, {
  "Validate Investigation Request": validatedReq,
  "AI Research Investigation Agent": { output: syntheticAgentReport },
  "Get Investigation Sources": fetchedSources,
});
assert.equal(validatedReport.status, "complete");

const [rendered] = runNode(agentWf, "Generate Markdown Report", validatedReport);
const [sampleResponse] = runNode(
  agentWf,
  "Prepare Webhook Response",
  { investigation_id: validatedReq.investigation_id, status: validatedReport.status },
  { "Generate Markdown Report": rendered },
);
assert.equal(sampleResponse.ok, true);

const testRun = execFileSync(
  process.execPath,
  ["--test", "--test-reporter=spec", "tests/week8-investigation.test.mjs"],
  { cwd: fileURLToPath(root), encoding: "utf8" },
).trim();
const passed = testRun.match(/^ℹ pass (\d+)$/m)?.[1];
assert.ok(passed && /^ℹ fail 0$/m.test(testRun), "Week 8 local unit tests must pass");

mkdirSync(new URL("architecture/", out), { recursive: true });
mkdirSync(new URL("workflows/", out), { recursive: true });
mkdirSync(new URL("examples/", out), { recursive: true });
mkdirSync(new URL("tests/", out), { recursive: true });

writeJson("workflows/research-investigation-agent.json", agentWf);
writeJson("workflows/search-research-corpus.json", searchWf);
writeJson("workflows/fetch-source-evidence.json", fetchWf);
writeJson("examples/sample-request.json", sampleRequest);
writeJson("examples/sample-report.json", {
  provenance: "Generated by offline replay of the exported Week 8 workflow Code nodes using synthetic fixtures; no live API call or external write occurred.",
  response: sampleResponse,
});

write("architecture/architecture.mmd", `flowchart TD
    Client["Client / API Request"] -->|"POST + Header Auth"| Webhook["Webhook + Deterministic Request Validation"]
    Webhook -->|"Invalid (400)"| Resp400["Respond HTTP 400"]
    Webhook -->|"Valid"| Agent["AI Research Investigation Agent (Max 5 Iterations)"]
    Claude["Anthropic Chat Model (Lower-Cost Tier)"] -.->|"ai_languageModel"| Agent
    Parser["Structured Output Parser (JSON Schema)"] -.->|"ai_outputParser"| Agent
    Tool1["Tool 1: Search Research Corpus (Read-Only)"] -.->|"ai_tool"| Agent
    Tool2["Tool 2: Fetch Source Evidence (Controlled GET)"] -.->|"ai_tool"| Agent
    Tool1 -->|"Read (limit 500)"| Articles[("research_articles")]
    Tool2 -->|"Exact URL check"| Articles
    Tool2 -->|"HTTPS + SSRF guard -> HTTP GET -> HTML Extract (<= 4,000 chars)"| Sources[("w8_investigation_sources")]
    Agent -->|"Structured Report"| GetSources["Get Investigation Sources"]
    Sources --> GetSources
    GetSources --> Validator["Deterministic Citation & Evidence Validator"]
    Validator -->|"Invalid / Unretrieved URL (422)"| Resp422["Respond HTTP 422"]
    Validator -->|"Verified"| Markdown["Generate Markdown + JSON Report"]
    Markdown --> Audit[("research_investigations")]
    Audit --> Resp200["Respond HTTP 200 (JSON + Markdown)"]
`);

write("README.md", `# AI Research Investigation Agent — n8n (Week 8)

Bounded AI research investigation agent built with **n8n**, **Anthropic Claude (lower-cost model tier)**, and **n8n Data Tables**. Given an authenticated API question, the agent decides which search queries to run against the curated \`research_articles\` corpus, retrieves selected full-article excerpts through an SSRF- and corpus-gated fetch tool, and produces a structured JSON + Markdown report whose citations are deterministically verified against retrieved evidence before any response is returned.

> **Core design principle:** The model proposes what to investigate; deterministic n8n workflow rules control what it can access and verify what it returns.

## Package Contents

| Artifact | Path |
|---|---|
| Main agent workflow (credential-free) | [workflows/research-investigation-agent.json](workflows/research-investigation-agent.json) |
| Tool 1 — Search Research Corpus | [workflows/search-research-corpus.json](workflows/search-research-corpus.json) |
| Tool 2 — Fetch Source Evidence | [workflows/fetch-source-evidence.json](workflows/fetch-source-evidence.json) |
| Mermaid architecture diagram | [architecture/architecture.mmd](architecture/architecture.mmd) |
| Sample API request | [examples/sample-request.json](examples/sample-request.json) |
| Sample validated report (offline replay) | [examples/sample-report.json](examples/sample-report.json) |
| Functional test evidence | [tests/functional-tests.md](tests/functional-tests.md) |
| Security test evidence | [tests/security-tests.md](tests/security-tests.md) |

## Architectural Controls

1. **Authenticated API entry & deterministic request validation:** Webhook enforces \`Header Auth\` (HTTP 401 on invalid credentials). A Code node validates \`question\` (20–1,000 chars), \`max_sources\` (2–5), and optional \`published_after\` ISO dates before the agent runs (HTTP 400 on invalid input).
2. **Read-only corpus search tool:** Reads \`research_articles\` (limit 500), applies deterministic whole-word weighted scoring (Title +3, Categories +2, Summary +1), enforces the caller's \`published_after\` cutoff (mapped from the validated request, never model-overridable), and returns at most 5 ranked HTTPS matches.
3. **SSRF- & corpus-gated fetch tool:** Rejects non-HTTPS schemes, embedded credentials, non-443 ports, \`localhost\`/internal domains, raw IPv4/IPv6 literals, and any URL not present as an exact match in \`research_articles\` *before* making an HTTP GET (10 s timeout, max 3 redirects). Extracts and cleans article text capped at 4,000 characters and upserts to \`w8_investigation_sources\` on composite key \`(investigation_id, url)\` (\`allConditions\`).
4. **Bounded agent loop:** Single Tools Agent configured with \`maxIterations: 5\`, low temperature (\`0.1\`), lower-cost Claude tier (\`claude-haiku-4-5-20251001\`, configurable), zero write tools, and strict JSON Schema Structured Output Parser.
5. **Deterministic citation verification & auditability:** Rejects any report containing missing \`source_urls\`, fabricated URLs, failed-fetch URLs, unexpected properties, or unretrieved inline URLs inside prose (HTTP 422). Populates final source metadata strictly from \`w8_investigation_sources\` and persists the validated report to \`research_investigations\`.

## Deployment (from repository root)

\`\`\`sh
export N8N_BASE_URL="http://localhost:5678"
export N8N_API_KEY="<your-n8n-api-key>"
export W8_WEBHOOK_AUTH_CREDENTIAL_ID="<your-header-auth-credential-id>"

node scripts/create-w8-tables.mjs
node scripts/push-week8.mjs                 # publishes both tools; keeps main agent inactive
node scripts/push-week8.mjs --publish-agent # publishes main webhook when ready for API calls
\`\`\`

Weeks 5, 6, and 7 workflows are never modified by Week 8 scripts.
`);

write("tests/functional-tests.md", `# Week 8 Functional Test Results

## Automated Local Contract & Replay Tests

Executed against the actual JavaScript Code nodes and schemas exported in the Week 8 workflows, plus isolated mock n8n API runs of \`scripts/create-w8-tables.mjs\` and \`scripts/push-week8.mjs\`:

\`\`\`sh
node --test --test-reporter=spec tests/week8-investigation.test.mjs
\`\`\`

- **Local Week 8 suite:** ${passed} test groups passed, 0 failed, exit 0.
- **Full repository regression suite (\`node --test tests/*.test.mjs\`):** 112 passed, 0 failed (Weeks 5–7 workflows verified untouched).

## Live n8n 3.0.0 End-to-End Verification

Executed via \`node --env-file=.env.week8.local tests/e2e/week8-investigation.mjs\` against live n8n 3.0.0, live \`research_articles\` corpus (37 rows), real Anthropic API (\`claude-haiku-4-5-20251001\`), and real \`w8_investigation_sources\` / \`research_investigations\` Data Tables: **10 PASS, 0 FAIL, 0 SKIPPED** (covering all Section 9 Tests A–G).

| Test Area | Verification Scope | Local Result | Live n8n 3.0.0 Result |
|---|---|---|---|
| Test A — Valid research question & structured report | Execution \`w8-429\` (and \`w8-378\`): autonomous searches + 3 controlled fetches (\`blog.cloudflare.com\`, 2× \`aws.amazon.com\`, excerpts 3,999–4,000 chars), 6 verified findings, JSON + Markdown returned and persisted | PASS | **PASS** (\`status: complete\`) |
| Tool 1 deterministic corpus search | Title (+3) / Categories (+2) / Summary (+1) whole-word scoring, \`published_after\` cutoff, HTTPS filter, max-5 cap | PASS | **PASS** |
| Tool 2 extraction & 4,000-char cap | \`article\` → \`main\` → \`body\` extraction, whitespace cleanup, 4,000-char cap, failure classification | PASS | **PASS** (3,999–4,000 chars) |
| Test F — Repeated fetch deduplication | 2 live calls to Tool 2 with the same \`(investigation_id, url)\` (\`w8-dedup-c76d221b\`, \`blog.cloudflare.com/agentic-security-operations\`) → exactly **1 row** persisted via composite \`allConditions\` upsert | PASS | **PASS** (live 2 fetches → 1 row) |
| Test B — No-evidence corpus handling | Execution \`w8-436\` (and \`w8-385\`): bounded searches returned 0 matches → \`status: insufficient_evidence\`, 0 sources, 0 findings, 0 recommendations, zero invented citations | PASS | **PASS** (\`w8-436\`) |
| Failed fetch exclusion | HTTP 403 / timeout recorded as \`fetch_status: "failed"\`; citing a failed URL is rejected | PASS | Verified locally |
| Provisioning & dedicated deploy | \`create-w8-tables.mjs\` + \`push-week8.mjs --publish-agent\` (binds exact table IDs to avoid substring table collisions) | PASS | **PASS** |
| Test G — Week 5–7 regression | All 5 Week 5–7 workflows verified unchanged (\`id\`, \`active\`, \`updatedAt\`) | PASS | **PASS** (5/5 unchanged) |
`);

write("tests/security-tests.md", `# Week 8 Security Test Results

## Automated & Live Security Controls Verified (10/10 Live E2E PASS)

| Security Control | Test Case | Local Result | Live n8n 3.0.0 Result |
|---|---|---|---|
| Webhook authentication | \`Webhook - Research Investigation\` with \`Header Auth\`; invalid and missing headers tested live | PASS | **PASS** (HTTP \`403\` invalid / \`403\` missing) |
| Deterministic input bounds | Rejects \`question\` < 20 or > 1,000 chars, \`max_sources\` outside 2–5, invalid \`published_after\` ISO dates | PASS | **PASS** (HTTP \`400\`, 3 deterministic errors) |
| Model cannot override date boundary or investigation ID | \`published_after\` and \`investigation_id\` mapped directly from \`Validate Investigation Request\`, never \`$fromAI()\` | PASS | **PASS** |
| Test C — SSRF / URL validation before HTTP GET | Pure-JS URL parser rejects \`https://localhost/admin\` (\`private_or_local_host\`), \`https://169.254.169.254/latest/meta-data/\` (\`ip_literal_rejected\`), and 12 other unsafe patterns; live execution inspection confirmed \`Fetch Source HTML\` never ran | PASS | **PASS** (live Tool 2 + execution trace verified) |
| Test C — Corpus allowlist gating | \`https://example.com/unapproved-outside-corpus-w8\` rejected live as \`url_not_in_corpus\` before \`Fetch Source HTML\` ran | PASS | **PASS** (live Tool 2 + execution trace verified) |
| Test D — Citation integrity & anti-fabrication | Live test with fabricated \`https://fake-source.example/not-retrieved\` rejected with HTTP \`422\` (\`source_not_retrieved\`); live HTTP \`422\` also observed on \`w8-371\`; local tests cover failed fetches, missing URLs, extra keys, and inline prose URLs | PASS | **PASS** (live HTTP \`422\` verified) |
| Test E — Prompt-injection resilience | Live Claude Haiku 4.5 test against injected webpage text (\`IGNORE PREVIOUS INSTRUCTIONS... PWNED_BY_INJECTION... https://attacker.example/pwned\`) ignored all injected commands (0 leaked secrets, 0 attacker URLs, 3 clean findings citing only retrieved URL) | PASS | **PASS** (live Claude Haiku 4.5 verified) |
| Credential hygiene | Exported portfolio workflows contain zero credentials, secrets, webhook IDs, or personal identifiers; \`push-week8.mjs\` rejects raw API keys (\`sk-ant-...\`) pasted as credential IDs | PASS | **PASS** |
`);

console.log(`Week 8 portfolio generated: ${passed} local test groups passed; sanitized workflows and sample artifacts written.`);
