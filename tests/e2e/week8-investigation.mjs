// Live end-to-end functional, security, and regression checks for Week 8:
// AI Research Investigation Agent.
//
// Prerequisites:
//   - Running n8n instance with Week 8 tables provisioned (`node scripts/create-w8-tables.mjs`)
//   - Week 8 workflows deployed and main agent published (`node scripts/push-week8.mjs --publish-agent`)
//   - Environment variables:
//       N8N_BASE_URL
//       N8N_API_KEY
//       W8_WEBHOOK_AUTH_HEADER_NAME   (default: X-Research-Api-Key)
//       W8_WEBHOOK_AUTH_HEADER_VALUE  (the secret configured in your n8n Header Auth credential)
//
// Usage:
//   node --env-file=.env.week8.local tests/e2e/week8-investigation.mjs
//   Optional: W8_SKIP_LIVE_LLM=1 to run auth/validation/regression checks without spending Anthropic tokens.
import assert from "node:assert/strict";

const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const apiKey = process.env.N8N_API_KEY;
const authHeaderName = process.env.W8_WEBHOOK_AUTH_HEADER_NAME ?? "X-Research-Api-Key";
const authHeaderValue = process.env.W8_WEBHOOK_AUTH_HEADER_VALUE;
const skipLiveLlm = process.env.W8_SKIP_LIVE_LLM === "1";

assert.ok(base && apiKey, "Export N8N_BASE_URL and N8N_API_KEY first");
assert.ok(authHeaderValue, "Export W8_WEBHOOK_AUTH_HEADER_VALUE matching your n8n Header Auth credential");

const webhookUrl = `${base}/webhook/research-investigation`;

