import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workflow = JSON.parse(fs.readFileSync(new URL("../workflows/Weekly Research Intelligence Briefing.json", import.meta.url), "utf8"));
const node = name => workflow.nodes.find(entry => entry.name === name);
const select = (records, sources) => new Function("$", node("Join and Select Candidates").parameters.jsCode)(name => ({
  all: () => ({ "Read Enrichment Records": records, "Read Source Articles": sources })[name].map(json => ({ json })),
}))[0].json;
const url = index => `https://example.org/article-${index}`;
const enrichment = (index, score, overrides = {}) => ({ url: url(index), enrichment_status: "completed", relevance_score: score, ...overrides });
const source = index => ({ url: url(index), title: `RSS title ${index}`, summary: `RSS summary ${index}`, published_at: "2026-11-09T12:00:00Z", source: "RSS feed" });

test("workflow reads existing tables once, continues on empty tables, and gates at three", () => {
  assert.equal(workflow.name, "Weekly Research Intelligence Briefing");
  assert.equal(workflow.active, false);
  assert.ok(workflow.nodes.length >= 10);
  for (const [name, table] of [["Read Enrichment Records", "research_enrichment"], ["Read Source Articles", "research_articles"]]) {
    const reader = node(name);
    assert.equal(reader.type, "n8n-nodes-base.dataTable");
    assert.equal(reader.parameters.operation, "get");
    assert.equal(reader.parameters.returnAll, true);
    assert.deepEqual(reader.parameters.dataTableId, { __rl: true, value: table, mode: "name" });
    assert.equal(reader.executeOnce, true);
    assert.equal(reader.alwaysOutputData, true);
  }
  const gate = node("Check Candidate Count");
  assert.equal(gate.type, "n8n-nodes-base.if");
  const condition = gate.parameters.conditions.conditions[0];
  assert.equal(condition.leftValue, "={{ $json.candidate_count }}");
  assert.equal(condition.rightValue, 3);
  assert.deepEqual(condition.operator, { type: "number", operation: "gte" });
  for (let index = 0; index < 9; index++) {
    assert.equal(workflow.connections[workflow.nodes[index].name].main[0][0].node, workflow.nodes[index + 1].name);
  }
  assert.deepEqual(workflow.connections[gate.name].main[1], []);
  assert.equal(workflow.connections["Render HTML Briefing"].main[0][0].node, "Prepare Delivery");
});

test("the unpublished briefing schedules Mondays at 08:00 in the explicit Stockholm timezone", () => {
  const trigger = workflow.nodes[0];
  assert.equal(trigger.type, "n8n-nodes-base.scheduleTrigger");
  assert.equal(workflow.nodes.filter(node => /Trigger$/.test(node.type)).length, 1);
  assert.equal(workflow.active, false);
  assert.equal(workflow.settings.timezone, "Europe/Stockholm");
  assert.deepEqual(trigger.parameters.rule.interval, [{
    field: "weeks", weeksInterval: 1, triggerAtDay: [1], triggerAtHour: 8, triggerAtMinute: 0,
  }]);
  assert.equal(workflow.connections[trigger.name].main[0][0].node, "Read Enrichment Records");
});

test("selects the top eight by score, never by batch rank, with original RSS metadata", () => {
  const records = Array.from({ length: 10 }, (_, index) => enrichment(index, index * 10, { relevance_rank: index + 1, title: "Enriched title", summary: "Enriched summary" }));
  const sources = records.map((_, index) => source(index));
  const before = JSON.stringify({ records, sources });
  const result = select(records, sources);
  assert.equal(result.outcome, "ready");
  assert.equal(result.candidate_count, 8);
  assert.deepEqual(result.articles.map(article => article.relevance_score), [90, 80, 70, 60, 50, 40, 30, 20]);
  assert.deepEqual(result.articles[0], { ...source(9), relevance_score: 90 });
  assert.equal(JSON.stringify({ records, sources }), before);
});

