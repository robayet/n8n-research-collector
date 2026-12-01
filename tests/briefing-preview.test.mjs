import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workflow = JSON.parse(fs.readFileSync(new URL("../workflows/Weekly Research Intelligence Briefing.json", import.meta.url), "utf8"));
const node = name => workflow.nodes.find(entry => entry.name === name);
const urls = ["https://example.test/one?a=1&b=2#part", "https://example.test/two"];
const evidence = {
  briefing_period: { start: "2026-11-09", end_exclusive: "2026-11-16", timezone: "UTC" },
  articles: urls.map((url, index) => ({ url, title: `Article ${index}` })),
};
const fixture = () => ({
  weekly_title: "Weekly research",
  executive_summary: "Evidence and implications.",
  themes: [{ name: "Platform engineering", insight: "An observed pattern.", implications: "An interpretation.", article_urls: [urls[0]], confidence: "medium" }],
  articles: [{ url: urls[1], title: "Article two", why_it_matters: "Potential relevance.", key_points: ["A supplied fact."], confidence: "low" }],
  watchlist: ["Follow up."],
  limitations: "RSS summaries only; claims require review.",
});
const response = briefing => ({
  id: "msg_fixture", type: "message", role: "assistant", model: "claude-opus-4-8",
  stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(briefing) }],
});
const run = (name, value, supplied = evidence) => new Function("$input", "$", node(name).parameters.jsCode)(
  { all: () => [{ json: value }] },
  name => {
    assert.equal(name, "Build Research Evidence");
    return { first: () => ({ json: supplied }) };
  },
)[0].json;
const extract = value => run("Extract Structured Response", value);
const validate = (briefing, supplied = evidence) => run("Validate Briefing", extract(response(briefing)), supplied);
const render = value => run("Render HTML Briefing", value);

test("Task D is a fail-closed chain with errors retained before delivery preparation", () => {
  const names = ["Generate Structured Briefing — Claude", "Extract Structured Response", "Validate Briefing", "Render HTML Briefing"];
  for (let index = 0; index < names.length - 1; index++) {
    assert.equal(workflow.connections[names[index]].main[0][0].node, names[index + 1]);
  }
  for (const name of names) {
    assert.notEqual(node(name).onError, "continueRegularOutput");
    assert.notEqual(node(name).continueOnFail, true);
  }
  assert.equal(workflow.settings.saveDataErrorExecution, "all");
  assert.equal(workflow.connections["Render HTML Briefing"].main[0][0].node, "Prepare Delivery");
});

test("extraction finds and joins text blocks without treating thinking as JSON", () => {
  const payload = response(fixture());
  const text = payload.content[0].text;
  payload.content = [{ type: "thinking", thinking: "Not JSON" }, { type: "text", text: text.slice(0, 40) }, { type: "text", text: text.slice(40) }];
  const result = extract(payload);
  assert.deepEqual(result.briefing, fixture());
  assert.deepEqual(result.response_metadata, { model: payload.model, message_id: payload.id, stop_reason: "end_turn" });
});

test("extraction rejects API errors, refusals, incomplete responses, and malformed content", () => {
  for (const mutate of [
    value => { value.error = { message: "Unauthorized" }; },
    value => { value.type = "error"; },
    value => { delete value.stop_reason; },
    ...["max_tokens", "refusal", "pause_turn", "stop_sequence"].map(reason => value => { value.stop_reason = reason; }),
    value => { value.role = "user"; },
    value => { value.model = ""; },
    value => { delete value.content; },
    value => { value.content = [{ type: "refusal" }]; },
    value => { value.content = [{ type: "thinking", thinking: "Only thinking" }]; },
    value => { value.content = [{ type: "text", text: 123 }]; },
    value => { value.content = [{ type: "text", text: " " }]; },
    value => { value.content = [{ type: "text", text: "```json\n{}\n```" }]; },
    value => { value.content = [{ type: "text", text: '{"weekly_title":' }]; },
  ]) {
    const value = response(fixture());
    mutate(value);
    assert.throws(() => extract(value), /Briefing extraction failed/);
  }
});

