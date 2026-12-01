// Read-only check of results saved by a real lab run into the research_enrichment Data Table.
import { spawnSync } from "node:child_process";

const CONTAINER = process.env.N8N_CONTAINER ?? "n8n";
const ENRICHMENT_TABLE = process.env.ENRICHMENT_TABLE ?? "research_enrichment";
const ARTICLES_TABLE = process.env.ARTICLES_TABLE ?? "research_articles";
const MAX_AGE_MINUTES = Number(process.env.MAX_AGE_MINUTES ?? 60);
const LAB_WORKFLOW_ID = process.env.LAB_WORKFLOW_ID ?? "fvc845BgNwHlSIgN";
const STATUSES = new Set(["success", "http_error", "transport_error"]);
// title and source are shared with research_articles, so they are not result-only columns.
const RESULT_COLUMNS = ["baseline_score", "score_reasons", "content_extracted", "enrichment_status", "http_status_code", "last_error", "attempt_count", "last_attempt_at", "last_enriched_at", "relevance_score", "technical_depth", "novelty", "llm_summary", "key_insights", "model", "prompt_version", "fetch_status", "request_error", "http_fetch_succeeded", "profile_version", "relevance_source", "relevance_rank", "relevance_reasons", "relevance_algorithm"];

const query = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/node/.n8n/database.sqlite", { readOnly: true });
const table = name => db.prepare("select id from data_table where name = ?").get(name);
const enrichment = table(${JSON.stringify(ENRICHMENT_TABLE)});
const articles = table(${JSON.stringify(ARTICLES_TABLE)});
if (!enrichment || !articles) { console.log(JSON.stringify({ missing: !enrichment ? ${JSON.stringify(ENRICHMENT_TABLE)} : ${JSON.stringify(ARTICLES_TABLE)} })); process.exit(0); }
console.log(JSON.stringify({
  records: db.prepare('select * from "data_table_user_' + enrichment.id + '" order by id').all(),
  articleUrls: db.prepare('select url, source from "data_table_user_' + articles.id + '"').all(),
  articleColumns: db.prepare("select name from data_table_column where dataTableId = ?").all(articles.id).map(column => column.name),
  latestExecution: db.prepare("select id, startedAt, stoppedAt from execution_entity where workflowId = ? and stoppedAt is not null order by id desc limit 1").get(${JSON.stringify(LAB_WORKFLOW_ID)}) ?? null,
}));
`;
const result = spawnSync("podman", ["exec", "-i", CONTAINER, "node", "-"], { input: query, encoding: "utf8" });
if (result.status !== 0) {
  console.error(result.stderr || result.stdout);
  process.exit(1);
}
const data = JSON.parse(result.stdout);
if (data.missing) {
  console.error(`FAIL Data Table "${data.missing}" does not exist`);
  process.exit(1);
}
const { records, articleUrls, articleColumns, latestExecution } = data;
// n8n stores dates as UTC without a zone marker, e.g. "2026-10-31 13:56:00.123".
const parseUtc = value => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
const sourceByUrl = new Map(articleUrls.map(article => [article.url, article.source]));

const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };
check(records.length > 0, `"${ENRICHMENT_TABLE}" is empty; did the lab run in n8n after the push?`);
check(new Set(records.map(record => record.url)).size === records.length, "Duplicate urls found");
const written = RESULT_COLUMNS.filter(column => articleColumns.includes(column));
check(written.length === 0, `"${ARTICLES_TABLE}" has result columns (${written.join(", ")}); it must stay read-only`);

for (const record of records) {
  const label = `record ${record.id} ${record.url}`;
  check(sourceByUrl.has(record.url), `${label}: url not in ${ARTICLES_TABLE}`);
  // Rows not processed since last_attempt_at was added still hold the attempt time in last_enriched_at.
  const legacy = record.last_attempt_at == null;
  check(!Number.isNaN(parseUtc((legacy ? record.last_enriched_at : record.last_attempt_at) ?? "")), `${label}: invalid last_attempt_at`);
  if (!legacy) {
    if (record.enrichment_status === "completed") check(record.last_enriched_at === record.last_attempt_at, `${label}: completed row must have last_enriched_at = last_attempt_at`);
    else check(record.last_enriched_at == null || parseUtc(record.last_enriched_at) < parseUtc(record.last_attempt_at), `${label}: last_enriched_at must be empty or older than a failed last_attempt_at`);
  }
  check(STATUSES.has(record.fetch_status), `${label}: invalid fetch_status ${record.fetch_status}`);
  check((record.fetch_status === "success") === (record.request_error == null), `${label}: request_error does not match fetch_status`);
  check((record.fetch_status === "success") === (record.http_fetch_succeeded === 1 || record.http_fetch_succeeded === true), `${label}: http_fetch_succeeded does not match fetch_status`);
  check(Number.isInteger(record.attempt_count) && record.attempt_count >= 1, `${label}: invalid attempt_count`);
  check((record.request_error ?? "").length <= 200, `${label}: request_error longer than 200 characters`);
  check(record.relevance_source === "none" ? record.relevance_score == null : Number.isFinite(record.relevance_score) && record.relevance_score >= 0 && record.relevance_score <= 100, `${label}: relevance_score out of range (or not empty without scoring text)`);
  check(/^.+@.+$/.test(record.profile_version ?? ""), `${label}: invalid profile_version`);
}

check(latestExecution, `No finished execution of lab workflow ${LAB_WORKFLOW_ID}; set LAB_WORKFLOW_ID if it was imported under another id`);
// last_attempt_at is per article, so the latest run is every row attempted inside the latest lab execution.
const inLatestRun = record => latestExecution && record.last_attempt_at != null
  && parseUtc(record.last_attempt_at) >= parseUtc(latestExecution.startedAt) - 1000
  && parseUtc(record.last_attempt_at) <= parseUtc(latestExecution.stoppedAt) + 1000;
const latest = records.filter(inLatestRun);
if (latestExecution) {
  check(Date.now() - parseUtc(latestExecution.stoppedAt) <= MAX_AGE_MINUTES * 60_000, `Latest run is older than ${MAX_AGE_MINUTES} minutes`);
  check(latest.length >= 5 && latest.length <= 10, `Latest run saved ${latest.length} records; expected 5-10`);
  const ranks = latest.map(record => record.relevance_rank).filter(rank => rank != null).sort((left, right) => left - right);
  check(JSON.stringify(ranks) === JSON.stringify(ranks.map((_, index) => index + 1)), `Latest run ranks are not contiguous from 1: ${ranks.join(",")}`);
  check(latest.every(record => (record.relevance_rank == null) === (record.relevance_source === "none")), "Only records without scoring text may have an empty rank");
}
for (const record of latest) {
  const label = `latest ${record.id} ${record.url}`;
  const extracted = record.content_extracted === 1 || record.content_extracted === true;
  check([0, 1, true, false].includes(record.content_extracted), `${label}: content_extracted is not boolean`);
  check(!extracted || record.fetch_status === "success", `${label}: content extracted from a failed fetch`);
  check(record.relevance_source === (extracted ? "full_content" : "rss_title_summary") || record.relevance_source === "none", `${label}: relevance_source inconsistent`);
  check(typeof record.enrichment_status === "string" && record.enrichment_status.length > 0, `${label}: enrichment_status missing`);
  let expectedEnrichmentStatus = "fetch_failed";
  if (record.fetch_status === "success") expectedEnrichmentStatus = extracted ? "completed" : "extraction_failed";
  check(record.enrichment_status === expectedEnrichmentStatus, `${label}: enrichment_status inconsistent with fetch/extraction`);
  check((record.last_error == null) === (record.enrichment_status === "completed"), `${label}: last_error inconsistent with enrichment_status`);
  check(record.fetch_status !== "success" || Number.isInteger(record.baseline_score) && record.baseline_score >= 0 && record.baseline_score <= 10, `${label}: baseline_score out of range`);
  check(record.fetch_status === "success" || record.baseline_score == null && record.relevance_score == null, `${label}: failed fetch must not carry a score`);
  check(typeof record.relevance_algorithm === "string" && record.relevance_algorithm.length > 0, `${label}: relevance_algorithm missing`);
  check(record.source === sourceByUrl.get(record.url), `${label}: source differs from ${ARTICLES_TABLE}`);
  const status = record.http_status_code;
  let httpStatusMatches;
  if (record.fetch_status === "success") httpStatusMatches = status >= 200 && status < 300;
  else if (record.fetch_status === "http_error") httpStatusMatches = Number.isInteger(status) && (status < 200 || status >= 300);
  else httpStatusMatches = status == null;
  check(httpStatusMatches, `${label}: http_status_code ${status} does not match fetch_status ${record.fetch_status}`);
  check(record.fetch_status !== "http_error" || record.request_error === `HTTP ${status}`, `${label}: request_error does not match http_status_code`);
  let scoreReasons;
  try { scoreReasons = JSON.parse(record.score_reasons); } catch { scoreReasons = null; }
  check(Array.isArray(scoreReasons), `${label}: score_reasons is not a JSON array`);
  let insights;
  try { insights = JSON.parse(record.key_insights); } catch { insights = null; }
  check(Array.isArray(insights), `${label}: key_insights is not a JSON array`);
  check(typeof record.title === "string" && record.title.length > 0, `${label}: title missing`);
  let reasons;
  try { reasons = JSON.parse(record.relevance_reasons); } catch { reasons = null; }
  check(Array.isArray(reasons), `${label}: relevance_reasons is not a JSON array`);
  check(!Array.isArray(reasons) || (reasons.length > 0) === (record.relevance_score > 0), `${label}: relevance_reasons does not match relevance_score`);
}

console.table(latest.map(record => ({
  rank: record.relevance_rank,
  source: sourceByUrl.get(record.url) ?? "?",
  fetch_status: record.fetch_status,
  http: record.http_status_code,
  extracted: record.content_extracted,
  score: record.relevance_score,
  baseline: record.baseline_score,
  error: record.request_error?.slice(0, 20) ?? null,
})).sort((left, right) => (left.rank ?? 99) - (right.rank ?? 99)));
console.log(`Latest run (execution ${latestExecution?.id ?? "-"}, ${latestExecution?.startedAt ?? "-"}): ${latest.length} records | ${records.length}/${articleUrls.length} articles in ${ENRICHMENT_TABLE}`);
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("PASS: saved results verified");
