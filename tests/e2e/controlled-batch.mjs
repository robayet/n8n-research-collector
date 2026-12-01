// Controlled batch: six known fixture articles run through the real lab (incl. Save Results) in the n8n editor.
// Usage: node tests/e2e/controlled-batch.mjs setup   -> start fixtures, import the workflow
//        (run it in the n8n editor one or more times)
//        node tests/e2e/controlled-batch.mjs verify  -> check executions, saved rows and request counts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const CONTAINER = process.env.N8N_CONTAINER ?? "n8n";
const PORT = 18090;
const WORKFLOW_ID = "labControlledBatch1";
const WORKFLOW_NAME = "Research Article Enrichment - Controlled Batch";
const TABLE = "research_enrichment_test";
const base = `http://127.0.0.1:${PORT}`;

// Expected per run; HTTP errors are returned as data (one request), transport failures are retried once.
const cases = [
  { route: "/topic-match", title: "Designing distributed systems", summary: "Architecture notes", fetch_status: "success", enrichment_status: "completed", http: 200, source: "full_content", extracted: true, requests: 1 },
  { route: "/empty-extraction", title: "AI agents and platform engineering", summary: "Agentic platform notes", fetch_status: "success", enrichment_status: "extraction_failed", http: 200, source: "rss_title_summary", extracted: false, requests: 1 },
  { route: "/not-found", title: "Kubernetes reliability", summary: "Missing page", fetch_status: "http_error", enrichment_status: "fetch_failed", http: 404, source: "none", extracted: false, requests: 1 },
  { route: "/unavailable", title: "Zero trust security", summary: "Unavailable page", fetch_status: "http_error", enrichment_status: "fetch_failed", http: 503, source: "none", extracted: false, requests: 1 },
  { route: "/timeout", title: "Serverless architecture", summary: "Slow page", fetch_status: "transport_error", enrichment_status: "fetch_failed", http: null, source: "none", extracted: false, requests: 2 },
  { route: "/no-text", title: "", summary: "", fetch_status: "success", enrichment_status: "extraction_failed", http: 200, source: "none", extracted: false, requests: 1 },
];