test("excludes incomplete enrichments, invalid scores, invalid URLs, and missing source joins", () => {
  const invalidScores = [null, undefined, "90", "", " ", NaN, Infinity, -Infinity, true, {}, []];
  const records = invalidScores.map((score, index) => enrichment(index, score));
  records.push(enrichment(20, 100, { enrichment_status: "fetch_failed" }), enrichment(21, 100, { enrichment_status: "extraction_failed" }), enrichment(22, 100), enrichment(23, 100, { url: "not a url" }), enrichment(24, 0));
  const sources = [...invalidScores.map((_, index) => source(index)), source(20), source(21), { ...source(23), url: "not a url" }, source(24)];
  const result = select(records, sources);
  assert.equal(result.candidate_count, 1);
  assert.equal(result.outcome, "no_candidates");
  assert.equal(result.articles[0].relevance_score, 0);
});

test("joins trimmed URLs and deduplicates before limiting, retaining the highest eligible score", () => {
  const records = [enrichment(1, 10), enrichment(1, 95, { url: ` ${url(1)} ` }), enrichment(1, 100, { enrichment_status: "fetch_failed" }), enrichment(2, 80), enrichment(3, 70)];
  const result = select(records, [{ ...source(1), url: `\t${url(1)}\n` }, { ...source(1), title: "Duplicate RSS row" }, source(2), source(3)]);
  assert.equal(result.candidate_count, 3);
  assert.equal(result.outcome, "ready");
  assert.deepEqual(result.articles.map(article => article.url), [url(1), url(2), url(3)]);
  assert.equal(result.articles[0].relevance_score, 95);
  assert.equal(result.articles[0].title, "RSS title 1");
});

test("zero to two candidates stop normally, including n8n empty-table placeholders", () => {
  for (const count of [0, 1, 2, 3]) {
    const records = Array.from({ length: count }, (_, index) => enrichment(index, 50));
    const result = select(records, records.map((_, index) => source(index)));
    assert.equal(result.candidate_count, count);
    assert.equal(result.outcome, count >= 3 ? "ready" : "no_candidates");
  }
  for (const [records, sources] of [[[{}], [{}]], [[enrichment(1, 90)], [{}]], [[{}], [source(1)]]]) {
    assert.deepEqual(select(records, sources), { outcome: "no_candidates", candidate_count: 0, articles: [] });
  }
});

test("equal scores have deterministic URL ordering regardless of enrichment input order", () => {
  const sources = [source(1), source(2), source(3)];
  const records = [enrichment(3, 75), enrichment(1, 75), enrichment(2, 75)];
  assert.deepEqual(select(records, sources), select([...records].reverse(), sources));
});

const buildEvidence = (selection, records, now = "2026-11-09T12:00:00Z") => new Function("$input", "$", "$now", node("Build Research Evidence").parameters.jsCode)(
  { first: () => ({ json: selection }) },
  name => {
    assert.equal(name, "Read Enrichment Records");
    return { all: () => records.map(json => ({ json })) };
  },
  { toISO: () => now },
);

test("evidence contains only selected articles and allowlisted fields, with bounded RSS summaries", () => {
  const reason = { topic_id: "platform", score: 80, evidence: [{ field: "articleText", term: "platform engineering", rule_type: "phrases", strength: 0.8, api_key: "secret" }], credentials: "secret" };
  const records = Array.from({ length: 10 }, (_, index) => enrichment(index, index * 10, {
    baseline_score: 2, score_reasons: '["+2 Cloud infrastructure"]', relevance_reasons: JSON.stringify([reason]),
    profile_version: "enterprise-technology@1", content_extracted: true, relevance_source: "articleText", relevance_algorithm: "strongest-topic-v1",
    api_key: "secret", articleText: "unnecessary full text", execution: { token: "secret" },
  }));
  const sources = records.map((_, index) => ({ ...source(index), summary: "x".repeat(3000), credentials: "secret" }));
  const selection = select(records, sources);
  const before = JSON.stringify({ selection, records });
  const output = buildEvidence(selection, records);
  assert.equal(output.length, 1);
  const payload = output[0].json;
  assert.deepEqual(Object.keys(payload).sort(), ["articles", "briefing_period", "profile_version"]);
  assert.equal(payload.profile_version, "enterprise-technology@1");
  assert.deepEqual(payload.articles.map(article => article.url), selection.articles.map(article => article.url));
  assert.equal(payload.articles.length, 8);
  const first = payload.articles[0];
  assert.deepEqual(Object.keys(first).sort(), ["baseline_score", "content_provenance", "profile_version", "published_at", "relevance_reasons", "relevance_score", "rss_summary", "score_reasons", "source_domain", "title", "url"]);
  assert.equal(first.source_domain, "example.org");
  assert.equal(first.rss_summary.length, 2000);
  assert.equal(first.baseline_score, 2);
  assert.deepEqual(first.score_reasons, ["+2 Cloud infrastructure"]);
  assert.deepEqual(first.relevance_reasons, [{ topic_id: "platform", score: 80, evidence: [{ field: "articleText", term: "platform engineering", rule_type: "phrases", strength: 0.8 }] }]);
  assert.deepEqual(first.content_provenance, { content_extracted: true, relevance_source: "articleText", relevance_algorithm: "strongest-topic-v1" });
  assert.doesNotMatch(JSON.stringify(payload), /secret|credentials|api_key|unnecessary full text|execution/);
  assert.equal(JSON.stringify({ selection, records }), before);
});

