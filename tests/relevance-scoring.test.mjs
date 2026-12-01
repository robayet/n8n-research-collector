import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workflow = JSON.parse(fs.readFileSync(new URL("../workflows/Research Article Enrichment - Lab.json", import.meta.url), "utf8"));
const engine = JSON.parse(fs.readFileSync(new URL("../workflows/Research Scoring Engine.json", import.meta.url), "utf8"));
const getCode = name => workflow.nodes.find(node => node.name === name).parameters.jsCode;
const getEngineCode = name => engine.nodes.find(node => node.name === name).parameters.jsCode;
const configure = input => new Function("$input", getCode("Research Relevance Profile"))({ first: () => ({ json: input }) })[0].json.relevance_profile;
const defaultProfile = configure({});
const article = (overrides = {}) => ({
  url: "https://example.org/article",
  title: "Research notes",
  summary: "",
  articleText: "",
  content_extracted: false,
  baseline_score: 2,
  ...overrides,
});
const runCode = (code, items) => new Function("$input", code)({ all: () => items });
// Mirrors the lab's Execute Sub-workflow mappings, so the engine sees exactly what the lab sends.
const toEngineInput = (json, profile) => ({
  url: json.url, title: json.title ?? "", summary: json.summary ?? "", articleText: json.articleText ?? "",
  content_extracted: json.content_extracted === true, relevance_profile: profile, metadata: json,
});
const callEngine = (articles, profile = defaultProfile) => ["Validate Input", "Score Research Relevance", "Return Structured Result"]
  .reduce((items, name) => runCode(getEngineCode(name), items), articles.map(json => ({ json: toEngineInput(json, profile) })));
const score = (articles, profile = defaultProfile) => runCode(getCode("Rank Research Relevance"), callEngine(articles, profile));

const runSelect = (rows, records = [{}], retryUrls = null) => new Function("$", getCode("Select 5-10 Valid Articles"))(name => {
  const data = { "Read Sample Rows": rows, "Read Enrichment Records": records, "Research Relevance Profile": [{ retry_urls: retryUrls }] }[name];
  assert.ok(data, `Unexpected node reference: ${name}`);
  return { all: () => data.map(json => ({ json })), first: () => ({ json: data[0] }) };
});

test("enrichment table references are portable and both writers upsert by URL", () => {
  const reader = workflow.nodes.find(node => node.name === "Read Sample Rows");
  assert.deepEqual(reader.parameters.dataTableId, { __rl: true, value: "research_articles", mode: "name" });
  for (const name of ["Read Enrichment Records", "Save Results", "Persist Failure Status"]) {
    const node = workflow.nodes.find(node => node.name === name);
    assert.deepEqual(node.parameters.dataTableId, { __rl: true, value: "research_enrichment", mode: "name" });
    if (name !== "Read Enrichment Records") {
      assert.equal(node.parameters.operation, "upsert");
      assert.equal(node.parameters.matchType, "allConditions");
      assert.deepEqual(node.parameters.filters.conditions, [{ keyName: "url", keyValue: "={{ $json.url }}" }]);
    }
  }
});

test("selection prefers never-enriched, then least recently enriched articles", () => {
  const select = (rows, records) => runSelect(rows, records).map(item => item.json.url);
  const url = n => `https://example.org/${n}`;
  const rows = [1, 2, 3, 4, 5, 6, 7].map(n => ({ url: url(n), title: `T${n}` }));
  assert.deepEqual(select(rows), [1, 2, 3, 4, 5, 6, 7].map(url), "empty enrichment table keeps table order");
  const records = [
    { url: url(1), last_enriched_at: "2026-10-31T10:00:00Z", attempt_count: 2 },
    { url: url(3), last_enriched_at: "2026-10-30T10:00:00Z", attempt_count: 1 },
    { url: "https://example.org/deleted", last_enriched_at: "2026-10-01T00:00:00Z", attempt_count: 4 },
  ];
  assert.deepEqual(select(rows, records), [2, 4, 5, 6, 7, 3, 1].map(url));
  const attempted = [
    { url: url(1), last_attempt_at: "2026-10-29T10:00:00Z", last_enriched_at: "2026-10-29T10:00:00Z", enrichment_status: "completed" },
    { url: url(3), last_attempt_at: "2026-10-31T10:00:00Z", last_enriched_at: null, enrichment_status: "fetch_failed" },
  ];
  assert.deepEqual(select(rows, attempted), [2, 4, 5, 6, 7, 1, 3].map(url), "a recent failed attempt is not re-prioritised by its empty last_enriched_at");
  const previous = Object.fromEntries(runSelect(rows, [
    ...attempted,
    { url: url(2), last_enriched_at: "2026-10-01T00:00:00Z", enrichment_status: "fetch_failed" },
    { url: url(4), last_enriched_at: "2026-10-02T00:00:00Z", enrichment_status: "completed" },
  ]).map(item => [item.json.url, item.json.previous_last_enriched_at]));
  assert.equal(previous[url(1)], "2026-10-29T10:00:00Z");
  assert.equal(previous[url(3)], null);
  assert.equal(previous[url(2)], null, "legacy failed rows stored the attempt time, not a success time");
  assert.equal(previous[url(4)], "2026-10-02T00:00:00Z");
  assert.equal(previous[url(5)], null);
  const selectedItems = runSelect(rows, records);
  assert.equal(selectedItems.find(item => item.json.url === url(1)).json.attempt_count, 3);
  assert.equal(selectedItems.find(item => item.json.url === url(3)).json.attempt_count, 2);
  assert.equal(selectedItems.find(item => item.json.url === url(2)).json.attempt_count, 1);
  const twelve = Array.from({ length: 12 }, (_, i) => ({ url: url(i + 1) }));
  const done = [[1, "2026-10-28"], [2, "2026-10-29"], [3, "2026-10-30"]].map(([n, day]) => ({ url: url(n), last_enriched_at: `${day}T00:00:00Z` }));
  assert.deepEqual(select(twelve, done), [4, 5, 6, 7, 8, 9, 10, 11, 12, 1].map(url));
  assert.throws(() => select(rows.slice(0, 4)), /at least 5 are required/);
  const padded = [" https://example.org/1 ", "https://example.org/1", "\thttps://example.org/2\n", url(3), url(4), url(5), url(6), "not a url"].map(value => ({ url: value }));
  assert.deepEqual(select(padded, [{ url: " https://example.org/2 ", last_enriched_at: "2026-10-30T00:00:00Z" }]), [1, 3, 4, 5, 6, 2].map(url), "urls are trimmed, deduplicated and matched to trimmed enrichment urls");
});