const podman = (args, input) => {
  const result = spawnSync("podman", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`podman ${args.slice(0, 4).join(" ")} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
};
const containerNode = script => podman(["exec", "-i", CONTAINER, "node", "-"], script);

function setup() {
  const server = `
const http = require("node:http");
const hits = {};
const send = (res, status, body) => { res.writeHead(status, { "content-type": "text/html" }); res.end(body); };
const page = body => "<html><head><title>Fixture</title></head><body>" + body + "</body></html>";
http.createServer((req, res) => {
  const route = req.url.split("?")[0];
  if (route === "/__hits") return res.end(JSON.stringify(hits));
  hits[route] = (hits[route] ?? 0) + 1;
  if (route === "/topic-match") return send(res, 200, page("<article>Distributed systems and event driven architecture for AI agents on Kubernetes.</article>"));
  if (route === "/empty-extraction" || route === "/no-text") return send(res, 200, page("<div>Navigation only, no article element.</div>"));
  if (route === "/not-found") return send(res, 404, "missing");
  if (route === "/unavailable") return send(res, 503, "unavailable");
  if (route === "/timeout") return;
  send(res, 404, "unknown fixture");
}).listen(${PORT}, "127.0.0.1");
setTimeout(() => process.exit(0), 60 * 60 * 1000);
`;
  // Restart the fixture server so request counts start from zero.
  spawnSync("podman", ["exec", CONTAINER, "sh", "-c", `pkill -f /tmp/controlled-batch-server.cjs || true`]);
  podman(["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/controlled-batch-server.cjs"], server);
  podman(["exec", "-d", CONTAINER, "node", "/tmp/controlled-batch-server.cjs"]);

  const workflow = JSON.parse(fs.readFileSync(new URL("../../workflows/Research Article Enrichment - Lab.json", import.meta.url), "utf8"));
  const rows = cases.map(fixture => ({ url: base + fixture.route, title: fixture.title, source: "fixture", summary: fixture.summary }));
  Object.assign(workflow.nodes.find(node => node.name === "Read Sample Rows"), {
    type: "n8n-nodes-base.code", typeVersion: 2,
    parameters: { jsCode: `return ${JSON.stringify(rows)}.map(json => ({ json }));` },
  });
  for (const name of ["Read Enrichment Records", "Save Results", "Persist Failure Status"]) {
    workflow.nodes.find(node => node.name === name).parameters.dataTableId = { __rl: true, value: TABLE, mode: "name" };
  }
  Object.assign(workflow, { id: WORKFLOW_ID, name: WORKFLOW_NAME, active: false });
  podman(["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/controlled-batch.json"], JSON.stringify(workflow));
  podman(["exec", CONTAINER, "n8n", "import:workflow", "--input=/tmp/controlled-batch.json"]);
  podman(["exec", CONTAINER, "sh", "-c", `date -u +"%Y-%m-%d %H:%M:%S" > /tmp/controlled-batch-start`]);
  console.log(`Fixtures on ${base} (1 hour). Imported "${WORKFLOW_NAME}" (${WORKFLOW_ID}), saving to "${TABLE}".`);
  console.log(`Next: open http://localhost:5678/workflow/${WORKFLOW_ID}, click Execute workflow twice, then run: node tests/e2e/controlled-batch.mjs verify`);
}

function verify() {
  const data = JSON.parse(containerNode(`
const { DatabaseSync } = require("node:sqlite");
const { createRequire } = require("node:module");
const fs = require("node:fs");
const load = createRequire("/usr/local/lib/node_modules/n8n/package.json");
const flatted = createRequire(load.resolve("n8n-workflow"))("flatted");
const db = new DatabaseSync("/home/node/.n8n/database.sqlite", { readOnly: true });
const start = fs.readFileSync("/tmp/controlled-batch-start", "utf8").trim();
const table = db.prepare("select id from data_table where name = ?").get(${JSON.stringify(TABLE)});
const runs = db.prepare("select id, status, mode, startedAt from execution_entity where workflowId = ? and startedAt >= ? order by id").all(${JSON.stringify(WORKFLOW_ID)}, start);
const latest = runs.at(-1);
let saved = [];
if (latest) {
  const runData = flatted.parse(db.prepare("select data from execution_data where executionId = ?").get(latest.id).data).resultData.runData;
    saved = [
      ...(runData["Save Results"]?.at(-1)?.data?.main?.[0] ?? []),
      ...(runData["Persist Failure Status"]?.at(-1)?.data?.main?.[0] ?? []),
    ].map(item => item.json);
}
fetch("${base}/__hits").then(r => r.json()).catch(() => null).then(hits => console.log(JSON.stringify({
  start, runs, saved,
  rows: table ? db.prepare('select * from "data_table_user_' + table.id + '" order by id').all() : null,
  hits,
})));
`));

  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  assert.ok(data.rows, `Data Table "${TABLE}" does not exist; run: ENRICHMENT_TABLE=${TABLE} node scripts/create-enrichment-table.mjs`);
  assert.ok(data.hits, "Fixture server is not running; run setup again");
  check(data.runs.length >= 2, `Found ${data.runs.length} run(s) since setup; execute the workflow at least twice to test reruns`);
  check(data.runs.every(run => run.status === "success"), `Not every run succeeded: ${data.runs.map(run => `${run.id}:${run.status}`).join(", ")}`);
  check(data.saved.length === cases.length, `Save Results returned ${data.saved.length} rows in the latest run; expected ${cases.length}`);

  const rows = data.rows;
  check(rows.length === cases.length, `${TABLE} has ${rows.length} rows; expected ${cases.length} (reruns must update, not insert)`);
  check(new Set(rows.map(row => row.url)).size === rows.length, "Duplicate urls in table");
  // n8n stores dates as UTC without a zone marker, e.g. "2026-10-31 13:56:00.123".
  const parseUtc = value => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
  const latestRun = data.runs.at(-1)?.startedAt;
  if (data.runs.length >= 2) {
    check(rows.every(row => row.updatedAt > row.createdAt), "Some rows were never updated by a rerun");
    check(rows.every(row => Date.parse(row.last_attempt_at) >= parseUtc(latestRun) - 1000), "Not every row carries an attempt from the latest run in last_attempt_at");
    check(rows.every(row => row.attempt_count === 2), "Not every row counted both workflow attempts");
  }

  const report = cases.map(expected => {
    const row = rows.find(candidate => candidate.url === base + expected.route) ?? {};
    const label = expected.route;
    const extracted = row.content_extracted === 1 || row.content_extracted === true;
    check(row.url, `${label}: missing from ${TABLE}`);
    check(row.fetch_status === expected.fetch_status, `${label}: fetch_status ${row.fetch_status}, expected ${expected.fetch_status}`);
    check(row.http_fetch_succeeded === (expected.fetch_status === "success"), `${label}: http_fetch_succeeded ${row.http_fetch_succeeded}`);
    check((row.http_status_code ?? null) === expected.http, `${label}: http_status_code ${row.http_status_code}, expected ${expected.http}`);
    check(row.relevance_source === expected.source, `${label}: relevance_source ${row.relevance_source}, expected ${expected.source}`);
    check(extracted === expected.extracted, `${label}: content_extracted ${row.content_extracted}`);
    if (expected.http !== null && expected.fetch_status === "http_error") check(row.request_error === `HTTP ${expected.http}`, `${label}: request_error ${row.request_error}`);
    if (expected.fetch_status === "transport_error") check(/timeout/i.test(row.last_error ?? ""), `${label}: last_error should keep the timeout message`);
    if (expected.fetch_status === "success") check(row.request_error == null, `${label}: unexpected request_error`);
    check(row.enrichment_status === expected.enrichment_status, `${label}: enrichment_status ${row.enrichment_status}, expected ${expected.enrichment_status}`);
    check((row.last_error == null) === (expected.enrichment_status === "completed"), `${label}: last_error mismatch`);
    check(!Number.isNaN(Date.parse(row.last_attempt_at ?? "")), `${label}: last_attempt_at invalid`);
    // Fixture outcomes never change between runs, so only completed rows ever have a success time.
    check(row.last_enriched_at === (expected.enrichment_status === "completed" ? row.last_attempt_at : null), `${label}: last_enriched_at ${row.last_enriched_at} does not match the latest completed attempt`);
    check(Number.isInteger(row.attempt_count) && row.attempt_count >= 1, `${label}: attempt_count invalid`);
    let scoreReasons;
    try { scoreReasons = JSON.parse(row.score_reasons); } catch { scoreReasons = null; }
    check(Array.isArray(scoreReasons), `${label}: score_reasons is not JSON`);
    if (expected.source === "none") {
      check(row.relevance_score == null && row.relevance_rank == null, `${label}: no-text row must have empty score and rank`);
      check(row.relevance_reasons === "[]", `${label}: no-text row must have no relevance reasons`);
    } else {
      check(Number.isFinite(row.relevance_score) && Number.isInteger(row.relevance_rank), `${label}: scored row needs a score and rank`);
    }
    if (expected.route === "/topic-match") check(row.relevance_score >= 80, `${label}: expected a clear topic match, got ${row.relevance_score}`);
    const expectedHits = expected.requests * data.runs.length;
    check((data.hits[label] ?? 0) === expectedHits, `${label}: ${data.hits[label] ?? 0} requests, expected ${expectedHits} (${expected.requests} per run x ${data.runs.length} runs)`);
    return {
      route: label, fetch_status: row.fetch_status, http: row.http_status_code ?? null, source: row.relevance_source,
      extracted: row.content_extracted, score: row.relevance_score ?? null, rank: row.relevance_rank ?? null,
      status: row.enrichment_status, requests: data.hits[label] ?? 0,
    };
  });

  console.table(report);
  console.log(`Runs since setup: ${data.runs.map(run => run.id).join(", ") || "none"} | rows: ${rows.length} | latest run started: ${latestRun ?? "-"}`);
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${failure}`);
    process.exit(1);
  }
  console.log("PASS: controlled batch verified");
}

const command = process.argv[2];
if (command === "setup") setup();
else if (command === "verify") verify();
else {
  console.error("Usage: node tests/e2e/controlled-batch.mjs setup|verify");
  process.exit(1);
}