test("evidence uses stable Monday-to-Monday UTC periods across days and year boundaries", () => {
  const records = [enrichment(1, 90), enrichment(2, 80), enrichment(3, 70)];
  const selection = select(records, [source(1), source(2), source(3)]);
  const period = now => buildEvidence(selection, records, now)[0].json.briefing_period;
  const expected = { start: "2026-11-09", end_exclusive: "2026-11-16", timezone: "UTC" };
  assert.deepEqual(period("2026-11-09T00:00:00Z"), expected);
  assert.deepEqual(period("2026-11-15T23:59:59Z"), expected);
  assert.deepEqual(period("2026-11-16T00:30:00+02:00"), expected);
  assert.deepEqual(period("2026-11-16T00:00:00Z"), { ...expected, start: "2026-11-16", end_exclusive: "2026-11-23" });
  assert.deepEqual(period("2027-01-01T10:00:00Z"), { ...expected, start: "2026-12-28", end_exclusive: "2027-01-04" });
});

test("missing or malformed optional evidence is explicit, and mixed profiles retain per-article versions", () => {
  const records = [enrichment(1, 90, { profile_version: "profile@1", score_reasons: "bad JSON", relevance_reasons: '{}' }), enrichment(2, 80, { profile_version: "profile@2", baseline_score: "2", score_reasons: ["reason", { token: "secret" }] }), enrichment(3, 70, { content_extracted: false })];
  const selection = select(records, [source(1), source(2), source(3)]);
  const payload = buildEvidence(selection, records)[0].json;
  assert.equal(payload.profile_version, "mixed");
  assert.deepEqual(payload.articles.map(article => article.profile_version), ["profile@1", "profile@2", "unknown"]);
  assert.equal(payload.articles[0].baseline_score, null);
  assert.equal(payload.articles[0].content_provenance, null);
  assert.deepEqual(payload.articles[0].score_reasons, []);
  assert.deepEqual(payload.articles[0].relevance_reasons, []);
  assert.deepEqual(payload.articles[1].score_reasons, ["reason"]);
  assert.deepEqual(payload.articles[2].content_provenance, { content_extracted: false });
});

test("evidence refuses invalid selections and does not bypass the three-article minimum", () => {
  for (const articles of [undefined, [], [source(1)], [source(1), source(2)]]) {
    assert.deepEqual(buildEvidence({ articles }, []), []);
  }
  assert.throws(() => buildEvidence({ articles: Array.from({ length: 9 }, (_, index) => source(index)) }, []), /at most eight/);
  const records = [enrichment(1, 90), enrichment(2, 80), enrichment(3, 70)];
  const selection = select(records, [source(1), source(2), source(3)]);
  assert.throws(() => buildEvidence(selection, []), /no longer matches/);
  assert.throws(() => buildEvidence({ articles: [selection.articles[0], selection.articles[0], selection.articles[2]] }, records), /duplicate/);
  assert.throws(() => buildEvidence({ articles: selection.articles.map(article => ({ ...article, url: "https://user:password@example.org/article" })) }, records), /Invalid/);
});