test("retry mode selects only the requested URLs, even fewer than five", () => {
  const url = n => `https://example.org/${n}`;
  const rows = [1, 2, 3, 4, 5, 6].map(n => ({ url: url(n), title: `T${n}` }));
  const records = [{ url: url(3), last_enriched_at: "2026-11-04T00:00:00Z", attempt_count: 2 }];
  const selected = runSelect(rows, records, [` ${url(3)} `, "https://example.org/removed"]);
  assert.deepEqual(selected.map(item => item.json.url), [url(3)]);
  assert.equal(selected[0].json.attempt_count, 3);
  assert.deepEqual(runSelect(rows, records, []), []);
  const profileOutput = new Function("$input", getCode("Research Relevance Profile"))({ first: () => ({ json: { retry_urls: [url(3), 7] } }) })[0].json;
  assert.deepEqual(profileOutput.retry_urls, [url(3)]);
  assert.equal(new Function("$input", getCode("Research Relevance Profile"))({ first: () => ({ json: {} }) })[0].json.retry_urls, null);
});

test("retry workflow retries transient fetch failures only", () => {
  const retry = JSON.parse(fs.readFileSync(new URL("../workflows/Research Enrichment - Manual Retry.json", import.meta.url), "utf8"));
  const retryNode = name => retry.nodes.find(node => node.name === name);
  const next = name => retry.connections[name].main[0][0].node;
  assert.equal(next("When clicking Execute workflow"), "Get Failed Enrichments");
  assert.equal(next("Get Failed Enrichments"), "Select Retry Candidates");
  assert.equal(next("Select Retry Candidates"), "Execute Enrichment");
  const getFailed = retryNode("Get Failed Enrichments").parameters;
  assert.equal(getFailed.operation, "get");
  assert.deepEqual(getFailed.dataTableId, { __rl: true, value: "research_enrichment", mode: "name" });
  assert.deepEqual(getFailed.filters.conditions, [{ keyName: "enrichment_status", condition: "eq", keyValue: "fetch_failed" }]);
  assert.equal(retryNode("Execute Enrichment").parameters.workflowId.value, "fvc845BgNwHlSIgN");
  const select = rows => new Function("$input", retryNode("Select Retry Candidates").parameters.jsCode)({ all: () => rows.map(json => ({ json })) });
  const output = select([
    { url: "https://example.org/503", enrichment_status: "fetch_failed", fetch_status: "http_error", http_status_code: 503, attempt_count: 1, last_attempt_at: "2026-11-04T02:00:00Z", last_enriched_at: null },
    { url: "https://example.org/timeout", enrichment_status: "fetch_failed", fetch_status: "transport_error", http_status_code: null, attempt_count: 2, last_enriched_at: "2026-11-04T01:00:00Z" },
    { url: "https://example.org/403", enrichment_status: "fetch_failed", fetch_status: "http_error", http_status_code: 403, attempt_count: 1 },
    { url: "https://example.org/exhausted", enrichment_status: "fetch_failed", fetch_status: "http_error", http_status_code: 429, attempt_count: 5 },
    { url: "https://example.org/done", enrichment_status: "completed", fetch_status: "success", http_status_code: 200, attempt_count: 1 },
  ]);
  assert.equal(output.length, 1);
  assert.deepEqual(output[0].json.retry_urls, ["https://example.org/timeout", "https://example.org/503"]);
  assert.deepEqual(output[0].json.skipped.map(entry => entry.url), ["https://example.org/403", "https://example.org/exhausted"]);
  assert.deepEqual(select([{}]), [], "an empty table read must not trigger the lab");
});

