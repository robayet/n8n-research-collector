// End-to-end HTTP reliability check: runs a test copy of the lab in the local n8n container
// against fixture URLs and asserts per-URL outcomes and retry counts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONTAINER = process.env.N8N_CONTAINER ?? "n8n";
const PORT = 18080;
const TEST_ID = "labHttpE2eTest01";
const FIXTURE = "/tmp/lab-fixture-server.cjs";
const TEST_WORKFLOW = "/tmp/lab-http-e2e.json";
const base = `http://127.0.0.1:${PORT}`;

const run = (args, options = {}) => {
  const result = spawnSync("podman", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) throw new Error(`podman ${args.slice(0, 3).join(" ")} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
};
const inContainer = code => run(["exec", CONTAINER, "node", "-e", code]);

const fixtureServer = `
const http = require("node:http");
const hits = {};
const page = body => "<html><head><title>Fixture</title></head><body>" + body + "</body></html>";
const send = (res, status, body) => { res.writeHead(status, { "content-type": "text/html" }); res.end(body); };
http.createServer((req, res) => {
  const route = req.url.split("?")[0];
  if (route === "/__hits") return res.end(JSON.stringify(hits));
  if (route === "/__shutdown") { res.end("bye"); process.exit(0); }
  hits[route] = (hits[route] ?? 0) + 1;
  if (route === "/timeout") return;
  if (route === "/ok") return send(res, 200, page("<article>Distributed systems architecture for AI agents " + "x".repeat(600) + "</article>"));
  if (route === "/flaky") return hits[route] === 1 ? send(res, 503, "busy") : send(res, 200, page("<article>Platform engineering recovered " + "x".repeat(600) + "</article>"));
  if (route === "/no-article") return send(res, 200, page("<div>No article element here " + "x".repeat(600) + "</div>"));
  if (route === "/short") return send(res, 200, page("<article>Short body</article>"));
  if (route === "/429") return send(res, 429, "too many requests");
  if (route === "/500") return send(res, 500, "boom");
  if (route === "/503") return send(res, 503, "unavailable");
  send(res, 404, "missing");
}).listen(${PORT}, "127.0.0.1");
setTimeout(() => process.exit(0), 300000);
`;

const cases = [
  { route: "/ok", ok: true, branch: true, status: 200, content: true, hits: 1 },
  // Never Error returns HTTP errors as data, so Retry On Fail repeats only transport failures.
  { route: "/flaky", ok: false, branch: false, status: 503, content: false, hits: 1 },
  { route: "/404", ok: false, branch: false, status: 404, content: false, hits: 1 },
  { route: "/429", ok: false, branch: false, status: 429, content: false, hits: 1 },
  { route: "/500", ok: false, branch: false, status: 500, content: false, hits: 1 },
  { route: "/503", ok: false, branch: false, status: 503, content: false, hits: 1 },
  { route: "/timeout", ok: false, branch: false, status: null, content: false, hits: 2 },
  // Nothing listens on this port, so the connection is refused and the server sees no hits.
  { route: "/refused", url: `http://127.0.0.1:${PORT + 1}/refused`, ok: false, branch: false, status: null, content: false, hits: 0 },
  { route: "/no-article", ok: true, branch: true, status: 200, content: false, hits: 1 },
  { route: "/short", ok: true, branch: true, status: 200, content: true, hits: 1 },
];
const urlOf = fixture => fixture.url ?? base + fixture.route;

const workflow = JSON.parse(fs.readFileSync(new URL("../../workflows/Research Article Enrichment - Lab.json", import.meta.url), "utf8"));
const rows = cases.map(fixture => ({ url: urlOf(fixture), title: `Fixture ${fixture.route}`, source: "fixture", summary: "AI agents RSS summary" }));
const reader = workflow.nodes.find(node => node.name === "Read Sample Rows");
Object.assign(workflow.nodes.find(node => node.name === "Read Enrichment Records"), {
  type: "n8n-nodes-base.code", typeVersion: 2, executeOnce: undefined, alwaysOutputData: undefined,
  parameters: { jsCode: "return [{ json: {} }];" },
});
Object.assign(reader, {
  type: "n8n-nodes-base.code",
  typeVersion: 2,
  parameters: { jsCode: `return ${JSON.stringify(rows)}.map(json => ({ json }));` },
});
Object.assign(workflow, { id: TEST_ID, name: "Research Article Enrichment - E2E HTTP Check", active: false });
// CLI runs call sub-workflows in production mode, so the engine copy must be imported and published.
const ENGINE_TEST_ID = "labE2eScoreEng01";
const engine = JSON.parse(fs.readFileSync(new URL("../../workflows/Research Scoring Engine.json", import.meta.url), "utf8"));
Object.assign(engine, { id: ENGINE_TEST_ID, name: "Research Scoring Engine - E2E HTTP Check" });
workflow.nodes.find(node => node.name === "Score via Research Scoring Engine").parameters.workflowId.value = ENGINE_TEST_ID;
// CLI executions cannot use the Data Table module; check the prepared records instead of saving them.
workflow.nodes = workflow.nodes.filter(node => node.name !== "Save Results");
delete workflow.connections["Prepare Result Record"];
const failureWriter = workflow.nodes.find(node => node.name === "Persist Failure Status");
// The real upsert outputs only the saved table columns, so the stub must too.
const savedColumns = JSON.stringify(Object.keys(failureWriter.parameters.columns.value));
Object.assign(failureWriter, {
  type: "n8n-nodes-base.code",
  typeVersion: 2,
  parameters: { mode: "runOnceForAllItems", jsCode: `return $input.all().map(item => ({ json: Object.fromEntries(${savedColumns}.map(key => [key, item.json[key] ?? null])) }));` },
});

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lab-e2e-"));
fs.writeFileSync(path.join(temp, "server.cjs"), fixtureServer);
fs.writeFileSync(path.join(temp, "workflow.json"), JSON.stringify(workflow));
fs.writeFileSync(path.join(temp, "engine.json"), JSON.stringify(engine));

try {
  run(["cp", path.join(temp, "server.cjs"), `${CONTAINER}:${FIXTURE}`]);
  run(["cp", path.join(temp, "workflow.json"), `${CONTAINER}:${TEST_WORKFLOW}`]);
  run(["cp", path.join(temp, "engine.json"), `${CONTAINER}:/tmp/lab-e2e-engine.json`]);
  run(["exec", "-d", CONTAINER, "node", FIXTURE]);
  run(["exec", CONTAINER, "n8n", "import:workflow", "--input=/tmp/lab-e2e-engine.json"]);
  run(["exec", CONTAINER, "n8n", "publish:workflow", `--id=${ENGINE_TEST_ID}`]);
  run(["exec", CONTAINER, "n8n", "import:workflow", `--input=${TEST_WORKFLOW}`]);

  const started = Date.now();
  // The running server already owns the default task broker port.
  const output = run(["exec", "-e", "N8N_RUNNERS_BROKER_PORT=5690", CONTAINER, "n8n", "execute", `--id=${TEST_ID}`, "--rawOutput"]);
  const elapsed = Math.round((Date.now() - started) / 1000);
  const hits = JSON.parse(inContainer(`fetch("${base}/__hits").then(r => r.text()).then(console.log)`));

  const execution = JSON.parse(output.slice(output.indexOf("{")));
  const runData = execution.data?.resultData?.runData ?? execution.resultData?.runData ?? execution.runData;
  assert.ok(runData, "Execution output has no runData");
  const scoreRuns = runData["Rank Research Relevance"];
  assert.ok(scoreRuns?.length, "Rank Research Relevance did not run (scoring engine call failed?)");
  const results = scoreRuns.at(-1).data.main[0].map(item => item.json);
  const records = [
    ...(runData["Prepare Result Record"]?.at(-1)?.data?.main?.[0]?.map(item => item.json) ?? []),
    ...(runData["Mark Fetch Failed"] ?? []).flatMap(run => run.data?.main?.[0] ?? []).map(item => item.json),
  ];
  const fetchErrors = (runData["Fetch Article HTML"] ?? []).flatMap(run => run.data?.main?.[0] ?? [])
    .filter(item => item.json.error).map(item => item.json.error);
  if (process.env.E2E_DEBUG) console.log("Fetch error items:", JSON.stringify(fetchErrors, null, 2).slice(0, 4000));
  console.log("Raw HTTP error shapes:");
  console.table(fetchErrors.map(error => ({ status: error.status, statusCode: error.statusCode, responseStatus: error.response?.statusCode, code: error.code, message: String(error.message).slice(0, 40) })));

  const failedItems = (runData["Check HTTP Fetch Result"] ?? []).flatMap(run => run.data?.main?.[1] ?? []).map(item => item.json);
  const report = cases.map(expected => {
    const actual = [...results, ...failedItems].find(item => item.url === urlOf(expected)) ?? {};
    const record = records.find(item => item.url === urlOf(expected)) ?? {};
    return {
      route: expected.route,
      requests: hits[expected.route] ?? 0,
      httpStatusCode: actual.httpStatusCode,
      fetch_status: record.fetch_status,
      http_status_code: record.http_status_code,
      content_extracted: actual.content_extracted,
      request_error: record.request_error?.slice(0, 40),
      branch: expected.branch ? "success" : "failure",
    };
  });
  console.table(report);
  console.log(`Execution time: ${elapsed}s`);

  assert.equal(results.length, cases.filter(expected => expected.branch).length, "Only successful HTTP responses must reach scoring");
  for (const expected of cases) {
    const actual = [...results, ...failedItems].find(item => item.url === urlOf(expected));
    const label = expected.route;
    let expectedSource;
    let expectedFetchStatus;
    let expectedEnrichmentStatus = "fetch_failed";
    if (expected.branch) {
      expectedSource = expected.content ? "full_content" : "rss_title_summary";
      expectedFetchStatus = "success";
      expectedEnrichmentStatus = expected.content ? "completed" : "extraction_failed";
    } else {
      expectedSource = undefined;
      expectedFetchStatus = expected.status === null ? "transport_error" : "http_error";
    }
    assert.ok(actual, `${label}: missing from output`);
    assert.equal(actual.httpFetchSucceeded, expected.ok, `${label}: httpFetchSucceeded`);
    assert.equal(actual.httpStatusCode, expected.status, `${label}: httpStatusCode`);
    assert.equal(actual.relevance_source, expectedSource, `${label}: relevance_source`);
    assert.equal(actual.requestError === null, expected.ok, `${label}: requestError`);
    assert.equal(hits[label] ?? 0, expected.hits, `${label}: request count (retry behavior)`);
    const record = records.find(item => item.url === urlOf(expected));
    assert.ok(record, `${label}: no result record prepared`);
    assert.equal(record.content_extracted, expected.branch ? expected.content : false, `${label}: content_extracted`);
    assert.equal(record.http_status_code, expected.status, `${label}: record http_status_code`);
    assert.equal(record.fetch_status, expectedFetchStatus, `${label}: record fetch_status`);
    assert.equal(record.http_fetch_succeeded, expected.ok, `${label}: http_fetch_succeeded`);
    assert.equal(record.request_error === null, expected.branch, `${label}: record request_error`);
    if (expected.status !== null && !expected.ok) assert.equal(record.request_error, `HTTP ${expected.status}`, `${label}: short request_error`);
    assert.equal(record.relevance_score, expected.branch ? actual.relevance_score : null, `${label}: record relevance_score`);
    assert.equal(record.enrichment_status, expectedEnrichmentStatus, `${label}: enrichment_status`);
    assert.equal(record.last_error == null, expected.branch && expected.content, `${label}: last_error`);
    assert.ok(!Number.isNaN(Date.parse(record.last_attempt_at)), `${label}: last_attempt_at`);
    // First attempt for every fixture: only a completed enrichment sets last_enriched_at.
    assert.equal(record.last_enriched_at, expectedEnrichmentStatus === "completed" ? record.last_attempt_at : null, `${label}: last_enriched_at`);
    assert.equal(record.attempt_count, 1, `${label}: attempt_count`);
    assert.equal(record.profile_version, "enterprise-technology@1", `${label}: record profile_version`);
  }
  console.log("PASS: HTTP reliability end-to-end check");
} finally {
  try { inContainer(`fetch("${base}/__shutdown").catch(() => {})`); } catch {}
  fs.rmSync(temp, { recursive: true, force: true });
}
