// Production scenario test against the real n8n server and real Data Tables (needs N8N_BASE_URL and N8N_API_KEY).
// Creates throwaway tables and webhook-triggered copies of the lab and retry workflows plus a scoring engine copy, runs four scenarios,
// verifies rows through the public API, then deletes everything it created (KEEP=1 keeps it for inspection).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { enrichmentColumns } from "../../scripts/enrichment-columns.mjs";

const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const key = process.env.N8N_API_KEY;
assert.ok(base && key, "Export N8N_BASE_URL and N8N_API_KEY first");
const CONTAINER = process.env.N8N_CONTAINER ?? "n8n";
const PORT = 18100;
const fixtureBase = `http://127.0.0.1:${PORT}`;
const runId = Date.now().toString(36);
const created = { workflows: [], tables: [] };
const evidence = { started_at: new Date().toISOString(), scenarios: [], source_checks: [] };

async function api(path, method = "GET", body) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    redirect: "error",
    headers: { "X-N8N-API-KEY": key, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The fixture server runs inside the n8n container, so it is controlled through podman.
const podman = (args, input) => {
  const result = spawnSync("podman", args, { encoding: "utf8", input });
  assert.equal(result.status, 0, `podman ${args.slice(0, 3).join(" ")} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
};
const fixture = path => JSON.parse(podman(["exec", CONTAINER, "node", "-e", `fetch("${fixtureBase}${path}").then(r => r.text()).then(console.log)`]));

const articles = [
  { slug: "article-1", title: "Designing distributed systems", body: () => "Architecture notes on consensus and replication." },
  { slug: "article-2", title: "Team notes", body: version => version === 1 ? "Notes about our kubernetes upgrade." : "Notes about platform engineering on kubernetes." },
  { slug: "article-3", title: "Zero trust rollout", body: () => "Rollout notes for the access layer." },
  { slug: "article-4", title: "Weekly update", body: () => "We built machine learning pipelines." },
  { slug: "article-5", title: "Office news", body: () => "Team lunch and parking updates." },
];
// Scenario 4 edge cases: HTTP errors, a request that never answers, and a 200 page without article text.
const edgeArticles = [
  { slug: "status-404", title: "Removed post", http: 404, fetch_status: "http_error", hits: 1 },
  { slug: "status-429", title: "Rate limited post", http: 429, fetch_status: "http_error", hits: 1 },
  { slug: "status-500", title: "Broken post", http: 500, fetch_status: "http_error", hits: 1 },
  { slug: "slow-timeout", title: "Slow post", http: null, fetch_status: "transport_error", hits: 2 },
  // Title keyword "kubernetes" scores 0.5 (title) / 0.25 (summary) under the platform topic, so the RSS fallback must yield 50.
  { slug: "empty-article", title: "Kubernetes migration checklist", http: 200, fetch_status: "success", hits: 1, fallbackScore: 50 },
];
const urlOf = slug => `${fixtureBase}/${slug}`;
// Expected relevance per scenario follows the documented rules: title phrase 1.0, body phrase 0.8, body keyword 0.25, security weight 0.7.
const expectedScores = version => ({ "article-1": 100, "article-2": version === 1 ? 25 : 80, "article-3": 70, "article-4": 80, "article-5": 0 });

const fixtureServer = `
const http = require("node:http");
const state = { version: 1, fail: null, transport: null };
const hits = {};
const bodies = ${JSON.stringify(Object.fromEntries(articles.map(({ slug, body }) => [slug, [body(1), body(2)]])))};
const titles = ${JSON.stringify(Object.fromEntries(articles.map(({ slug, title }) => [slug, title])))};
http.createServer((req, res) => {
  const url = new URL(req.url, "http://fixture");
  const slug = url.pathname.slice(1);
  if (slug === "__hits") return res.end(JSON.stringify(hits));
  if (slug === "__control") {
    if (url.searchParams.has("version")) state.version = Number(url.searchParams.get("version"));
    if (url.searchParams.has("fail")) state.fail = url.searchParams.get("fail") || null;
    if (url.searchParams.has("transport")) state.transport = url.searchParams.get("transport") || null;
    return res.end(JSON.stringify(state));
  }
  if (slug === "__shutdown") { res.end("{}"); process.exit(0); }
  hits[slug] = (hits[slug] ?? 0) + 1;
  const status = /^status-([0-9]{3})$/.exec(slug);
  if (status) { res.writeHead(Number(status[1]), { "content-type": "text/plain" }); return res.end("fixture error " + status[1]); }
  if (slug === "slow-timeout") return; // never answer; the HTTP node's 10 s timeout must fire
  if (slug === "empty-article") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html><head><title>Kubernetes migration checklist</title></head><body><nav>Menu</nav><footer>Footer</footer></body></html>"); }
  if (!bodies[slug]) { res.writeHead(404); return res.end("missing"); }
  if (state.transport === slug) return req.socket.destroy();
  if (state.fail === slug) { res.writeHead(503, { "content-type": "text/plain" }); return res.end("temporarily unavailable"); }
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<html><head><title>" + titles[slug] + "</title></head><body><nav>Menu</nav><article>" + bodies[slug][state.version - 1] + "</article></body></html>");
}).listen(${PORT}, "127.0.0.1");
setTimeout(() => process.exit(0), 30 * 60 * 1000);
`;

async function listTables() {
  const tables = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`/data-tables?${query}`);
    tables.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return tables;
}
async function createTable(name, columns, projectId) {
  assert.match(name, /_scenario_/, "Only scenario tables may be created by this test");
  const table = await api("/data-tables", "POST", { name, columns, ...(projectId ? { projectId } : {}) });
  created.tables.push(table.id);
  return table.id;
}
async function rows(tableId) {
  const all = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "250" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`/data-tables/${tableId}/rows?${query}`);
    all.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return all.sort((left, right) => left.id - right.id);
}

const tableRef = id => ({ __rl: true, value: id, mode: "list" });
function webhookTriggered(workflow, path) {
  const trigger = workflow.nodes.find(node => node.name === "When clicking Execute workflow");
  Object.assign(trigger, {
    type: "n8n-nodes-base.webhook",
    typeVersion: 2,
    webhookId: randomUUID(),
    parameters: { httpMethod: "POST", path, responseMode: "onReceived", options: {} },
  });
  return workflow;
}
async function deploy(workflow) {
  const saved = await api("/workflows", "POST", { name: workflow.name, nodes: workflow.nodes, connections: workflow.connections, settings: workflow.settings });
  created.workflows.push(saved.id);
  await api(`/workflows/${saved.id}/publish`, "POST", {});
  return saved.id;
}

async function latestExecutionId(workflowId) {
  const page = await api(`/executions?${new URLSearchParams({ workflowId, limit: "1" })}`);
  return Number(page.data[0]?.id ?? 0);
}
async function trigger(workflowId, path) {
  const before = await latestExecutionId(workflowId);
  // Production webhooks can take a moment to register after publishing.
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${base}/webhook/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (response.ok) break;
    assert.ok(attempt < 20, `Webhook ${path} returned HTTP ${response.status}`);
    await sleep(500);
  }
  for (let waited = 0; waited < 120; waited++) {
    const page = await api(`/executions?${new URLSearchParams({ workflowId, limit: "1" })}`);
    const execution = page.data[0];
    if (execution && Number(execution.id) > before && execution.finished !== false && !["new", "running", "waiting"].includes(execution.status)) {
      assert.equal(execution.status, "success", `Execution ${execution.id} of ${workflowId} ended with ${execution.status}`);
      return execution;
    }
    await sleep(1000);
  }
  throw new Error(`Execution of ${workflowId} did not finish within 120 seconds`);
}

const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };
const bySlug = tableRows => Object.fromEntries(tableRows.map(row => [new URL(row.url).pathname.slice(1), row]));
const isTrue = value => value === true || value === 1;
const hitDelta = (before, after) => Object.fromEntries(articles.map(({ slug }) => [slug, (after[slug] ?? 0) - (before[slug] ?? 0)]));
function report(title, tableRows) {
  evidence.scenarios.push({ title, rows: tableRows });
  console.log(`\n${title}`);
  console.table(tableRows.map(row => ({
    id: row.id, slug: new URL(row.url).pathname.slice(1), fetch_status: row.fetch_status, http: row.http_status_code,
    status: row.enrichment_status, score: row.relevance_score, rank: row.relevance_rank, baseline: row.baseline_score,
    attempts: row.attempt_count, last_attempt_at: row.last_attempt_at, last_enriched_at: row.last_enriched_at, last_error: row.last_error?.slice(0, 30) ?? null,
  })));
}
function checkCompleted(label, row, score, attempts) {
  check(row.fetch_status === "success" && isTrue(row.http_fetch_succeeded) && row.http_status_code === 200, `${label}: fetch should be success/200`);
  check(isTrue(row.content_extracted) && row.enrichment_status === "completed" && row.last_error == null, `${label}: should be completed with no error`);
  check(row.relevance_score === score, `${label}: relevance_score ${row.relevance_score}, expected ${score}`);
  check(Number.isInteger(row.baseline_score) && row.baseline_score % 2 === 0 && row.baseline_score <= 10, `${label}: baseline_score ${row.baseline_score}`);
  let reasons;
  try { reasons = JSON.parse(row.score_reasons); } catch { reasons = null; }
  check(Array.isArray(reasons) && reasons.length * 2 === row.baseline_score, `${label}: score_reasons must be a JSON array matching baseline_score`);
  check(row.key_insights === "[]", `${label}: key_insights should be the JSON string []`);
  check(row.attempt_count === attempts, `${label}: attempt_count ${row.attempt_count}, expected ${attempts}`);
  check(!Number.isNaN(Date.parse(row.last_attempt_at)), `${label}: last_attempt_at is not a timestamp`);
  check(row.last_enriched_at === row.last_attempt_at, `${label}: a completed enrichment must set last_enriched_at to its attempt time`);
}
function checkRanks(label, tableRows) {
  const ranked = tableRows.filter(row => row.relevance_rank != null).sort((left, right) => left.relevance_rank - right.relevance_rank);
  check(ranked.every((row, index) => row.relevance_rank === index + 1), `${label}: ranks are not 1..n`);
  check(ranked.every((row, index) => index === 0 || ranked[index - 1].relevance_score >= row.relevance_score), `${label}: ranks do not follow relevance_score`);
}

let sourceTableId;
let enrichmentTableId;
let snapshot;
const digest = value => createHash("sha256").update(value).digest("hex").slice(0, 16);
async function checkSourceUnchanged(label) {
  const current = JSON.stringify(await rows(sourceTableId));
  const unchanged = current === snapshot;
  evidence.source_checks.push({ scenario: label, rows: JSON.parse(current).length, sha256: digest(current), baseline_sha256: digest(snapshot), unchanged });
  console.log(`${label}: source table ${JSON.parse(current).length} rows, sha256 ${digest(current)} (${unchanged ? "unchanged" : "MODIFIED"})`);
  check(unchanged, `${label}: source article records were modified`);
}
async function engineExecutions(workflowId, limit) {
  const page = await api(`/executions?${new URLSearchParams({ workflowId, includeData: "true", limit: String(limit) })}`);
  return page.data;
}

try {
  // Setup
  const realSource = (await listTables()).find(table => table.name === "research_articles");
  const projectId = realSource?.projectId;
  const realSourceBefore = realSource ? JSON.stringify(await rows(realSource.id)) : null;
  sourceTableId = await createTable(`research_articles_scenario_${runId}`, ["url", "title", "source", "summary", "author", "published_at", "categories"].map(name => ({ name, type: "string" })), projectId);
  enrichmentTableId = await createTable(`research_enrichment_scenario_${runId}`, enrichmentColumns, projectId);
  await api(`/data-tables/${sourceTableId}/rows`, "POST", {
    data: articles.map(({ slug, title }) => ({ url: urlOf(slug), title, source: "fixture.local", summary: `${title} summary`, author: "Fixture", published_at: "2026-11-01T00:00:00Z", categories: "[]" })),
    returnType: "count",
  });
  snapshot = JSON.stringify(await rows(sourceTableId));

  spawnSync("podman", ["exec", CONTAINER, "node", "-e", `fetch("${fixtureBase}/__shutdown").catch(() => {})`]);
  podman(["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/scenario-fixture.cjs"], fixtureServer);
  podman(["exec", "-d", CONTAINER, "node", "/tmp/scenario-fixture.cjs"]);
  await sleep(500);

  const labPath = `scenario-lab-${runId}`;
  // Webhook-triggered parents call sub-workflows in production mode, so the engine copy is published by deploy().
  const engine = JSON.parse(fs.readFileSync(new URL("../../workflows/Research Scoring Engine.json", import.meta.url), "utf8"));
  engine.name = `Research Scoring Engine - Scenario ${runId}`;
  const engineId = await deploy(engine);
  const lab = webhookTriggered(JSON.parse(fs.readFileSync(new URL("../../workflows/Research Article Enrichment - Lab.json", import.meta.url), "utf8")), labPath);
  lab.name = `Research Article Enrichment - Scenario ${runId}`;
  lab.nodes.find(node => node.name === "Score via Research Scoring Engine").parameters.workflowId = { __rl: true, value: engineId, mode: "id" };
  lab.nodes.find(node => node.name === "Read Sample Rows").parameters.dataTableId = tableRef(sourceTableId);
  for (const name of ["Read Enrichment Records", "Save Results", "Persist Failure Status"]) {
    lab.nodes.find(node => node.name === name).parameters.dataTableId = tableRef(enrichmentTableId);
  }
  const labId = await deploy(lab);

  const retryPath = `scenario-retry-${runId}`;
  const retry = webhookTriggered(JSON.parse(fs.readFileSync(new URL("../../workflows/Research Enrichment - Manual Retry.json", import.meta.url), "utf8")), retryPath);
  retry.name = `Research Enrichment - Manual Retry - Scenario ${runId}`;
  retry.nodes.find(node => node.name === "Get Failed Enrichments").parameters.dataTableId = tableRef(enrichmentTableId);
  retry.nodes.find(node => node.name === "Execute Enrichment").parameters.workflowId = { __rl: true, value: labId, mode: "id" };
  const retryId = await deploy(retry);
  console.log(`Created tables ${sourceTableId}, ${enrichmentTableId} and workflows ${engineId}, ${labId}, ${retryId}`);

  // Scenario 1: successful processing of five articles.
  await trigger(labId, labPath);
  const first = await rows(enrichmentTableId);
  report("Scenario 1: successful processing", first);
  check(first.length === 5, `Scenario 1: ${first.length} enrichment records, expected 5`);
  check(new Set(first.map(row => row.url)).size === 5 && first.every(row => /^https?:\/\//.test(row.url) && articles.some(({ slug }) => urlOf(slug) === row.url)), "Scenario 1: expected five distinct, valid fixture URLs");
  for (const [slug, row] of Object.entries(bySlug(first))) checkCompleted(`Scenario 1 ${slug}`, row, expectedScores(1)[slug], 1);
  checkRanks("Scenario 1", first);
  await checkSourceUnchanged("Scenario 1");

  // Scenario 2: repeat the same five articles; one article's content changes.
  fixture("/__control?version=2");
  await trigger(labId, labPath);
  const second = await rows(enrichmentTableId);
  report("Scenario 2: repeated execution (article-2 content changed)", second);
  check(second.length === 5 && new Set(second.map(row => row.url)).size === 5, `Scenario 2: ${second.length} records; duplicates are not allowed`);
  check(JSON.stringify(second.map(row => row.id)) === JSON.stringify(first.map(row => row.id)), "Scenario 2: rows must be updated in place, not re-inserted");
  const firstBySlug = bySlug(first);
  for (const [slug, row] of Object.entries(bySlug(second))) {
    checkCompleted(`Scenario 2 ${slug}`, row, expectedScores(2)[slug], 2);
    check(Date.parse(row.last_attempt_at) > Date.parse(firstBySlug[slug].last_attempt_at), `Scenario 2 ${slug}: last_attempt_at was not updated`);
    check(Date.parse(row.last_enriched_at) > Date.parse(firstBySlug[slug].last_enriched_at), `Scenario 2 ${slug}: last_enriched_at was not updated`);
  }
  check(firstBySlug["article-2"].relevance_score !== bySlug(second)["article-2"].relevance_score, "Scenario 2: changed input did not update the score");
  checkRanks("Scenario 2", second);
  await checkSourceUnchanged("Scenario 2");

  // Scenario 3a: one article fails to fetch (HTTP 503) and reaches the failure path.
  fixture("/__control?fail=article-3&transport=article-4");
  const hitsBeforeFailure = fixture("/__hits");
  await trigger(labId, labPath);
  const failed = await rows(enrichmentTableId);
  report("Scenario 3a: article-3 returns HTTP 503; article-4 loses its connection", failed);
  const failedRow = bySlug(failed)["article-3"];
  const transportRow = bySlug(failed)["article-4"];
  check(failed.length === 5 && JSON.stringify(failed.map(row => row.id)) === JSON.stringify(first.map(row => row.id)), "Scenario 3a: rows must be updated in place");
  check(failedRow.fetch_status === "http_error" && failedRow.http_status_code === 503 && failedRow.enrichment_status === "fetch_failed", "Scenario 3a: article-3 should be http_error/503/fetch_failed");
  check(failedRow.relevance_score == null && failedRow.baseline_score == null && failedRow.relevance_rank == null, "Scenario 3a: a failed fetch must not carry a score or rank");
  check(!isTrue(failedRow.http_fetch_succeeded) && failedRow.last_error != null && failedRow.attempt_count === 3, "Scenario 3a: failure details or attempt_count missing");
  check(hitDelta(hitsBeforeFailure, fixture("/__hits"))["article-3"] === 1, "Scenario 3a: article-3 should be requested once (Never Error returns 503 as data)");
  check(transportRow.fetch_status === "transport_error" && transportRow.http_status_code == null && transportRow.enrichment_status === "fetch_failed", "Scenario 3a: article-4 should be transport_error/null/fetch_failed");
  check(transportRow.relevance_score == null && transportRow.baseline_score == null && transportRow.relevance_rank == null, "Scenario 3a: transport failure must clear scores and rank");
  check(!isTrue(transportRow.http_fetch_succeeded) && transportRow.last_error != null && transportRow.attempt_count === 3, "Scenario 3a: transport error details or attempt_count missing");
  check(hitDelta(hitsBeforeFailure, fixture("/__hits"))["article-4"] === 2, "Scenario 3a: article-4 should be requested twice (Retry On Fail for transport errors)");
  const secondBySlug = bySlug(second);
  for (const [slug, row] of [["article-3", failedRow], ["article-4", transportRow]]) {
    check(Date.parse(row.last_attempt_at) > Date.parse(secondBySlug[slug].last_attempt_at), `Scenario 3a ${slug}: last_attempt_at must record the failed attempt`);
    check(row.last_enriched_at === secondBySlug[slug].last_enriched_at, `Scenario 3a ${slug}: a failed attempt must keep the previous last_enriched_at`);
  }
  checkRanks("Scenario 3a", failed);
  await checkSourceUnchanged("Scenario 3a");

  // Scenario 3b: the issue is resolved; the retry workflow selects only the failed article.
  fixture("/__control?fail=&transport=");
  const hitsBeforeRetry = fixture("/__hits");
  await trigger(retryId, retryPath);
  const recovered = await rows(enrichmentTableId);
  report("Scenario 3b: retry workflow after recovery", recovered);
  const recoveredRow = bySlug(recovered)["article-3"];
  check(recovered.length === 5 && new Set(recovered.map(row => row.url)).size === 5, "Scenario 3b: no duplicate record may be created");
  check(recoveredRow.id === failedRow.id, "Scenario 3b: the same enrichment record must be updated");
  checkCompleted("Scenario 3b article-3", recoveredRow, expectedScores(2)["article-3"], 4);
  const recoveredTransport = bySlug(recovered)["article-4"];
  check(recoveredTransport.id === transportRow.id, "Scenario 3b: transport recovery must update the same record");
  checkCompleted("Scenario 3b article-4", recoveredTransport, expectedScores(2)["article-4"], 4);
  check(recoveredTransport.relevance_rank === 1 && recoveredRow.relevance_rank === 2, "Scenario 3b: recovered articles are ranked within the two-article retry batch");
  const delta = hitDelta(hitsBeforeRetry, fixture("/__hits"));
  check(articles.every(({ slug }) => delta[slug] === (["article-3", "article-4"].includes(slug) ? 1 : 0)), `Scenario 3b: only failed articles should be fetched, got ${JSON.stringify(delta)}`);
  const failedBySlug = bySlug(failed);
  for (const [slug, row] of Object.entries(bySlug(recovered))) {
    if (["article-3", "article-4"].includes(slug)) check(Date.parse(row.last_enriched_at) > Date.parse(failedBySlug[slug].last_enriched_at), `Scenario 3b ${slug}: recovery must advance last_enriched_at`);
    else check(row.last_attempt_at === failedBySlug[slug].last_attempt_at && row.last_enriched_at === failedBySlug[slug].last_enriched_at, `Scenario 3b ${slug}: was reprocessed by the retry`);
  }
  await checkSourceUnchanged("Scenario 3b");

  // Scenario 4: edge cases. New source rows are added by the test (not the workflow), so the source baseline is re-taken.
  await api(`/data-tables/${sourceTableId}/rows`, "POST", {
    data: edgeArticles.map(({ slug, title }) => ({ url: urlOf(slug), title, source: "fixture.local", summary: `${title} summary`, author: "Fixture", published_at: "2026-11-01T00:00:00Z", categories: "[]" })),
    returnType: "count",
  });
  snapshot = JSON.stringify(await rows(sourceTableId));
  const hitsBeforeEdge = fixture("/__hits");
  await trigger(labId, labPath);
  const edge = await rows(enrichmentTableId);
  report("Scenario 4: HTTP 404/429/500, timeout and 200 without article text", edge);
  const edgeBySlug = bySlug(edge);
  const edgeHits = fixture("/__hits");
  check(edge.length === 10 && new Set(edge.map(row => row.url)).size === 10, `Scenario 4: ${edge.length} records; expected 10 distinct URLs`);
  check(JSON.stringify(edge.slice(0, 5).map(row => row.id)) === JSON.stringify(first.map(row => row.id)), "Scenario 4: the original five rows must keep their IDs");
  for (const { slug } of articles) {
    checkCompleted(`Scenario 4 ${slug}`, edgeBySlug[slug], expectedScores(2)[slug], ["article-3", "article-4"].includes(slug) ? 5 : 4);
  }
  for (const expected of edgeArticles) {
    const label = `Scenario 4 ${expected.slug}`;
    const row = edgeBySlug[expected.slug];
    check(row, `${label}: missing record`);
    if (!row) continue;
    const delta = (edgeHits[expected.slug] ?? 0) - (hitsBeforeEdge[expected.slug] ?? 0);
    check(delta === expected.hits, `${label}: ${delta} requests, expected ${expected.hits}`);
    check(row.fetch_status === expected.fetch_status && (row.http_status_code ?? null) === expected.http, `${label}: fetch ${row.fetch_status}/${row.http_status_code}, expected ${expected.fetch_status}/${expected.http}`);
    check(row.attempt_count === 1 && !Number.isNaN(Date.parse(row.last_attempt_at)) && row.last_enriched_at == null, `${label}: first attempt must set last_attempt_at and leave last_enriched_at empty`);
    if (expected.fetch_status === "success") {
      check(isTrue(row.http_fetch_succeeded) && !isTrue(row.content_extracted) && row.enrichment_status === "extraction_failed", `${label}: expected 200 / extraction_failed`);
      check(/No useful article text/.test(row.last_error ?? ""), `${label}: last_error should explain the missing article text`);
      check(row.relevance_source === "rss_title_summary" && row.relevance_score === expected.fallbackScore && Number.isInteger(row.relevance_rank), `${label}: RSS fallback score ${row.relevance_score}/${row.relevance_source}, expected ${expected.fallbackScore}/rss_title_summary with a rank`);
    } else {
      check(!isTrue(row.http_fetch_succeeded) && row.enrichment_status === "fetch_failed", `${label}: expected fetch_failed`);
      check(row.relevance_score == null && row.baseline_score == null && row.relevance_rank == null && row.relevance_source === "none", `${label}: a failed fetch must not be scored`);
      if (expected.http) check(row.request_error === `HTTP ${expected.http}` && row.last_error === `${expected.http} - fixture error ${expected.http}`, `${label}: request_error ${row.request_error} / last_error ${row.last_error}`);
      else check(row.request_error != null && /timeout|ECONNABORTED|aborted/i.test(`${row.request_error} ${row.last_error}`), `${label}: timeout not reported (${row.request_error} / ${row.last_error})`);
    }
  }
  checkRanks("Scenario 4", edge);
  await checkSourceUnchanged("Scenario 4");

  // Scoring engine: inspect the sub-workflow's own executions, not just the lab's output.
  const engineRuns = await engineExecutions(engineId, 10);
  evidence.engine = { workflow_id: engineId, executions: engineRuns.map(run => ({ id: run.id, mode: run.mode, status: run.status })) };
  check(engineRuns.length === 5 && engineRuns.every(run => run.status === "success"), `Scoring engine: ${engineRuns.length} executions (${engineRuns.map(run => run.status).join(",")}); expected 5 successful (one per lab run)`);
  const engineRunData = engineRuns[0]?.data?.resultData?.runData ?? {};
  const engineOutput = (engineRunData["Return Structured Result"]?.at(-1)?.data?.main?.[0] ?? []).map(item => item.json);
  const engineNodes = Object.keys(engineRunData);
  evidence.engine.latest = { nodes: engineNodes, output: engineOutput.map(json => ({ url: json.url, scoring_input: json.scoring_input, relevance_source: json.relevance_source, relevance_score: json.relevance_score, relevance_status: json.relevance_status, relevance_algorithm: json.relevance_algorithm, topics: (json.relevance_reasons ?? []).map(reason => `${reason.topic_id}:${reason.score}`) })) };
  console.log("\nScoring engine (latest sub-workflow execution)");
  console.table(evidence.engine.latest.output.map(row => ({ ...row, url: new URL(row.url).pathname.slice(1), topics: row.topics.join(" ") })));
  check(["When Executed by Another Workflow", "Validate Input", "Score Research Relevance", "Return Structured Result"].every(node => engineNodes.includes(node)), `Scoring engine: nodes executed ${engineNodes.join(", ")}`);
  const scoredSlugs = [...articles.map(({ slug }) => slug), "empty-article"].sort();
  check(JSON.stringify(engineOutput.map(json => new URL(json.url).pathname.slice(1)).sort()) === JSON.stringify(scoredSlugs), `Scoring engine: scored ${engineOutput.map(json => json.url).join(", ")}; failed fetches must bypass it`);
  for (const json of engineOutput) {
    const slug = new URL(json.url).pathname.slice(1);
    const row = edgeBySlug[slug];
    const fallback = slug === "empty-article";
    check(json.scoring_input === (fallback ? "fallback_summary" : "article_text") && json.relevance_source === (fallback ? "rss_title_summary" : "full_content"), `Scoring engine ${slug}: input ${json.scoring_input}/${json.relevance_source}`);
    check(json.relevance_algorithm === "strongest-topic-v1" && Array.isArray(json.relevance_reasons) && (json.relevance_reasons.length > 0) === (json.relevance_score > 0), `Scoring engine ${slug}: algorithm or reasons inconsistent`);
    check(row && json.relevance_score === row.relevance_score, `Scoring engine ${slug}: returned ${json.relevance_score}, table has ${row?.relevance_score}`);
  }
  if (realSource) {
    const realSourceAfter = JSON.stringify(await rows(realSource.id));
    evidence.research_articles = { rows: JSON.parse(realSourceAfter).length, sha256_before: digest(realSourceBefore), sha256_after: digest(realSourceAfter), unchanged: realSourceAfter === realSourceBefore };
    console.log(`research_articles: ${evidence.research_articles.rows} rows, sha256 ${evidence.research_articles.sha256_after} (${evidence.research_articles.unchanged ? "unchanged" : "MODIFIED"})`);
    check(evidence.research_articles.unchanged, "research_articles was modified during the scenario run");
  }
} finally {
  spawnSync("podman", ["exec", CONTAINER, "node", "-e", `fetch("${fixtureBase}/__shutdown").catch(() => {})`]);
  if (process.env.KEEP === "1") {
    console.log(`\nKEEP=1: left workflows ${created.workflows.join(", ")} and tables ${created.tables.join(", ")}`);
  } else {
    for (const id of created.workflows.reverse()) {
      for (const step of [["unpublish", "POST"], ["archive", "POST"]]) await api(`/workflows/${id}/${step[0]}`, step[1]).catch(() => {});
      await api(`/workflows/${id}`, "DELETE").catch(error => console.warn(`Could not delete workflow ${id}: ${error.message}`));
    }
    for (const id of created.tables) await api(`/data-tables/${id}`, "DELETE").catch(error => console.warn(`Could not delete table ${id}: ${error.message}`));
  }
}

evidence.finished_at = new Date().toISOString();
evidence.failures = failures;
evidence.status = failures.length ? "FAIL" : "PASS";
if (process.env.TEST_LOG) fs.writeFileSync(process.env.TEST_LOG, `${JSON.stringify(evidence, null, 2)}\n`);
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("\nPASS: production scenarios (initial run, repeated run, failure and selective recovery, HTTP/timeout/empty-content edge cases, scoring engine executions, source integrity)");