test("result records carry the persisted enrichment fields and Save Results maps all of them", () => {
  const prepare = new Function("$", "$input", getCode("Prepare Result Record"));
  const scoredFields = { title: "T", source: "aws.amazon.com", enrichment_status: "completed", baseline_score: 6, relevance_source: "full_content", relevance_rank: 1, relevance_algorithm: "strongest-topic-v1" };
  const attemptedAt = "2026-11-04T00:00:00.000Z";
  const previousSuccess = "2026-11-01T00:00:00.000Z";
  const scored = [
    { url: "https://example.org/a", fetchStatus: "success", httpFetchSucceeded: true, httpStatusCode: 200, requestError: null, last_error: null, attempt_count: 1, last_attempt_at: attemptedAt, last_enriched_at: attemptedAt, score_reasons: ["+2 architecture"], relevance_score: 80, articleText: "large", content_extracted: true, relevance_reasons: [{ topic_id: "architecture", score: 80, evidence: [] }], ...scoredFields },
    { url: "https://example.org/b", fetchStatus: "success", httpFetchSucceeded: true, httpStatusCode: 200, requestError: null, last_error: "No useful article text could be extracted", attempt_count: 3, last_attempt_at: attemptedAt, last_enriched_at: previousSuccess, enrichment_status: "extraction_failed", relevance_score: 25, content_extracted: false, relevance_source: "rss_title_summary" },
    { url: "https://example.org/c", fetchStatus: "success", httpFetchSucceeded: true, httpStatusCode: 200, requestError: null, last_error: "No useful article text could be extracted", attempt_count: 1, last_attempt_at: attemptedAt, last_enriched_at: null, relevance_score: null, content_extracted: false, enrichment_status: "extraction_failed", relevance_source: "none", relevance_rank: null },
  ];
  const records = prepare(
    name => { assert.equal(name, "Research Relevance Profile"); return { first: () => ({ json: { relevance_profile: defaultProfile, enriched_at: "2026-11-04T00:00:00.000Z" } }) }; },
    { all: () => scored.map(json => ({ json })) },
  );
  const fields = ["url", "title", "source", "baseline_score", "score_reasons", "content_extracted", "enrichment_status", "http_status_code", "last_error", "attempt_count", "last_attempt_at", "last_enriched_at", "relevance_score", "technical_depth", "novelty", "llm_summary", "key_insights", "model", "prompt_version", "fetch_status", "request_error", "http_fetch_succeeded", "profile_version", "relevance_source", "relevance_rank", "relevance_reasons", "relevance_algorithm"];
  assert.deepEqual(records.map(record => Object.keys(record.json)), Array(3).fill(fields));
  assert.equal("articleText" in records[0].json, false, "article text must not be persisted");
  assert.deepEqual(JSON.parse(records[0].json.relevance_reasons), scored[0].relevance_reasons);
  assert.equal(records[1].json.relevance_reasons, "[]");
  assert.equal(records[0].json.content_extracted, true);
  assert.equal(records[2].json.content_extracted, false);
  for (const [key, value] of Object.entries(scoredFields)) assert.equal(records[0].json[key], value, key);
  assert.deepEqual(records.map(record => record.pairedItem.item), [0, 1, 2]);
  assert.deepEqual(records.map(record => record.json.last_attempt_at), Array(3).fill(attemptedAt));
  assert.deepEqual(records.map(record => record.json.last_enriched_at), [attemptedAt, previousSuccess, null], "last_enriched_at is the last completed enrichment, not the attempt");
  assert.ok(!Number.isNaN(Date.parse(records[0].json.last_enriched_at)));
  assert.deepEqual(JSON.parse(records[0].json.score_reasons), scored[0].score_reasons);
  assert.deepEqual(JSON.parse(records[0].json.key_insights), []);
  assert.deepEqual(records.map(record => record.json.attempt_count), [1, 3, 1]);
  assert.equal(records[0].json.profile_version, "enterprise-technology@1");
  assert.equal(records[1].json.fetch_status, "success");
  assert.equal(records[1].json.enrichment_status, "extraction_failed");
  assert.equal(records[1].json.last_error, "No useful article text could be extracted");
  assert.equal(records[2].json.fetch_status, "success");
  assert.equal(records[2].json.relevance_score, null);
  assert.deepEqual(records.map(record => record.json.http_status_code), [200, 200, 200]);
  assert.deepEqual(records.map(record => record.json.http_fetch_succeeded), [true, true, true]);
  const noText = prepare(
    () => ({ first: () => ({ json: { relevance_profile: defaultProfile, enriched_at: "2026-11-04T00:00:00.000Z" } }) }),
    { all: () => [{ json: { url: "https://example.org/d", fetchStatus: "success", httpFetchSucceeded: true, requestError: null, httpStatusCode: 200, last_error: "No useful article text could be extracted", attempt_count: 1, last_enriched_at: attemptedAt, relevance_score: 0, relevance_source: "none", relevance_rank: null, enrichment_status: "extraction_failed" } }] },
  )[0].json;
  assert.equal(noText.relevance_score, null, "no-text articles must not look like a valid low score");
  assert.equal(noText.relevance_rank, null);
  assert.equal(noText.relevance_reasons, "[]");
  const save = workflow.nodes.find(node => node.name === "Save Results");
  assert.equal(save.parameters.resource, "row");
  assert.equal(save.parameters.operation, "upsert");
  assert.deepEqual(save.parameters.dataTableId, { __rl: true, value: "research_enrichment", mode: "name" });
  assert.deepEqual(save.parameters.filters.conditions, [{ keyName: "url", keyValue: "={{ $json.url }}" }]);
  assert.deepEqual(Object.keys(save.parameters.columns.value).sort(), [...fields].sort());
  assert.deepEqual(save.parameters.columns.schema.map(column => column.id).sort(), [...fields].sort());
  for (const field of fields) assert.equal(save.parameters.columns.value[field], `={{ $json.${field} }}`, field);
  const reader = workflow.nodes.find(node => node.name === "Read Sample Rows");
  assert.equal(reader.parameters.dataTableId.value, "research_articles");
  assert.equal(reader.parameters.operation, "get");
  assert.equal(reader.parameters.returnAll, true);
  const enrichmentReader = workflow.nodes.find(node => node.name === "Read Enrichment Records");
  assert.equal(enrichmentReader.parameters.operation, "get");
  assert.equal(enrichmentReader.parameters.dataTableId.value, "research_enrichment");
  assert.equal(enrichmentReader.executeOnce, true);
  assert.equal(enrichmentReader.alwaysOutputData, true);
  const writers = workflow.nodes.filter(node => node.type === "n8n-nodes-base.dataTable" && node.parameters.operation !== "get");
  assert.deepEqual(writers.map(node => node.name), ["Save Results", "Persist Failure Status"]);
  const failureWriter = workflow.nodes.find(node => node.name === "Persist Failure Status");
  assert.equal(failureWriter.parameters.resource, "row");
  assert.equal(failureWriter.parameters.operation, "upsert");
  assert.deepEqual(failureWriter.parameters.dataTableId, { __rl: true, value: "research_enrichment", mode: "name" });
  assert.deepEqual(failureWriter.parameters.filters.conditions, [{ keyName: "url", keyValue: "={{ $json.url }}" }]);
  assert.deepEqual(Object.keys(failureWriter.parameters.columns.value).sort(), [...fields].sort());
  assert.deepEqual(failureWriter.parameters.columns.schema.map(column => column.id).sort(), [...fields].sort());
  for (const field of fields) assert.equal(failureWriter.parameters.columns.value[field], `={{ $json.${field} }}`, field);
});

