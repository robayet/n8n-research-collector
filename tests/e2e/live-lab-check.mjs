// Live check: executes the saved lab in the local n8n container and validates its real output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const CONTAINER = process.env.N8N_CONTAINER ?? "n8n";
const WORKFLOW_ID = process.env.LAB_WORKFLOW_ID ?? "fvc845BgNwHlSIgN";
const CHECK_ID = "labLiveCheck0001";
const CHECK_FILE = "/tmp/lab-live-check.json";
const MIN_FETCH_RATE = Number(process.env.MIN_FETCH_RATE ?? 0.5);
const STRICT = process.env.STRICT === "1";

const podman = (args, input) => {
  const result = spawnSync("podman", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input });
  if (result.status !== 0) throw new Error(`podman ${args.slice(0, 4).join(" ")} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
};
const parseJson = (text, opener) => JSON.parse(text.slice(text.indexOf(opener)));

const failures = [];
const warnings = [];
const check = (condition, message) => { if (!condition) failures.push(message); };

// 1. Deployed workflow must match the local file.
const exported = parseJson(podman(["exec", CONTAINER, "n8n", "export:workflow", `--id=${WORKFLOW_ID}`]), "[");
const saved = Array.isArray(exported) ? exported[0] : exported;
const local = JSON.parse(fs.readFileSync(new URL("../../workflows/Research Article Enrichment - Lab.json", import.meta.url), "utf8"));
check(saved.active === false, "Saved lab is active; expected inactive");
// The n8n editor drops default-valued parameters on save, so compare both sides with defaults stripped.
const stripDefaults = JSON.parse(podman(["exec", "-i", CONTAINER, "node", "-"], `
const { createRequire } = require("node:module");
const load = createRequire("/usr/local/lib/node_modules/n8n/package.json");
const { NodeHelpers } = load("n8n-workflow");
const basePkg = load.resolve("n8n-nodes-base/package.json");
const files = require(basePkg).n8n.nodes;
const input = ${JSON.stringify({ local: local.nodes, saved: saved.nodes })};
const describe = node => {
  const className = node.type.split(".")[1].replace(/^./, c => c.toUpperCase());
  const file = files.find(f => f.endsWith("/" + className + ".node.js"));
  if (!file) return null;
  const NodeClass = createRequire(basePkg)("./" + file)[className];
  if (typeof NodeClass !== "function") return null;
  const instance = new NodeClass();
  return instance.nodeVersions ? instance.nodeVersions[node.typeVersion]?.description : instance.description;
};
const strip = nodes => Object.fromEntries(nodes.map(node => {
  const description = describe(node);
  const parameters = description ? NodeHelpers.getNodeParameters(description.properties, node.parameters, false, false, node, description) : node.parameters;
  return [node.name, { parameters, settings: [node.retryOnFail, node.maxTries, node.waitBetweenTries, node.onError] }];
}));
console.log(JSON.stringify({ local: strip(input.local), saved: strip(input.saved) }));
`));
try {
  assert.deepEqual(saved.connections, local.connections, "connections");
  for (const node of local.nodes) assert.deepEqual(stripDefaults.saved[node.name], stripDefaults.local[node.name], node.name);
} catch (error) {
  failures.push(`Saved workflow differs from local file (${error.message.split("\n")[0]}); push before checking`);
}

// 2. CLI executions cannot use the Data Table module, so read the same rows read-only and inline them.
const readTable = (by, value, limit) => JSON.parse(podman(["exec", "-i", CONTAINER, "node", "-"], `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/node/.n8n/database.sqlite", { readOnly: true });
const table = db.prepare("select id from data_table where ${by} = ?").get(${JSON.stringify(value)});
if (!table) { console.log("null"); process.exit(0); }
console.log(JSON.stringify(db.prepare('select * from "data_table_user_' + table.id + '" order by id${limit ? ` limit ${limit}` : ""}').all()));
`));
const inline = (node, rows) => Object.assign(node, { type: "n8n-nodes-base.code", typeVersion: 2, executeOnce: undefined, alwaysOutputData: undefined,
  parameters: { jsCode: `return ${JSON.stringify(rows.length ? rows : [{}])}.map(json => ({ json }));` } });
const reader = saved.nodes.find(node => node.name === "Read Sample Rows");
const articles = readTable("id", reader.parameters.dataTableId.value, reader.parameters.returnAll ? 0 : Number(reader.parameters.limit ?? 50));
assert.ok(articles, "Articles table not found");
inline(reader, articles);
const enrichmentReader = saved.nodes.find(node => node.name === "Read Enrichment Records");
const enrichment = readTable("name", enrichmentReader.parameters.dataTableId.value, 0);
if (!enrichment) failures.push(`Data Table "${enrichmentReader.parameters.dataTableId.value}" does not exist; run scripts/create-enrichment-table.mjs`);
inline(enrichmentReader, enrichment ?? []);
console.log(`Inputs: ${articles.length} articles, ${enrichment?.length ?? 0} enrichment records`);
const copy = { ...saved, id: CHECK_ID, name: "Research Article Enrichment - Live Check", active: false };
// CLI executions cannot use the Data Table module; check the prepared records instead of saving them.
copy.nodes = saved.nodes.filter(node => node.name !== "Save Results");
const failureWriter = copy.nodes.find(node => node.name === "Persist Failure Status");
// The real upsert outputs only the saved table columns, so the stub must too.
const savedColumns = JSON.stringify(Object.keys(failureWriter.parameters.columns.value));
Object.assign(failureWriter, {
  type: "n8n-nodes-base.code",
  typeVersion: 2,
  parameters: { mode: "runOnceForAllItems", jsCode: `return $input.all().map(item => ({ json: Object.fromEntries(${savedColumns}.map(key => [key, item.json[key] ?? null])) }));` },
});
copy.connections = { ...saved.connections };
delete copy.connections["Prepare Result Record"];
// CLI runs call sub-workflows in production mode: use a published copy of the deployed engine, not the engine itself.
const engineCall = copy.nodes.find(node => node.name === "Score via Research Scoring Engine");
const exportedEngine = parseJson(podman(["exec", CONTAINER, "n8n", "export:workflow", `--id=${engineCall.parameters.workflowId.value}`]), "[");
const engineCopy = { ...(Array.isArray(exportedEngine) ? exportedEngine[0] : exportedEngine), id: "labLiveScoreEng1", name: "Research Scoring Engine - Live Check", active: false };
podman(["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/lab-live-engine.json"], JSON.stringify(engineCopy));
podman(["exec", CONTAINER, "n8n", "import:workflow", "--input=/tmp/lab-live-engine.json"]);
podman(["exec", CONTAINER, "n8n", "publish:workflow", `--id=${engineCopy.id}`]);
engineCall.parameters = { ...engineCall.parameters, workflowId: { ...engineCall.parameters.workflowId, value: engineCopy.id } };
podman(["exec", "-i", CONTAINER, "sh", "-c", `cat > ${CHECK_FILE}`], JSON.stringify(copy));
podman(["exec", CONTAINER, "n8n", "import:workflow", `--input=${CHECK_FILE}`]);

// 3. Execute the copy; the running server already owns the default task broker port.
// CLI stdout truncates large runs (fetched HTML), so read the stored execution instead.
const readLatest = `
const { DatabaseSync } = require("node:sqlite");
const { createRequire } = require("node:module");
const load = createRequire("/usr/local/lib/node_modules/n8n/package.json");
const flatted = createRequire(load.resolve("n8n-workflow"))("flatted");
const db = new DatabaseSync("/home/node/.n8n/database.sqlite", { readOnly: true });
const row = db.prepare("select e.id, e.status, d.data from execution_entity e join execution_data d on d.executionId = e.id where e.workflowId = '${CHECK_ID}' order by e.id desc limit 1").get();
if (!row) { console.log("null"); process.exit(0); }
const resultData = flatted.parse(row.data).resultData;
const fields = ["url", "fetchStatus", "httpStatusCode", "httpFetchSucceeded", "requestError", "content_extracted", "articleTextLength", "enrichment_status", "last_error", "last_attempt_at", "last_enriched_at", "attempt_count", "relevance_score", "relevance_source", "relevance_rank", "relevance_status"];
const items = resultData.runData["Rank Research Relevance"]?.at(-1)?.data?.main?.[0] ?? [];
const failures = (resultData.runData["Check HTTP Fetch Result"] ?? []).flatMap(run => run.data?.main?.[1] ?? []).map(item => item.json);
const failureRecords = (resultData.runData["Mark Fetch Failed"] ?? []).flatMap(run => run.data?.main?.[0] ?? []).map(item => item.json);
const records = [...(resultData.runData["Prepare Result Record"]?.at(-1)?.data?.main?.[0]?.map(item => item.json) ?? []), ...failureRecords];
console.log(JSON.stringify({ id: Number(row.id), status: row.status, error: resultData.error?.message ?? null, records,
  failures: failures.map(json => Object.fromEntries(fields.map(key => [key, json[key] ?? null]))),
  results: items.map(({ json }) => Object.fromEntries(fields.map(key => [key, json[key] ?? null]))) }));
`;
const latest = () => JSON.parse(podman(["exec", "-i", CONTAINER, "node", "-"], readLatest));
const previousId = latest()?.id ?? 0;
const started = Date.now();
spawnSync("podman", ["exec", "-e", "N8N_RUNNERS_BROKER_PORT=5690", CONTAINER, "n8n", "execute", `--id=${CHECK_ID}`], { stdio: "ignore" });
const seconds = Math.round((Date.now() - started) / 1000);
const execution = latest();
assert.ok(execution && execution.id > previousId, "No new execution was stored; is the n8n container running?");
if (execution.status !== "success") failures.push(`Execution status: ${execution.status}`);
if (execution.error) failures.push(`Execution error: ${execution.error}`);
const results = execution.results;
const failedResults = execution.failures;

// 4. Structural invariants that must hold for any real data.
check(results.length + failedResults.length >= 5 && results.length + failedResults.length <= 10, `Expected 5-10 processed articles, got ${results.length + failedResults.length}`);
results.forEach((item, index) => {
  const label = `#${index + 1} ${item.url}`;
  const status = item.httpStatusCode;
  check(typeof item.httpFetchSucceeded === "boolean", `${label}: httpFetchSucceeded missing`);
  check(item.httpFetchSucceeded === (item.requestError === null && status >= 200 && status < 300), `${label}: fetch flags inconsistent`);
  check(!item.content_extracted || item.httpFetchSucceeded, `${label}: content extracted from a failed fetch`);
  check(item.relevance_source === (item.content_extracted ? "full_content" : "rss_title_summary") || item.relevance_source === "none", `${label}: relevance_source inconsistent`);
  check(item.enrichment_status === (item.content_extracted ? "completed" : "extraction_failed"), `${label}: enrichment_status inconsistent with extraction`);
  check(Number.isInteger(item.relevance_score) && item.relevance_score >= 0 && item.relevance_score <= 100, `${label}: relevance_score out of range`);
  const expectedRank = item.relevance_status === "no_scoring_text" ? null : results.slice(0, index + 1).filter(other => other.relevance_status !== "no_scoring_text").length;
  check(item.relevance_rank === expectedRank, `${label}: relevance_rank ${item.relevance_rank}, expected ${expectedRank}`);
  if (index > 0) check(results[index - 1].relevance_score >= item.relevance_score, `${label}: not sorted by score`);
  const record = execution.records.find(candidate => candidate.url === item.url);
  check(record, `${label}: no result record prepared`);
  if (record) {
    check(record.fetch_status === item.fetchStatus && record.relevance_score === (item.relevance_source === "none" ? null : item.relevance_score) && (record.request_error == null) === (item.requestError == null) && (record.request_error ?? "").length <= 200, `${label}: result record differs from scored output`);
    check(record.http_fetch_succeeded === item.httpFetchSucceeded && (record.last_error == null) === (item.enrichment_status === "completed") && !Number.isNaN(Date.parse(record.last_attempt_at ?? "")) && (item.enrichment_status !== "completed" || record.last_enriched_at === record.last_attempt_at), `${label}: persisted fetch metadata inconsistent`);
    check(Number.isInteger(record.attempt_count) && record.attempt_count >= 1 && /^.+@.+$/.test(record.profile_version ?? ""), `${label}: attempt_count or profile_version invalid`);
  }
  if (item.httpFetchSucceeded && !item.content_extracted) warnings.push(`${new URL(item.url).hostname}: page loaded but no article text extracted (selector?)`);
});
failedResults.forEach(item => {
  const label = `failed ${item.url}`;
  const record = execution.records.find(candidate => candidate.url === item.url);
  check(typeof item.httpFetchSucceeded === "boolean", `${label}: httpFetchSucceeded missing`);
  check(item.httpFetchSucceeded === (item.requestError === null && item.httpStatusCode >= 200 && item.httpStatusCode < 300), `${label}: fetch flags inconsistent`);
  check(!record?.content_extracted && record?.relevance_score == null && record?.relevance_source === "none" && record?.relevance_rank == null, `${label}: failure record should not contain a score or rank`);
  check(record, `${label}: no failure record prepared`);
  if (record) {
    check(["http_error", "transport_error"].includes(record.fetch_status), `${label}: invalid fetch_status ${record.fetch_status}`);
    check(record.enrichment_status === "fetch_failed" && record.http_fetch_succeeded === false && record.relevance_score == null && record.last_error != null, `${label}: failure record violates status contract`);
    check(Number.isInteger(record.attempt_count) && record.attempt_count >= 1 && !Number.isNaN(Date.parse(record.last_attempt_at ?? "")) && record.last_enriched_at !== record.last_attempt_at, `${label}: attempt_count, last_attempt_at or last_enriched_at invalid`);
  }
});

// 5. Quality thresholds for a live run.
const fetched = [...results, ...failedResults].filter(item => item.httpFetchSucceeded).length;
const extracted = results.filter(item => item.content_extracted).length;
const total = results.length + failedResults.length;
if (total) check(fetched / total >= MIN_FETCH_RATE, `Fetch success ${fetched}/${total} below ${MIN_FETCH_RATE * 100}%`);
if (STRICT) warnings.forEach(warning => failures.push(warning));

console.table([...results, ...failedResults].map(item => ({
  rank: item.relevance_rank,
  host: item.url ? new URL(item.url).hostname : "?",
  status: item.httpStatusCode,
  fetched: item.httpFetchSucceeded,
  extracted: item.content_extracted,
  textLength: item.articleTextLength,
  score: item.relevance_score,
  source: item.relevance_source,
  error: item.requestError?.slice(0, 40) ?? null,
})));
console.log(`Execution: ${seconds}s | fetched ${fetched}/${total} | extracted ${extracted}/${results.length} scored`);
for (const warning of new Set(warnings)) console.warn(`WARN ${warning}`);
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("PASS: live lab check");