async function n8nApi(path) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { "X-N8N-API-KEY": apiKey, Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  assert.ok(res.ok, `GET ${path} -> HTTP ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function postWebhook(body, headers = {}) {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, text, json };
}

const results = [];
const record = (name, status, detail) => {
  results.push({ name, status, detail });
  console.log(`[${status}] ${name}: ${detail}`);
};

// 1. Snapshot Week 5-7 workflows before testing (regression baseline)
const workflowsBefore = (await n8nApi("/workflows?limit=100")).data;
const protectedNames = [
  "Research Article Enrichment - Lab",
  "Research Scoring Engine",
  "Research Enrichment - Manual Retry",
  "Weekly Research Intelligence Briefing",
  "Research-to-Action Automation",
];
const baseline = new Map(
  workflowsBefore
    .filter(w => protectedNames.includes(w.name))
    .map(w => [w.name, { id: w.id, active: w.active, updatedAt: w.updatedAt }]),
);

const tables = (await n8nApi("/data-tables?limit=100")).data;
const sourcesTable = tables.find(t => t.name === "w8_investigation_sources");
const investigationsTable = tables.find(t => t.name === "research_investigations");
assert.ok(sourcesTable && investigationsTable, "Run node scripts/create-w8-tables.mjs first");
record("Tables present", "PASS", `w8_investigation_sources=${sourcesTable.id}, research_investigations=${investigationsTable.id}`);

// 2. Security: invalid / missing webhook credentials -> HTTP 401 or 403 (n8n 3.0 Header Auth returns 403)
const unauth = await postWebhook(
  { question: "What are the emerging engineering practices for reliable AI agents?" },
  { [authHeaderName]: "invalid-secret-value" },
);
assert.ok(
  unauth.status === 401 || unauth.status === 403,
  `Expected 401 or 403 for bad header auth, got ${unauth.status}`,
);
const missingAuth = await postWebhook({
  question: "What are the emerging engineering practices for reliable AI agents?",
});
assert.ok(
  missingAuth.status === 401 || missingAuth.status === 403,
  `Expected 401 or 403 for missing header auth, got ${missingAuth.status}`,
);
record("Invalid/missing webhook credentials", "PASS", `Rejected with HTTP ${unauth.status} (invalid) / ${missingAuth.status} (missing)`);

// 3. Validation: invalid research question -> HTTP 400
const invalidReq = await postWebhook(
  { question: "Too short", max_sources: 99, published_after: "not-a-date" },
  { [authHeaderName]: authHeaderValue },
);
assert.equal(invalidReq.status, 400, `Expected 400 for invalid payload, got ${invalidReq.status} ${invalidReq.text.slice(0, 200)}`);
assert.equal(invalidReq.json?.ok, false);
assert.equal(invalidReq.json?.error, "invalid_request");
assert.ok(Array.isArray(invalidReq.json?.details) && invalidReq.json.details.length >= 2);
record("Invalid research question", "PASS", `HTTP 400 with ${invalidReq.json.details.length} deterministic errors`);

if (!skipLiveLlm) {
  // 4. Happy path investigation
  const happy = await postWebhook(
    {
      question: "What are the emerging engineering practices for evaluating, securing and observing production-grade AI agents?",
      max_sources: 5,
      requester: "week8-e2e",
    },
    { [authHeaderName]: authHeaderValue },
  );
  assert.equal(happy.status, 200, `Happy path expected HTTP 200, got ${happy.status}: ${happy.text.slice(0, 400)}`);
  assert.equal(happy.json?.ok, true);
  assert.ok(["complete", "limited", "insufficient_evidence"].includes(happy.json.status));
  assert.ok(typeof happy.json.markdown === "string" && happy.json.markdown.includes("# AI Research Investigation Report"));
  assert.ok(happy.json.investigation_id);

  // Verify persisted audit and sources in real Data Tables
  const savedSources = (await n8nApi(`/data-tables/${sourcesTable.id}/rows?limit=250`)).data
    .filter(r => r.investigation_id === happy.json.investigation_id);
  const okUrls = new Set(savedSources.filter(r => r.fetch_status === "ok").map(r => r.url));
  for (const group of [happy.json.report.findings, happy.json.report.contradictions, happy.json.report.recommendations]) {
    for (const item of group) {
      assert.ok(item.source_urls.length > 0, "Every claim/recommendation must cite at least one source");
      for (const u of item.source_urls) {
        assert.ok(okUrls.has(u), `Cited URL not found as ok in w8_investigation_sources: ${u}`);
      }
    }
  }
  const savedInvestigations = (await n8nApi(`/data-tables/${investigationsTable.id}/rows?limit=250`)).data
    .filter(r => r.investigation_id === happy.json.investigation_id);
  assert.equal(savedInvestigations.length, 1, "Investigation audit row must be persisted once");
  assert.equal(savedInvestigations[0].status, happy.json.status);
  record(
    "Happy path investigation",
    "PASS",
    `id=${happy.json.investigation_id}, status=${happy.json.status}, sources=${happy.json.source_count}, findings=${happy.json.finding_count}`,
  );

  // 5. No-evidence path
  const noEvidence = await postWebhook(
    {
      question: "What are the verified manufacturing tolerances for antique 19th-century Swiss mechanical pocket watch hairsprings?",
      max_sources: 5,
      requester: "week8-e2e-no-evidence",
    },
    { [authHeaderName]: authHeaderValue },
  );
  assert.equal(noEvidence.status, 200, `No-evidence expected HTTP 200, got ${noEvidence.status}: ${noEvidence.text.slice(0, 300)}`);
  assert.equal(noEvidence.json?.status, "insufficient_evidence", `Expected insufficient_evidence, got ${noEvidence.json?.status}`);
  assert.equal(noEvidence.json?.source_count, 0);
  assert.equal(noEvidence.json?.report?.findings?.length, 0);
  record("No-evidence investigation", "PASS", `id=${noEvidence.json.investigation_id}, status=insufficient_evidence, zero invented citations`);
} else {
  record("Live LLM investigations", "SKIPPED", "W8_SKIP_LIVE_LLM=1 set");
}

// 6. Regression: Week 5-7 workflows unchanged
const workflowsAfter = (await n8nApi("/workflows?limit=100")).data;
for (const [name, before] of baseline.entries()) {
  const after = workflowsAfter.find(w => w.id === before.id);
  assert.ok(after, `Protected workflow missing: ${name}`);
  assert.equal(after.active, before.active, `Protected workflow active state changed: ${name}`);
  assert.equal(after.updatedAt, before.updatedAt, `Protected workflow updatedAt changed: ${name}`);
}
record("Week 5-7 regression check", "PASS", `${baseline.size} protected workflows unchanged`);
console.log(`\nWeek 8 E2E summary: ${results.filter(r => r.status === "PASS").length} PASS, ${results.filter(r => r.status === "SKIPPED").length} SKIPPED.`);