test("workflow connects profile, normalization and relevance nodes without activation", () => {
  assert.equal(workflow.active, false);
  const next = name => workflow.connections[name].main[0][0].node;
  assert.equal(next("When clicking Execute workflow"), "Research Relevance Profile");
  assert.equal(next("When Executed by Retry Workflow"), "Research Relevance Profile");
  assert.equal(workflow.nodes.find(node => node.name === "When Executed by Retry Workflow").parameters.inputSource, "passthrough");
  assert.equal(next("Research Relevance Profile"), "Read Sample Rows");
  assert.equal(next("Read Sample Rows"), "Read Enrichment Records");
  assert.equal(next("Read Enrichment Records"), "Select 5-10 Valid Articles");
  assert.equal(next("Select 5-10 Valid Articles"), "Loop Over Articles");
  assert.equal(next("Loop Over Articles"), "Exclude Failed Fetches");
  assert.equal(next("Exclude Failed Fetches"), "Score via Research Scoring Engine");
  assert.equal(workflow.connections["Loop Over Articles"].main[1][0].node, "Fetch Article HTML");
  assert.equal(next("Attach Article Context"), "Check HTTP Fetch Result");
  assert.equal(workflow.connections["Check HTTP Fetch Result"].main[0][0].node, "Extract Article HTML");
  assert.equal(workflow.connections["Check HTTP Fetch Result"].main[1][0].node, "Mark Fetch Failed");
  assert.equal(next("Mark Fetch Failed"), "Persist Failure Status");
  assert.equal(next("Persist Failure Status"), "Loop Over Articles");
  assert.equal(next("Normalize Article Content"), "Set Enrichment Outcome");
  assert.equal(next("Set Enrichment Outcome"), "Loop Over Articles");
  assert.equal(next("Score via Research Scoring Engine"), "Rank Research Relevance");
  assert.equal(next("Rank Research Relevance"), "Prepare Result Record");
  assert.equal(next("Prepare Result Record"), "Save Results");
  // n8n omits the default batch size (1) when saving.
  assert.equal(workflow.nodes.find(node => node.name === "Loop Over Articles").parameters.batchSize ?? 1, 1);
  assert.equal(new Set(workflow.nodes.map(node => node.id)).size, workflow.nodes.length);
  for (const node of workflow.nodes.filter(node => node.type === "n8n-nodes-base.code")) {
    assert.doesNotThrow(() => new Function(node.parameters.jsCode));
  }
  const excludeFailures = new Function("$input", workflow.nodes.find(node => node.name === "Exclude Failed Fetches").parameters.jsCode);
  const kept = excludeFailures({ all: () => [
    { json: { url: "https://example.org/ok", fetchStatus: "success" } },
    { json: { url: "https://example.org/404", fetchStatus: "http_error" } },
    { json: { url: "https://example.org/unreachable", fetchStatus: "transport_error" } },
    { json: { url: "https://example.org/saved-403", fetch_status: "http_error", enrichment_status: "fetch_failed" } },
  ] });
  assert.deepEqual(kept.map(item => item.json.url), ["https://example.org/ok"]);
});