test("validation enforces required fields, types, confidence, and meaningful content", () => {
  for (const mutate of [
    value => { delete value.limitations; },
    value => { value.unexpected = "extra"; },
    value => { value.weekly_title = " "; },
    value => { value.executive_summary = ""; },
    value => { value.themes = {}; },
    value => { value.articles = null; },
    value => { value.themes = []; value.articles = []; },
    value => { value.themes[0].confidence = "High"; },
    value => { value.articles[0].confidence = "certain"; },
    value => { value.themes[0].article_urls = []; },
    value => { delete value.themes[0].implications; },
    value => { value.articles[0].key_points = ["valid", {}]; },
    value => { value.articles.push({ ...value.articles[0] }); },
    value => { value.watchlist = [null]; },
    value => { value.limitations = []; },
  ]) {
    const value = fixture();
    mutate(value);
    assert.throws(() => validate(value), /Briefing validation failed/);
  }
  for (const briefing of [null, [], 123, "text"]) {
    assert.throws(() => validate(briefing), /Briefing validation failed/);
  }
  const extracted = extract(response(fixture()));
  extracted.response_metadata.stop_reason = "max_tokens";
  assert.throws(() => run("Validate Briefing", extracted), /completion is not confirmed/);
});

test("source checks use the exact candidate set, including inline links", () => {
  for (const mutate of [
    value => { value.articles[0].url = "https://invented.test/article"; },
    value => { value.articles[0].url = ` ${urls[1]} `; },
    value => { value.articles[0].url = `${urls[1]}?tracking=added`; },
    value => { value.themes[0].article_urls = ["https://invented.test/theme"]; },
    value => { value.executive_summary = "See https://invented.test/source."; },
    value => { value.watchlist = ["See www.invented.test."]; },
    value => { value.limitations = "Source: ftp://invented.test/file"; },
  ]) {
    const value = fixture();
    mutate(value);
    assert.throws(() => validate(value), /not an original candidate URL/);
  }
  const value = fixture();
  value.executive_summary = `See [original source](${urls[0]}).`;
  assert.equal(validate(value).validated, true);
  for (const url of ["https://example.test/reader's-guide", "https://[::1]:8080/article"]) {
    const briefing = fixture();
    briefing.articles[0].url = url;
    briefing.themes[0].article_urls = [url];
    briefing.executive_summary = `See '${url}'.`;
    assert.equal(validate(briefing, { ...evidence, articles: [{ url }] }).validated, true);
  }
  for (const url of ["javascript:alert(1)", "data:text/html,test", "https://user:pass@example.test/x", "https://example.test/a\nb", "https://example.test\\@evil.test/"]) {
    assert.throws(() => validate(fixture(), { ...evidence, articles: [{ url }] }), /unsafe URL/);
  }
});

test("themes-only and articles-only briefings satisfy the minimum and use the evidence period", () => {
  for (const empty of ["themes", "articles"]) {
    const value = fixture();
    value[empty] = [];
    const validated = validate(value);
    const preview = render(validated);
    assert.deepEqual(preview.briefing_period, evidence.briefing_period);
    assert.match(preview.html, /2026-11-09 \(inclusive\) to 2026-11-16 \(exclusive\), UTC/);
    assert.equal(preview.approval_status, "pending");
    assert.equal(preview.send_allowed, false);
  }
  assert.throws(() => validate(fixture(), { ...evidence, briefing_period: { ...evidence.briefing_period, start: "2026-02-30" } }), /invalid evidence briefing period/);
});

test("HTML escapes every untrusted text field and original link attributes", () => {
  const value = fixture();
  const hostile = `<img src=x onerror=alert(1)> & "quoted" 'text'`;
  value.weekly_title = hostile + "\r\nSecond line";
  value.executive_summary = hostile;
  for (const key of ["name", "insight", "implications"]) value.themes[0][key] = hostile;
  for (const key of ["title", "why_it_matters"]) value.articles[0][key] = hostile;
  value.articles[0].key_points = [hostile];
  value.watchlist = [hostile];
  value.limitations = hostile;
  const result = render(validate(value));
  assert.doesNotMatch(result.html, /<img|onerror="|<script/i);
  assert.equal((result.html.match(/&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;quoted&quot; &#39;text&#39;/g) ?? []).length, 11);
  assert.ok(result.html.includes('href="https://example.test/one?a=1&amp;b=2#part"'));
  assert.ok(result.html.includes(`href="${urls[1]}"`));
  assert.ok(!result.subject.includes("\r") && !result.subject.includes("\n"));
  assert.match(result.html, /approval required/);
  assert.match(result.html, /narrative claims still require human review/);
  assert.throws(() => render({ ...validate(fixture()), validated: false }), /validated briefing is required/);
});