test("HTTP context handles successful responses, 404 errors and timeouts", () => {
  const fetch = workflow.nodes.find(node => node.name === "Fetch Article HTML");
  assert.deepEqual(fetch.parameters.options.response.response, { neverError: true, responseFormat: "text", fullResponse: true, outputPropertyName: "html" });
  assert.equal(fetch.onError, "continueRegularOutput");
  assert.equal(fetch.retryOnFail, true);
  assert.equal(fetch.maxTries, 2);
  assert.equal(fetch.waitBetweenTries, 1000);
  assert.equal(fetch.parameters.options.timeout, 10000);
  const original = article({ title: "AI agents", summary: "RSS fallback" });
  const attach = response => new Function("$", "$json", getCode("Attach Article Context"))(
    name => {
      assert.equal(name, "Select 5-10 Valid Articles");
      return { item: { json: original } };
    }, response,
  ).json;
  const success = attach({ statusCode: 200, html: "<article>Content</article>" });
  assert.equal(success.httpStatusCode, 200);
  assert.equal(success.httpFetchSucceeded, true);
  assert.equal(success.requestError, null);
  assert.equal(success.fetchStatus, "success");
  assert.equal(success.html, "<article>Content</article>");
  // Never Error ON: HTTP errors arrive as regular data with statusCode and body.
  for (const [response, expectedStatus, expectedError] of [
    [{ statusCode: 404, headers: {}, html: "missing" }, 404, "404 - missing"],
    [{ statusCode: 503, headers: {}, html: "  temporarily\n unavailable " }, 503, "503 - temporarily unavailable"],
    [{ statusCode: 500, headers: {}, html: "" }, 500, "500 - HTTP error response"],
    [{ statusCode: 302, headers: {}, html: "x".repeat(400) }, 302, `302 - ${"x".repeat(150)}`],
  ]) {
    const context = attach(response);
    assert.equal(context.httpStatusCode, expectedStatus);
    assert.equal(context.httpFetchSucceeded, false);
    assert.equal(context.fetchStatus, "http_error");
    assert.equal(context.requestError, expectedError);
    assert.equal(context.last_error, expectedError);
    assert.equal(context.html, "", "error bodies must not reach extraction");
  }
  for (const [response, expectedStatus, expectedError] of [
    [{ error: { status: 503, code: "ERR_BAD_RESPONSE", message: "503 - \"busy\"" } }, 503, "503 - \"busy\""],
    [{ error: { status: 429, message: "429 - Too Many Requests" } }, 429, "429 - Too Many Requests"],
    [{ error: { statusCode: 404, message: "404 - Not Found" } }, 404, "404 - Not Found"],
    [{ error: { response: { statusCode: 404 }, message: "Not Found" } }, 404, "Not Found"],
    [{ error: { code: "ECONNABORTED", message: "timeout of 10000ms exceeded" } }, null, "timeout of 10000ms exceeded"],
    [{ error: { code: "ETIMEDOUT", message: "Request timed out" } }, null, "Request timed out"],
    [{ error: "Request timed out" }, null, "Request timed out"],
    [{ statusCode: 200, error: "Request timed out", html: "<article>Partial</article>" }, 200, "Request timed out"],
    [{ error: { message: "404 - \"missing\"" } }, 404, "404 - \"missing\""],
    [{ error: "Request failed with status code 503" }, 503, "Request failed with status code 503"],
    [{ error: { status: 0, message: "500 - \"boom\"" } }, 500, "500 - \"boom\""],
    [{ error: { code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:18081" } }, null, "connect ECONNREFUSED 127.0.0.1:18081"],
    [{ error: { message: "Failed after 404 seconds - 503 attempts" } }, null, "Failed after 404 seconds - 503 attempts"],
  ]) {
    const context = attach(response);
    assert.equal(context.httpStatusCode, expectedStatus);
    assert.equal(context.httpFetchSucceeded, false);
    assert.equal(context.requestError, expectedError);
    assert.equal(context.fetchStatus, expectedStatus === null ? "transport_error" : "http_error");
    assert.equal(context.last_error, expectedError.slice(0, 200));
    assert.ok(!Number.isNaN(Date.parse(context.last_attempt_at)));
    assert.equal(context.html, "");
    assert.equal(context.url, original.url);
  }
});

test("HTTP result gate accepts 2xx responses independent of article extraction", () => {
  const gate = workflow.nodes.find(node => node.name === "Check HTTP Fetch Result");
  const expression = gate.parameters.conditions.conditions[0].leftValue;
  const evaluate = new Function("$json", `return (${expression.slice(3, -2)});`);
  assert.equal(evaluate({ httpFetchSucceeded: true, httpStatusCode: 200, html: "x".repeat(501) }), true);
  assert.equal(evaluate({ httpFetchSucceeded: true, httpStatusCode: 200, html: "short" }), true);
  for (const input of [
    { httpFetchSucceeded: true, httpStatusCode: 200 },
    { httpFetchSucceeded: false, httpStatusCode: 404, html: "x".repeat(501) },
    { httpFetchSucceeded: true, httpStatusCode: 500, html: "x".repeat(501) },
  ]) assert.equal(evaluate(input), false);

  const markFailed = new Function("$", "$json", getCode("Mark Fetch Failed"));
  const profile = { id: "enterprise-technology", version: "1" };
  const mark = input => markFailed(() => ({ first: () => ({ json: { relevance_profile: profile } }) }), input).json;
  const notFound = mark({ url: "https://example.org/404", title: "A title", fetchStatus: "http_error", httpStatusCode: 404, requestError: "404 - Missing", last_attempt_at: "2026-11-05T00:00:00.000Z", previous_last_enriched_at: "2026-11-01T00:00:00.000Z" });
  assert.equal(notFound.last_attempt_at, "2026-11-05T00:00:00.000Z");
  assert.equal(notFound.last_enriched_at, "2026-11-01T00:00:00.000Z", "a failed attempt keeps the previous successful enrichment time");
  assert.equal("previous_last_enriched_at" in notFound, false);
  assert.equal(notFound.fetch_status, "http_error");
  assert.equal(notFound.http_fetch_succeeded, false);
  assert.equal(notFound.request_error, "HTTP 404");
  assert.equal(notFound.last_error, "404 - Missing");
  assert.equal(notFound.http_status_code, 404);
  assert.equal(notFound.enrichment_status, "fetch_failed");
  assert.equal(notFound.relevance_score, null);
  assert.equal(notFound.baseline_score, null);
  const unreachable = mark({ url: "https://example.org/unreachable", fetchStatus: "transport_error", requestError: "ECONNREFUSED", last_error: "ECONNREFUSED" });
  assert.equal(unreachable.fetchStatus, "transport_error");
  assert.equal(unreachable.fetch_status, "transport_error");
  assert.equal(unreachable.http_fetch_succeeded, false);
  assert.equal(unreachable.request_error, "ECONNREFUSED");
  assert.equal(unreachable.http_status_code, null);
  assert.equal(unreachable.last_enriched_at, null);
  assert.equal(unreachable.relevance_score, null);

  const setOutcome = new Function("$", "$json", getCode("Set Enrichment Outcome"));
  const context = () => ({ first: () => ({ json: { enriched_at: "2026-11-04T00:00:00.000Z" } }) });
  const timing = { last_attempt_at: "2026-11-05T00:00:00.000Z", previous_last_enriched_at: "2026-11-01T00:00:00.000Z" };
  const completed = setOutcome(context, { ...timing, fetchStatus: "success", httpFetchSucceeded: true, httpStatusCode: 200, content_extracted: true, articleText: "Useful article text" }).json;
  assert.equal(completed.last_attempt_at, timing.last_attempt_at);
  assert.equal(completed.last_enriched_at, timing.last_attempt_at);
  assert.equal(completed.fetchStatus, "success");
  assert.equal(completed.enrichment_status, "completed");
  assert.equal(completed.last_error, null);
  const extractionFailed = setOutcome(context, { ...timing, fetchStatus: "success", httpFetchSucceeded: true, httpStatusCode: 200, content_extracted: false, articleText: "" }).json;
  assert.equal(extractionFailed.fetchStatus, "success");
  assert.equal(extractionFailed.httpFetchSucceeded, true);
  assert.equal(extractionFailed.enrichment_status, "extraction_failed");
  assert.match(extractionFailed.last_error, /No useful article text/);
  assert.equal(extractionFailed.last_attempt_at, timing.last_attempt_at);
  assert.equal(extractionFailed.last_enriched_at, timing.previous_last_enriched_at, "extraction_failed is not a completed enrichment");
});

test("Research Scoring Engine is a reusable sub-workflow with a declared input contract", () => {
  const engineNext = name => engine.connections[name].main[0][0].node;
  assert.equal(engine.name, "Research Scoring Engine");
  const trigger = engine.nodes.find(node => node.name === "When Executed by Another Workflow");
  assert.equal(trigger.type, "n8n-nodes-base.executeWorkflowTrigger");
  assert.equal(trigger.parameters.inputSource, "workflowInputs");
  assert.equal(engineNext("When Executed by Another Workflow"), "Validate Input");
  assert.equal(engineNext("Validate Input"), "Score Research Relevance");
  assert.equal(engineNext("Score Research Relevance"), "Return Structured Result");
  const declared = trigger.parameters.workflowInputs.values.map(field => field.name);
  assert.deepEqual(declared, ["url", "title", "summary", "articleText", "content_extracted", "relevance_profile", "metadata"]);

  const call = workflow.nodes.find(node => node.name === "Score via Research Scoring Engine");
  assert.equal(call.type, "n8n-nodes-base.executeWorkflow");
  assert.equal(call.parameters.workflowId.value, "rsScoringEngine1");
  // "Run once for each item" is deprecated in this n8n version; ranking also needs the whole batch.
  assert.equal(call.parameters.mode, "once");
  assert.equal(call.parameters.options.waitForSubWorkflow, true);
  assert.deepEqual(Object.keys(call.parameters.workflowInputs.value), declared);
  assert.deepEqual(call.parameters.workflowInputs.schema.map(field => [field.id, field.type]), trigger.parameters.workflowInputs.values.map(field => [field.name, field.type]));
  assert.ok(!workflow.nodes.some(node => node.type === "n8n-nodes-base.code" && node.name === "Score Research Relevance"), "scoring code must live only in the engine");

  const metadata = { url: "https://example.org/a", title: "Designing distributed systems", source: "aws.amazon.com", attempt_count: 3, fetchStatus: "success" };
  const [result] = callEngine([metadata]);
  assert.equal(result.json.url, metadata.url);
  assert.equal(result.json.source, "aws.amazon.com");
  assert.equal(result.json.attempt_count, 3);
  assert.equal(result.json.relevance_score, 100);
  assert.equal(result.json.relevance_status, "matched");
  assert.equal(result.json.scoring_input, "fallback_summary");
  assert.equal(result.json.relevance_reasons[0].topic_id, "architecture");
  assert.equal("relevance_rank" in result.json, false, "ranking is the caller's responsibility");
  assert.equal(callEngine([article({ title: "", summary: "", articleText: "Body", content_extracted: true })])[0].json.scoring_input, "article_text");
  assert.equal(callEngine([article({ title: "", summary: "" })])[0].json.relevance_status, "no_scoring_text");

  const validate = input => runCode(getEngineCode("Validate Input"), [{ json: { ...toEngineInput(article(), defaultProfile), ...input } }]);
  assert.throws(() => validate({ url: "ftp://example.org/a" }), /url must be an http\(s\) URL/);
  assert.throws(() => validate({ title: null }), /title must be a string/);
  assert.throws(() => validate({ content_extracted: "yes" }), /content_extracted must be a boolean/);
  assert.throws(() => validate({ relevance_profile: null }), /relevance_profile must be an object/);
});

test("HTML selector uses the URL hostname rather than source labels", () => {
  const expression = workflow.nodes.find(node => node.name === "Extract Article HTML")
    .parameters.extractionValues.values.find(value => value.key === "mainArticleText").cssSelector;
  const evaluate = new Function("$json", `return (${expression.slice(3, -2).trim()});`);
  const select = (url, source) => evaluate({
    url: { extractDomain: () => new URL(url).hostname }, source,
  });
  for (const source of ["aws.amazon.com", "AWS Architecture", "Cloudflare", undefined]) {
    assert.equal(select("https://aws.amazon.com/blogs/architecture/example/", source), "section.blog-post-content.lb-rtxt");
  }
  assert.equal(select("https://AWS.AMAZON.COM/blogs/architecture/example/", "aws.amazon.com"), "section.blog-post-content.lb-rtxt");
  for (const url of [
    "https://blog.cloudflare.com/example/",
    "https://netflixtechblog.com/example",
    "https://example.org/aws.amazon.com",
    "https://aws.amazon.com.example.org/example",
  ]) {
    assert.equal(select(url, "AWS Architecture"), "article");
  }
});

test("focused articles can reach 100 without matching every topic", () => {
  const result = score([article({ title: "Designing distributed systems" })])[0].json;
  assert.equal(result.relevance_score, 100);
  assert.equal(result.relevance_reasons.length, 1);
  assert.equal(result.relevance_reasons[0].topic_id, "architecture");
  assert.equal(result.baseline_score, 2);
  assert.equal(result.title, "Designing distributed systems");
});

test("normalization retains the original five-signal baseline and fallback markers", () => {
  const context = { url: "https://example.org/a", title: "RSS title", summary: "RSS summary", httpFetchSucceeded: true };
  const normalize = (input, mainArticleText) => new Function("$", "$json", getCode("Normalize Article Content"))(
    () => ({ item: { json: input } }), { mainArticleText },
  ).json;
  for (const text of ["AWS cloud infrastructure with Kubernetes", "Distributed systems architecture and reliability", "AI agents use machine learning", "Security compliance and encryption", "HTTP API schema deployment pipeline"]) {
    assert.equal(normalize(context, text).baseline_score, 2);
  }
  assert.equal(normalize(context, "AWS cloud platform; distributed architecture; AI agent; security compliance; REST API deployment.").baseline_score, 10);
  const fallback = normalize({ ...context, httpFetchSucceeded: true }, "");
  assert.equal(fallback.content_extracted, false);
  assert.equal(fallback.score_source, "rss_title_summary");
  assert.equal(fallback.enrichment_status, "extraction_failed");
});

test("title phrases outweigh body phrases and broad keywords; priority weights apply", () => {
  const evaluate = overrides => score([article(overrides)])[0].json.relevance_score;
  assert.equal(evaluate({ articleText: "Distributed systems", content_extracted: true }), 80);
  assert.equal(evaluate({ title: "Architecture notes" }), 50);
  assert.equal(evaluate({ articleText: "Architecture notes", content_extracted: true }), 25);
  assert.equal(evaluate({ title: "Zero trust" }), 70);
});

test("normalization handles punctuation and case but not substring matches", () => {
  assert.equal(score([article({ title: "DISTRIBUTED-SYSTEMS" })])[0].json.relevance_score, 100);
  assert.equal(score([article({ title: "Bragging about ragtime" })])[0].json.relevance_score, 0);
});

test("repeated terms do not inflate scores and evidence identifies fields", () => {
  const once = score([article({ articleText: "Cloud infrastructure", content_extracted: true })])[0].json;
  const repeated = score([article({ articleText: "Cloud infrastructure ".repeat(100), content_extracted: true })])[0].json;
  assert.equal(repeated.relevance_score, once.relevance_score);
  assert.deepEqual(repeated.relevance_reasons, once.relevance_reasons);
  assert.equal(once.relevance_reasons[0].evidence[0].field, "articleText");
});

test("RSS fallback, missing content and no matches are explicit", () => {
  const fallback = score([article({ summary: "Platform engineering", articleText: "AI agents" })])[0].json;
  assert.equal(fallback.relevance_score, 80);
  assert.equal(fallback.relevance_source, "rss_title_summary");
  const empty = score([article({ title: "", content_extracted: true })])[0].json;
  assert.equal(empty.relevance_source, "none");
  assert.equal(empty.relevance_status, "no_scoring_text");
  assert.equal(score([article()])[0].json.relevance_status, "no_rule_match");
  const full = score([article({ summary: "AI agents", articleText: "Unrelated text", content_extracted: true })])[0].json;
  assert.equal(full.relevance_source, "full_content");
  assert.equal(full.relevance_score, 0);
});

test("explicit query profiles replace the default without changing the scorer", () => {
  const profile = configure({ relevance_profile: {
    id: "chat-query", version: "1", query: "PostgreSQL replication",
    topics: [{ id: "postgres", label: "PostgreSQL replication", weight: 1, phrases: ["postgresql replication"], keywords: ["postgresql"] }],
  } });
  const input = article({ title: "PostgreSQL replication" });
  assert.equal(score([input])[0].json.relevance_score, 0);
  const result = score([input], profile)[0].json;
  assert.equal(result.relevance_score, 100);
  assert.deepEqual(result.relevance_profile, profile);
  assert.equal(result.relevance_algorithm, "strongest-topic-v1");
});

test("invalid profiles fail explicitly rather than silently using default interests", () => {
  const topic = defaultProfile.topics[0];
  for (const profile of [
    {}, { ...defaultProfile, topics: [] },
    { ...defaultProfile, topics: [{ ...topic, weight: 0 }] },
    { ...defaultProfile, topics: [{ ...topic, weight: 2 }] },
    { ...defaultProfile, topics: [topic, topic] },
    { ...defaultProfile, topics: [{ ...topic, phrases: ["---"] }] },
  ]) {
    assert.throws(() => score([article()], profile), /relevance/);
  }
});

test("ranking is repeatable, order independent, and preserves item links", () => {
  const inputs = [
    article({ url: "https://example.org/b", title: "AI agents" }),
    article({ url: "https://example.org/c", title: "AI agents", articleText: "Full text", content_extracted: true }),
    article({ url: "https://example.org/a", title: "AI agents" }),
  ];
  const snapshot = structuredClone(inputs);
  const result = score(inputs);
  assert.deepEqual(result, score(inputs));
  assert.deepEqual(result.map(item => item.json.url), [inputs[1].url, inputs[2].url, inputs[0].url]);
  assert.deepEqual(result.map(item => item.pairedItem.item), [1, 2, 0]);
  assert.deepEqual(result.map(item => item.json.relevance_rank), [1, 2, 3]);
  assert.deepEqual(result.map(item => item.json), score([...inputs].reverse()).map(item => item.json));
  assert.deepEqual(inputs, snapshot);
});

test("articles without scoring text are not ranked; other ranks stay contiguous", () => {
  const result = score([
    article({ url: "https://example.org/a", title: "AI agents" }),
    article({ url: "https://example.org/b", title: "", summary: "" }),
    article({ url: "https://example.org/c", title: "Unrelated" }),
  ]).map(item => item.json);
  const byUrl = Object.fromEntries(result.map(item => [item.url, item]));
  assert.equal(byUrl["https://example.org/b"].relevance_status, "no_scoring_text");
  assert.equal(byUrl["https://example.org/b"].relevance_rank, null);
  assert.equal(byUrl["https://example.org/a"].relevance_rank, 1);
  assert.equal(byUrl["https://example.org/c"].relevance_rank, 2);
});

test("profile query is metadata only and never changes scores or ranks", () => {
  const inputs = [article({ url: "https://example.org/a", title: "PostgreSQL replication" }), article({ url: "https://example.org/b", title: "AI agents" })];
  const withQuery = configure({ relevance_profile: { ...defaultProfile, query: "PostgreSQL replication" } });
  const strip = items => items.map(({ json }) => ({ url: json.url, score: json.relevance_score, rank: json.relevance_rank, reasons: json.relevance_reasons }));
  assert.deepEqual(strip(score(inputs, withQuery)), strip(score(inputs)));
});