import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import {
  JIRA_BASE, sha as fixtureSha, validateManifest, assertOwned, freshExecution,
  summary as validationSummary, redact, dueDate as expectedDueDate,
} from "./e2e/research-action-helpers.mjs";
import { buildFixture } from "./e2e/research-action-scenarios.mjs";
import { verifyIssueFields, recordStageFailure } from "./e2e/research-action-audit.mjs";

const load = name => JSON.parse(fs.readFileSync(new URL(`../workflows/${name}.json`, import.meta.url), "utf8"));
const workflow = load("Research-to-Action Automation");
const briefing = load("Weekly Research Intelligence Briefing");
const code = (wf, name) => wf.nodes.find(node => node.name === name).parameters.jsCode;
const run = (jsCode, input, tables) => new Function("$input", "$", jsCode)(
  { first: () => ({ json: input }) },
  name => ({ all: () => tables[name].map(json => ({ json })) }),
);

const url = index => `https://example.org/article-${index}`;
const reasons = JSON.stringify([{ topic_id: "cloud", score: 0.8, evidence: [{ field: "title", term: "cloud", rule_type: "keyword", strength: 1 }] }]);
const records = [
  ...Array.from({ length: 10 }, (_, index) => ({ url: url(index), enrichment_status: "completed", relevance_score: index * 10, score_reasons: '["Relevant to cloud architecture"]', relevance_reasons: reasons, title: "Enriched title" })),
  { url: ` ${url(2)} `, enrichment_status: "completed", relevance_score: 95, score_reasons: "[]" },
  { url: url(11), enrichment_status: "fetch_failed", relevance_score: 99 },
  { url: url(12), enrichment_status: "completed", relevance_score: 98 },
  { url: url(10), enrichment_status: "completed", relevance_score: null },
];
const sources = Array.from({ length: 12 }, (_, index) => ({ url: url(index), title: `Title ${index}`, summary: `Summary ${index}`, published_at: "2026-11-10", source: "Example publication", author: "A" }));

const pipeline = (enrichment = records) => {
  const tables = { "Get Enrichment Records": enrichment, "Get Research Articles": sources };
  const joined = run(code(workflow, "Join Research Data"), null, tables)[0].json;
  const selection = run(code(workflow, "Select Research Candidates"), joined, tables)[0].json;
  return { selection, payload: run(code(workflow, "Build Evidence Payload"), selection, tables) };
};

test("runs the read-only manual pipeline in the requested order", () => {
  assert.equal(workflow.active, false);
  assert.deepEqual(workflow.nodes.slice(0, 21).map(node => node.name), ["Manual Trigger", "Get Enrichment Records", "Get Research Articles", "Join Research Data", "Select Research Candidates", "Build Evidence Payload", "Generate Action Proposals - Claude", "Extract Claude Response", "Validate Action Proposals", "Normalize Action Fields", "Generate Action Key",
    "Jira - Get Project", "Jira - Get Issue Types", "Resolve Task Issue Type", "Jira - Get Task Fields", "Jira - Get Current User",
    "Jira - Get Assignable Users", "Jira - Get Owner", "Verify Jira Context", "Jira - Find Existing Research Actions", "Build Jira Change Plan"]);
  assert.equal(workflow.nodes[0].type, "n8n-nodes-base.manualTrigger");
  for (const [index, table] of [[1, "research_enrichment"], [2, "research_articles"]]) {
    assert.equal(workflow.nodes[index].parameters.operation, "get");
    assert.equal(workflow.nodes[index].parameters.dataTableId.value, table);
  }
  assert.ok(workflow.nodes.filter(node => node.type === "n8n-nodes-base.dataTable" && node.name.startsWith("Get ")).every(node => node.parameters.operation === "get"));
  for (let index = 0; index < workflow.nodes.length - 1; index++) {
    if (index < 19) assert.equal(workflow.connections[workflow.nodes[index].name].main[0][0].node, workflow.nodes[index + 1].name);
  }
  assert.ok(node("Request Jira Action Approval"));
  assert.ok(node("Jira - Recheck Existing Research Actions"));
  assert.ok(node("Jira - Create Issue"));
  assert.equal(node("Jira - Create Issue").retryOnFail, false);
  assert.equal(workflow.settings.timezone, "Europe/Stockholm");
});

test("selects the same articles as the weekly briefing", () => {
  const expected = run(code(briefing, "Join and Select Candidates"), null, { "Read Enrichment Records": records, "Read Source Articles": sources })[0].json;
  const { selection } = pipeline();
  assert.equal(selection.candidate_count, expected.candidate_count);
  assert.deepEqual(selection.articles.map(({ score_reasons, relevance_reasons, ...article }) => article), expected.articles);
});

test("payload meets the acceptance criteria without modifying inputs", () => {
  const before = JSON.stringify({ records, sources });
  const [{ json: payload }] = pipeline().payload;
  assert.deepEqual(Object.keys(payload), ["articles"]);
  const urls = payload.articles.map(article => article.url);
  assert.equal(payload.articles.length, 8);
  assert.equal(new Set(urls).size, urls.length);
  assert.ok(urls.every(value => sources.some(source => source.url === value)));
  assert.ok(!urls.includes(url(11)) && !urls.includes(url(10)) && !urls.includes(url(12)));
  assert.deepEqual(payload.articles.map(article => article.relevance_score), [95, 90, 80, 70, 60, 50, 40, 30]);
  assert.deepEqual(payload.articles[1], {
    url: url(9), title: "Title 9", summary: "Summary 9", source: "Example publication", published_at: "2026-11-10", relevance_score: 90,
    score_reasons: ["Relevant to cloud architecture"], relevance_reasons: JSON.parse(reasons),
  });
  assert.deepEqual(payload.articles[0].score_reasons, []);
  assert.equal(JSON.stringify({ records, sources }), before);
});

test("sends one or two eligible articles to Claude and skips Claude only when none are eligible", () => {
  const { selection, payload } = pipeline(records.slice(0, 2));
  assert.equal(selection.outcome, "ready");
  assert.deepEqual(payload[0].json.articles.map(article => article.url), [url(1), url(0)]);
  const empty = pipeline([records[11]]);
  assert.equal(empty.selection.outcome, "no_candidates");
  assert.deepEqual(empty.payload, []);
});

const claude = workflow.nodes.find(node => node.name === "Generate Action Proposals - Claude");
const template = briefing.nodes.find(node => node.name === "Generate Structured Briefing — Claude");
const requestBody = evidence => JSON.parse(new Function("$json", `return (${claude.parameters.jsonBody.slice(3, -2)});`)(evidence));
const evidence = () => pipeline().payload[0].json;
const response = (result, overrides = {}) => ({ type: "message", role: "assistant", model: "claude-test", id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }], ...overrides });
const extract = (result, overrides) => new Function("$input", code(workflow, "Extract Claude Response"))({ all: () => [{ json: response(result, overrides) }] })[0].json;
const validate = (result, overrides) => new Function("$input", "$", code(workflow, "Validate Action Proposals"))(
  { first: () => ({ json: extract(result, overrides) }) },
  name => ({ first: () => ({ json: { "Build Evidence Payload": evidence() }[name] }) }),
)[0].json;
const normalize = batch => new Function("$input", "$now", code(workflow, "Normalize Action Fields"))(
  { first: () => ({ json: batch }) }, { toMillis: () => Date.parse("2026-11-17T17:00:00Z") },
).map(item => item.json);
const action = (overrides = {}) => ({
  source_url: url(9), source_title: "Title 9", action_title: "Evaluate cloud architecture impact",
  action_description: "Assess the platform roadmap impact.", domain: "cloud_platform", action_type: "evaluate", priority: "medium",
  rationale: "The summary describes a relevant platform change.", acceptance_criteria: [
    "List at least three affected platform capabilities.",
    "Compare each capability against the current platform roadmap.",
    "Publish a recommendation with an owner and review date.",
  ], ...overrides,
});

test("Claude request reuses the briefing call with a strict action contract", () => {
  assert.equal(workflow.connections["Build Evidence Payload"].main[0][0].node, claude.name);
  assert.equal(workflow.connections[claude.name].main[0][0].node, "Extract Claude Response");
  for (const key of ["method", "url", "authentication", "nodeCredentialType", "headerParameters", "specifyBody"]) assert.deepEqual(claude.parameters[key], template.parameters[key]);
  assert.deepEqual(claude.credentials, template.credentials);
  assert.equal(claude.type, template.type);
  const payload = evidence();
  const body = requestBody(payload);
  assert.match(body.system, /no more than three high-value actions/);
  assert.match(body.system, /Do not assign people or invent due dates/);
  assert.ok(body.messages[0].content.endsWith(JSON.stringify(payload)));
  const schema = body.output_config.format.schema;
  const item = schema.properties.actions.items;
  for (const object of [schema, item]) {
    assert.equal(object.additionalProperties, false);
    assert.deepEqual(object.required, Object.keys(object.properties));
  }
  assert.deepEqual(item.properties.domain.enum, ["cloud_platform", "ai_engineering", "cybersecurity", "data_engineering", "other"]);
  assert.deepEqual(item.properties.action_type.enum, ["investigate", "evaluate", "prepare_recommendation", "monitor"]);
  assert.deepEqual(item.properties.priority.enum, ["high", "medium", "low"]);
  assert.ok(!/assignee|due_date|jira/i.test(JSON.stringify(schema)));
});

test("extracts the text of a completed Claude message only", () => {
  assert.deepEqual(extract("{}"), { response_text: "{}", response_metadata: { model: "claude-test", message_id: "msg_1", stop_reason: "end_turn" } });
  assert.throws(() => extract("{}", { stop_reason: "max_tokens" }), /did not complete/);
  assert.throws(() => extract("{}", { content: [{ type: "refusal" }] }), /refused/);
  assert.throws(() => extract("{}", { type: "error", error: { message: "overloaded" } }), /API returned an error/);
});

test("accepts up to three grounded actions and an explained empty result", () => {
  const result = validate({ actions: [action(), action({ source_url: url(8), source_title: "Title 8", action_type: "monitor" }), action({ source_url: url(7), source_title: "Title 7" })], no_action_reason: "" });
  assert.equal(result.outcome, "actions_proposed");
  assert.equal(result.action_count, 3);
  assert.deepEqual(validate({ actions: [], no_action_reason: "Evidence is too thin." }), {
    outcome: "no_action", action_count: 0, actions: [], no_action_reason: "Evidence is too thin.",
    response_metadata: { model: "claude-test", message_id: "msg_1", stop_reason: "end_turn" },
  });
});

test("rejects the whole batch when any action fails validation", () => {
  const withValid = bad => ({ actions: [action(), bad], no_action_reason: "" });
  const cases = [
    ["not json", /not valid JSON/],
    [{ actions: [] }, /missing: no_action_reason/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", rationale: undefined })), /missing: rationale/],
    [{ actions: [action(), action({ source_url: url(8), source_title: "Title 8" }), action({ source_url: url(7), source_title: "Title 7" }), action({ source_url: url(6), source_title: "Title 6" })], no_action_reason: "" }, /at most three/],
    [withValid(action({ source_url: "https://example.org/other" })), /not in the research evidence/],
    [withValid(action({ action_title: "Monitor adoption" })), /duplicates the source_url/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", domain: "finance" })), /invalid domain/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", action_type: "implement" })), /invalid action_type/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", priority: "urgent" })), /invalid priority/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", action_title: " " })), /action_title must be a non-empty/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", action_description: "" })), /action_description must be a non-empty/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", rationale: "" })), /rationale must be a non-empty/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", acceptance_criteria: ["Only one"] })), /exactly three acceptance criteria/],
    [withValid(action({ source_url: url(8), source_title: "Invented title" })), /source_title/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", action_title: "Read this article" })), /generic/],
    [withValid(action({ source_url: url(8), source_title: "Title 8", assignee: "someone" })), /unexpected properties: assignee/],
    [{ actions: [], no_action_reason: "" }, /no_action_reason/],
  ];
  for (const [result, message] of cases) assert.throws(() => validate(result), message);
});

test("normalizes each action with a shared timestamp and a SHA-256 key of the source URL", () => {
  const batch = validate({ actions: [action({ action_title: " Evaluate impact ", acceptance_criteria: [" Document the impact ", " Compare three options ", " Publish a recommendation "] }), action({ source_url: url(8), source_title: "Title 8" })], no_action_reason: "" });
  const actions = normalize(batch);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions[0], {
    source_url: url(9), action_title: "Evaluate impact",
    domain: "cloud_platform", action_type: "evaluate", priority: "medium",
    acceptance_criteria: ["Document the impact", "Compare three options", "Publish a recommendation"], executed_at: "2026-11-17T17:00:00.000Z",
  });
  assert.equal(actions[1].executed_at, actions[0].executed_at);
  assert.deepEqual(normalize(validate({ actions: [], no_action_reason: "Nothing actionable." })), []);

  const keyNode = workflow.nodes.find(node => node.name === "Generate Action Key");
  assert.equal(workflow.connections["Normalize Action Fields"].main[0][0].node, keyNode.name);
  assert.equal(keyNode.type, "n8n-nodes-base.crypto");
  assert.deepEqual(keyNode.parameters, { action: "hash", type: "SHA256", value: "={{ $json.source_url.trim() }}", dataPropertyName: "action_key", encoding: "hex" });
  const key = value => crypto.createHash("sha256").update(value.trim()).digest("hex");
  assert.equal(key(` ${url(9)} `), key(url(9)));
  assert.notEqual(key(url(9)), key(url(8)));
});

const node = name => workflow.nodes.find(item => item.name === name);
const nodeRun = (name, input, sources) => new Function("$input", "$", code(workflow, name))(
  { first: () => ({ json: input }), all: () => [{ json: input }] },
  source => ({ item: { json: [sources[source]].flat()[0] }, first: () => ({ json: [sources[source]].flat()[0] }), all: () => [sources[source]].flat().map(json => ({ json })) }),
);
const project = { id: "10000", key: "SCRUM", name: "Research Intelligence Lab" };
const issueTypes = { issueTypes: [{ id: "10003", name: "Subtask", subtask: true }, { id: "10001", name: "Task", subtask: false }, { id: "10002", name: "Epic", subtask: false }] };
const resolveTask = (overrides = {}) => nodeRun("Resolve Task Issue Type", issueTypes, { "Jira - Get Project": { ...project, ...overrides } });
const priorityField = { fieldId: "priority", allowedValues: [{ id: "1", name: "High" }, { id: "3", name: "Medium" }, { id: "4", name: "Low" }] };
const taskFields = (omit = []) => ({ fields: [{ fieldId: "summary" }, { fieldId: "description" }, { fieldId: "assignee" }, { fieldId: "labels" }, priorityField, { fieldId: "duedate" }].filter(field => !omit.includes(field.fieldId)) });
const me = { accountId: "acc-me", displayName: "Robayet" };
const verifyContext = ({ omit = [], assignable = [me, { accountId: "acc-other" }] } = {}) => nodeRun("Verify Jira Context", { ...me, active: true }, {
  "Jira - Get Task Fields": taskFields(omit), "Resolve Task Issue Type": resolveTask()[0].json, "Jira - Get Current User": me, "Jira - Get Assignable Users": assignable, "Jira - Get Owner": { ...me, active: true },
})[0].json;
const sha = value => crypto.createHash("sha256").update(value.trim()).digest("hex");
const jiraAction = (index, overrides = {}) => ({
  source_url: url(index), action_title: `Evaluate ${index}`, domain: "cloud_platform", action_type: "evaluate", priority: "medium",
  acceptance_criteria: ["Document the impact", "Compare three options", "Publish a recommendation"], executed_at: "2026-11-17T23:30:00.000Z", action_key: sha(url(index)), ...overrides,
});
const adf = (...lines) => ({ type: "doc", version: 1, content: lines.map(line => ({ type: "paragraph", content: [{ type: "text", text: line }] })) });
const issue = (key, status, description, fields = {}) => ({ key, fields: { status: { name: status, statusCategory: { key: { "To Do": "new", "In Progress": "indeterminate", Done: "done" }[status] } }, description, updated: "2026-11-18T10:00:00.000+0000", ...fields } });
const managed = index => adf("[n8n-managed:start] old", `Research-Key: ${sha(url(index))}`, "[n8n-managed:end]");
const plan = (actions, issues, context = verifyContext(), logs = []) => nodeRun("Build Jira Change Plan", {}, {
  "Jira - Find Existing Research Actions": { issues, isLast: true },
  "Read Research Action Log": logs,
  "Verify Jira Context": context,
  "Validate Action Proposals": { actions: actions.map(item => ({ source_url: item.source_url, source_title: `Title ${item.source_url.split("-").pop()}`, action_description: "Assess impact.", rationale: "Relevant." })) },
  "Generate Action Key": actions,
}).map(item => item.json);

test("Jira reads use the Jira credential and search the research-action label", () => {
  const jira = workflow.nodes.filter(item => item.name.startsWith("Jira - "));
  for (const item of jira) {
    if (["Jira - Create Issue", "Jira - Update Issue", "Jira - Set Due Date", "Jira - Verify Issue", "Jira - Reconcile Uncertain Create", "Jira - Skip Existing Issue"].includes(item.name)) continue;
    assert.equal(item.executeOnce, true, item.name);
    if (item.type === "n8n-nodes-base.httpRequest") {
      assert.equal(item.parameters.nodeCredentialType, "jiraSoftwareCloudApi");
      assert.match(item.parameters.url, /^=?https:\/\/robayetcse\.atlassian\.net\/rest\/api\/3\//);
      assert.ok([undefined, "GET"].includes(item.parameters.method) || item.name === "Jira - Find Existing Research Actions" || item.name === "Jira - Recheck Existing Research Actions", item.name);
    }
  }
  assert.match(node("Jira - Get Project").parameters.url, /\/project\/SCRUM$/);
  assert.match(node("Jira - Get Task Fields").parameters.url, /issuetypes\/\{\{ \$json\.task_issue_type\.id \}\}/);
  assert.match(node("Jira - Get Assignable Users").parameters.url, /user\/assignable\/search\?project=SCRUM/);
  assert.deepEqual({ ...node("Jira - Get Owner").parameters, accountId: undefined }, { jiraVersion: "cloud", resource: "user", operation: "get", accountId: undefined, additionalFields: {} });
  const search = node("Jira - Find Existing Research Actions");
  assert.equal(search.parameters.method, "POST");
  assert.match(search.parameters.url, /\/rest\/api\/3\/search\/jql$/);
  const searchBody = new Function("$", `return (${search.parameters.jsonBody.slice(3, -2)});`)(
    () => ({ all: () => [{ json: { action_key: sha(url(0)) } }] }),
  );
  assert.deepEqual(JSON.parse(searchBody), {
    jql: `project = SCRUM AND (labels = research-action OR description ~ "${sha(url(0))}" )`,
    fields: ["summary", "description", "status", "assignee", "priority", "duedate", "labels", "updated"],
    maxResults: 100,
  });
  assert.equal(node("Jira - Recheck Existing Research Actions").parameters.jsonBody, search.parameters.jsonBody);
  assert.equal(node("Request Jira Action Approval").parameters.operation, "sendAndWait");
  assert.equal(node("Request Jira Action Approval").parameters.sendTo, "={{ $json.recipient }}");
  assert.equal(node("Request Jira Action Approval").parameters.subject, "={{ $json.subject }}");
  assert.deepEqual(node("Request Jira Action Approval").parameters.approvalOptions.values, {
    approvalType: "double", approveLabel: "Approve", disapproveLabel: "Reject",
  });
  assert.equal(node("Request Jira Action Approval").credentials.gmailOAuth2.id, briefing.nodes.find(item => item.name === "Request Gmail Approval").credentials.gmailOAuth2.id);
  assert.equal(node("Jira - Update Issue").parameters.method, "PUT");
  assert.equal(workflow.settings.timezone, "Europe/Stockholm");
});

test("verifies the SCRUM project, Task fields and an assignable owner", () => {
  assert.deepEqual(resolveTask()[0].json.task_issue_type, { id: "10001", name: "Task" });
  assert.throws(() => resolveTask({ name: "Other" }), /project mismatch/);
  assert.throws(() => nodeRun("Resolve Task Issue Type", { issueTypes: [] }, { "Jira - Get Project": project }), /exactly one/);

  const context = verifyContext();
  assert.deepEqual(context.supports, { priority: true, duedate: true });
  assert.deepEqual(context.priorities.high, { id: "1", name: "High" });
  assert.deepEqual(new Set(Object.values(context.owner_by_domain)), new Set(["acc-me"]));
  assert.equal(verifyContext({ omit: ["duedate"] }).supports.duedate, false);
  assert.throws(() => verifyContext({ omit: ["assignee"] }), /required fields: assignee/);
  assert.throws(() => verifyContext({ assignable: [{ accountId: "acc-other" }] }), /not assignable/);
});

test("plans creates with owner and Stockholm due dates by priority", () => {
  const actions = ["high", "medium", "low"].map((priority, index) => jiraAction(index, { priority }));
  const result = plan(actions, []);
  assert.deepEqual(result.map(item => [item.operation, item.due_date_policy.execution_date, item.due_date_policy.due_date]), [
    ["create", "2026-11-18", "2026-11-21"], ["create", "2026-11-18", "2026-11-25"], ["create", "2026-11-18", "2026-12-02"],
  ]);
  const { fields } = result[0].jira_request.body;
  assert.equal(result[0].jira_request.path, "/rest/api/3/issue");
  assert.deepEqual([fields.project, fields.issuetype, fields.labels, fields.assignee, fields.priority, fields.duedate], [{ id: "10000" }, { id: "10001" }, ["research-action"], { accountId: "acc-me" }, { id: "1" }, "2026-11-21"]);
  const text = JSON.stringify(fields.description);
  assert.ok(text.includes(`Research-Key: ${actions[0].action_key}`) && text.includes(`"href":"${url(0)}"`));
  for (const item of result) assert.equal(item.owner_policy.account_id, "acc-me");

  const noDue = plan([jiraAction(0)], [], verifyContext({ omit: ["duedate"] }))[0];
  assert.equal("duedate" in noDue.jira_request.body.fields, false);
  assert.equal(noDue.due_date_policy.source, "omitted_field_unavailable");
});

test("updates To Do issues only inside the managed section and protects active work", () => {
  const human = adf("Human notes");
  const toDo = issue("SCRUM-1", "To Do", { ...managed(0), content: [...human.content, ...managed(0).content, ...adf("Human footer").content] }, { assignee: { accountId: "acc-other", displayName: "Other" } });
  const result = plan([jiraAction(0), jiraAction(1), jiraAction(2), jiraAction(3)], [
    toDo, issue("SCRUM-2", "In Progress", managed(1)), issue("SCRUM-3", "Done", managed(2)), issue("SCRUM-4", "To Do", adf(`Mentions ${sha(url(3)).slice(0, 10)}`)),
  ]);
  assert.deepEqual(result.map(item => [item.operation, item.issue_key]), [["update", "SCRUM-1"], ["skip", "SCRUM-2"], ["skip", "SCRUM-3"], ["create", null]]);
  const update = result[0];
  assert.equal(update.jira_request.method, "PUT");
  assert.deepEqual(Object.keys(update.jira_request.body.fields), ["description", "summary", "priority", "duedate"]);
  const content = update.jira_request.body.fields.description.content;
  assert.equal(content[0].content[0].text, "Human notes");
  assert.equal(content.at(-1).content[0].text, "Human footer");
  assert.equal(JSON.stringify(content).includes("old"), false);
  assert.equal(update.owner_policy.source, "preserved_existing_assignee");
  assert.equal(result[1].jira_request, null);
  assert.equal(result[0].existing_updated, "2026-11-18T10:00:00.000+0000");
});

test("stops for duplicate matches, malformed managed sections and unpaginated search", () => {
  assert.throws(() => plan([jiraAction(0)], [issue("SCRUM-1", "To Do", managed(0)), issue("SCRUM-2", "Done", managed(0))]), /manual reconciliation: SCRUM-1\/SCRUM-2/);
  assert.throws(() => plan([jiraAction(0)], [issue("SCRUM-1", "To Do", adf(`Research-Key: ${sha(url(0))}`))]), /markers are missing/);
  assert.throws(() => nodeRun("Build Jira Change Plan", {}, {
    "Verify Jira Context": verifyContext(), "Read Research Action Log": [], "Jira - Find Existing Research Actions": { issues: [], isLast: false, nextPageToken: "x" },
  }), /paginate/);
});

const makePreview = items => new Function("$input", "$workflow", "$execution", code(workflow, "Build Approval Preview"))(
  { all: () => items.map(json => ({ json })) },
  { id: "workflow-test" },
  { id: "execution-test" },
)[0].json;
const revalidate = (preview, issues) => new Function("$input", "$", code(workflow, "Revalidate Jira State"))(
  { first: () => ({ json: { issues, isLast: true } }) },
  name => ({ first: () => ({ json: {
    "Build Approval Preview": preview,
    "Interpret Jira Approval": { responded_at: "2026-11-18T10:30:00.000Z" },
  }[name] }) }),
)[0].json;

test("builds a complete approval preview with three criteria and the Week 6 Gmail mechanism", () => {
  const planned = plan([jiraAction(0)], []);
  const preview = makePreview(planned);
  assert.equal(preview.recipient, "robayet.cse@gmail.com");
  assert.equal(preview.subject, "[Week 7] Review proposed Research Actions — Jira");
  assert.match(preview.html, /Planned operation:<\/strong> CREATE/);
  assert.match(preview.html, new RegExp(url(0).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const criterion of planned[0].acceptance_criteria) assert.ok(preview.html.includes(criterion));
  assert.equal(preview.status, "pending");
  assert.equal(preview.plan.length, 1);
  assert.equal(node("Request Jira Action Approval").onError, "continueErrorOutput");
  const unavailableDue = makePreview(plan([jiraAction(0)], [], verifyContext({ omit: ["duedate"] })));
  assert.match(unavailableDue.html, /Not writable in Jira \(calculated 2026-11-25\)/);

  const audit = workflow.nodes.filter(item => item.name.includes("Audit") || item.name.includes("Approval Decision"));
  assert.ok(audit.filter(item => item.type === "n8n-nodes-base.dataTable").length >= 5);
  assert.ok(audit.some(item => item.name === "Save Jira Approval Decision" && item.parameters.operation === "upsert"));
  for (const [write, read] of [
    ["Create Approval Audit Record", "Read Approval Audit Record"],
    ["Save Jira Approval Decision", "Read Jira Approval Decision"],
    ["Mark Jira Execution Started", "Read Jira Execution Started"],
  ]) {
    assert.equal(node(read).parameters.operation, "get");
    assert.equal(workflow.connections[write].main[0][0].node, read);
  }
});

test("an empty PUT response leads to a Jira read, not a successful audit receipt", () => {
  const a = plan([jiraAction(0)], [issue("SCRUM-11", "To Do", managed(0))])[0];
  const result = nodeRun("Prepare Jira Verification", {}, { "Prepare Jira Operation": a })[0].json;
  assert.equal(result.issue_key, "SCRUM-11");
  assert.equal(result.can_verify, true);
  assert.equal(result.action_status, undefined);
  assert.equal(workflow.connections["Has Jira Verification Key"].main[0][0].node, "Set Jira Verification Target");
  assert.equal(workflow.connections["Set Jira Verification Target"].main[0][0].node, "Jira - Verify Issue");
});

test("revalidates the Jira state after approval and blocks newly appeared duplicates", () => {
  const create = makePreview(plan([jiraAction(0)], []));
  const unchanged = revalidate(create, []);
  assert.equal(unchanged.revalidated, true);
  assert.equal(unchanged.recalculated_plan[0].operation, "create");

  const duplicate = revalidate(create, [issue("SCRUM-10", "To Do", managed(0))]);
  assert.equal(duplicate.revalidated, false);
  assert.equal(duplicate.recalculated_plan[0].operation, "update");
  assert.match(duplicate.stale_reasons[0].reason, /matching Jira issue appeared/);

  const existing = issue("SCRUM-11", "To Do", managed(0));
  const updatePreview = makePreview(plan([jiraAction(0)], [existing]));
  const updateSame = revalidate(updatePreview, [existing]);
  assert.equal(updateSame.revalidated, true);
  assert.equal(updateSame.recalculated_plan[0].operation, "update");

  const moved = issue("SCRUM-11", "In Progress", managed(0), { updated: "2026-11-18T11:00:00.000+0000" });
  const updateStale = revalidate(updatePreview, [moved]);
  assert.equal(updateStale.revalidated, false);
  assert.equal(updateStale.recalculated_plan[0].operation, "skip");
  assert.ok(updateStale.stale_reasons.some(item => /updated timestamp changed/.test(item.reason)));
});

test("rejection and stale approval cannot reach Jira mutation; writes require the second Jira read", () => {
  const reachable = (from, target) => {
    const seen = new Set([from]);
    const pending = [from];
    while (pending.length) {
      const current = pending.shift();
      if (current === target) return true;
      for (const output of workflow.connections[current]?.main ?? []) {
        for (const edge of output ?? []) {
          if (!seen.has(edge.node)) {
            seen.add(edge.node);
            pending.push(edge.node);
          }
        }
      }
    }
    return false;
  };
  for (const mutation of ["Jira - Create Issue", "Jira - Update Issue", "Jira - Set Due Date"]) {
    assert.equal(reachable("Was Jira Action Approved", mutation), true);
    assert.equal(reachable("Audit Rejection", mutation), false);
    assert.equal(reachable("Audit Stale Approval", mutation), false);
    assert.equal(reachable("Was Jira Approval Fresh", mutation), true);
    assert.equal(reachable("Verify Jira Approval Decision", mutation), true);
  }
  assert.equal(workflow.connections["Was Jira Action Approved"].main[1][0].node, "Audit Rejection");
  assert.equal(workflow.connections["Was Jira Approval Fresh"].main[1][0].node, "Audit Stale Approval");
  assert.equal(workflow.connections["Was Jira Approval Fresh"].main[0][0].node, "Prepare Jira Execution Start");
  assert.equal(workflow.connections["Prepare Jira Execution Start"].main[0][0].node, "Mark Jira Execution Started");
  assert.equal(workflow.connections["Jira - Recheck Existing Research Actions"].main[0][0].node, "Revalidate Jira State");
  assert.equal(workflow.connections["Verify Jira Execution Started"].main[0][0].node, "Prepare Approved Mutations");
});

const evaluate = (value, input) => {
  if (typeof value === "string" && value.startsWith("={{")) return new Function("$json", `return (${value.slice(3, -2)});`)(input);
  if (Array.isArray(value)) return value.map(item => evaluate(item, input));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluate(item, input)]));
  return value;
};
const withExecution = a => ({ ...a, execution_id: "exec", audit_id: "wf:exec" });
const createPlan = () => withExecution(plan([jiraAction(0)], [])[0]);
const verifiedIssue = a => ({
  key: a.issue_key || "SCRUM-13",
  fields: {
    ...a.jira_request.body.fields, project,
    assignee: { accountId: a.owner_policy.account_id },
    priority: { ...a.jira_request.body.fields.priority, name: "Medium" },
  },
});
const verifyResult = (a, result, target = {}) => nodeRun("Verify Jira Issue Fields", result, {
  "Prepare Jira Operation": a, "Verify Jira Context": verifyContext(),
  "Set Jira Verification Target": { ...a, issue_key: a.issue_key || "SCRUM-13", ...target },
})[0].json;

test("native Jira create contains research context and avoids unsupported due-date custom fields", () => {
  const a = createPlan();
  const params = evaluate(node("Jira - Create Issue").parameters, a);
  assert.equal(node("Jira - Create Issue").type, "n8n-nodes-base.jira");
  assert.equal(params.resource, "issue");
  assert.equal(params.operation, "create");
  assert.equal(params.project.value, project.id);
  assert.equal(params.issueType.value, "10001");
  assert.equal(params.summary, a.action_title);
  const f = params.additionalFields;
  for (const text of [
    "--- n8n MANAGED SECTION START ---", "--- n8n MANAGED SECTION END ---",
    `Research-Key: ${a.action_key}`, a.source_url, a.source_title, a.action_description,
    a.rationale, ...a.acceptance_criteria,
  ]) assert.ok(f.description.includes(text), text);
  assert.equal(f.assignee.value, a.owner_mapping_account_id);
  assert.deepEqual(f.labels, ["research-action"]);
  assert.equal(f.priority.value, "3");
  assert.equal("customFieldsUi" in f, false);
  const noOptional = withExecution(plan([jiraAction(0)], [], verifyContext({ omit: ["duedate", "priority"] }))[0]);
  const optionalFields = evaluate(node("Jira - Create Issue").parameters.additionalFields, noOptional);
  assert.equal("customFieldsUi" in optionalFields, false);
  assert.equal(optionalFields.priority.value, "");
});

test("finalizes only a new verified create's missing due date, then requires read-back", () => {
  const a = createPlan(), created = verifiedIssue(a);
  created.fields.status = { statusCategory: { key: "new" } };
  delete created.fields.duedate;
  const pending = verifyResult(a, created);
  assert.equal(pending.action_status, "FINALIZING");
  assert.equal(pending.needs_due_date, true);
  assert.throws(() => nodeRun("Prepare Action Execution Log", pending, {}), /Unverified/);
  const request = evaluate(node("Jira - Set Due Date").parameters, pending);
  assert.equal(request.method, "PUT");
  assert.equal(request.url, "https://robayetcse.atlassian.net/rest/api/3/issue/SCRUM-13");
  assert.deepEqual(JSON.parse(request.jsonBody), { fields: { duedate: "2026-11-25" } });
  const restored = nodeRun("Restore Jira Finalization Target", {}, { "Verify Jira Issue Fields": pending })[0].json;
  assert.equal(restored.due_date_finalization_attempted, true);
  assert.equal(verifyResult(a, created, restored).action_status, "FAILED");
  created.fields.duedate = "2026-11-25";
  assert.equal(verifyResult(a, created, restored).action_status, "CREATED");
  assert.equal(verifyResult(a, created, restored).needs_due_date, false);
  for (const category of ["indeterminate", "done", undefined]) {
    created.fields.status.statusCategory.key = category;
    delete created.fields.duedate;
    assert.equal(verifyResult(a, created).needs_due_date, false);
  }
  created.fields.status.statusCategory.key = "new";
  created.fields.summary = "Human edit";
  assert.equal(verifyResult(a, created).needs_due_date, false);
  assert.equal(verifyResult({ ...a, operation: "update" }, created).needs_due_date, false);
  const noDue = withExecution(plan([jiraAction(0)], [], verifyContext({ omit: ["duedate"] }))[0]);
  assert.equal(verifyResult(noDue, verifiedIssue(noDue)).needs_due_date, false);
});

test("due-date failures retain the created key and recovery cannot schedule another create", () => {
  const a = createPlan();
  const target = { ...a, issue_key: "SCRUM-13", needs_due_date: true };
  const captured = nodeRun("Capture Jira Due Date Error", { error: "timeout" }, { "Verify Jira Issue Fields": target })[0].json;
  const failed = nodeRun("Prepare Jira Failure", captured, { "Prepare Jira Operation": a })[0].json;
  assert.equal(failed.issue_key, "SCRUM-13");
  assert.equal(failed.action_status, "FAILED");
  assert.match(failed.last_error, /due-date update failed.*SCRUM-13.*timeout/);
  assert.equal(node("Jira - Set Due Date").retryOnFail, false);
  assert.equal(workflow.connections["Jira - Set Due Date"].main[1][0].node, "Capture Jira Due Date Error");
  assert.equal(workflow.connections["Restore Jira Finalization Target"].main[0][0].node, "Set Jira Verification Target");
  const seen = new Set(), pending = ["Needs Jira Due Date"];
  while (pending.length) {
    const name = pending.pop();
    if (seen.has(name) || name === "Loop Over Items") continue;
    seen.add(name);
    for (const edges of workflow.connections[name]?.main ?? []) for (const edge of edges) pending.push(edge.node);
  }
  assert.equal(seen.has("Jira - Create Issue"), false);
  const reconciled = nodeRun("Resolve Uncertain Jira Create", {
    issues: [{ key: "SCRUM-13", fields: { description: adf(`Research-Key: ${a.action_key}`) } }], isLast: true,
  }, { "Prepare Jira Operation": a })[0].json;
  const actual = verifiedIssue(a);
  actual.fields.status = { statusCategory: { key: "new" } };
  delete actual.fields.duedate;
  assert.equal(verifyResult(a, actual, reconciled).needs_due_date, true);
});

test("changes a To Do assignee only for a changed owner mapping and still requires fresh approval", () => {
  const existing = issue("SCRUM-15", "To Do", managed(0), {
    assignee: { accountId: "human-owner" }, summary: "Old summary", duedate: "2026-11-01",
  });
  const previous = { action_key: sha(url(0)), action_status: "CREATED", owner_mapping_account_id: "old-mapping", created_at: "2026-10-01T10:00:00Z" };
  const changed = plan([jiraAction(0)], [existing], verifyContext(), [previous])[0];
  assert.deepEqual(changed.jira_request.body.fields.assignee, { accountId: "acc-me" });
  assert.equal(changed.owner_policy.source, "owner_mapping_changed");
  assert.equal(changed.jira_request.body.fields.duedate, "2026-11-25");
  assert.equal(changed.jira_request.body.fields.summary, "Evaluate 0");
  assert.deepEqual(changed.jira_request.body.fields.priority, { id: "3" });
  assert.equal(changed.action_log_created_at, previous.created_at);
  const unchanged = plan([jiraAction(0)], [existing], verifyContext(), [{ ...previous, owner_mapping_account_id: "acc-me" }])[0];
  assert.equal("assignee" in unchanged.jira_request.body.fields, false);
  assert.equal(unchanged.owner_policy.account_id, "human-owner");
  const changedAfterApproval = revalidate(makePreview([changed]), [{ ...existing, fields: { ...existing.fields, updated: "2026-11-18T11:00:00Z" } }]);
  assert.equal(changedAfterApproval.revalidated, false);
});

test("requires every Jira verification field before recording CREATED or UPDATED", () => {
  const a = createPlan();
  const result = verifiedIssue(a);
  const success = verifyResult(a, result);
  assert.equal(success.action_status, "CREATED");
  for (const [label, change] of [
    ["issue key", issue => { issue.key = "OTHER-1"; }],
    ["issue key", issue => { issue.key = "SCRUM-99"; }],
    ["project", issue => { issue.fields.project = { id: "other", key: "OTHER" }; }],
    ["summary", issue => { issue.fields.summary = "Unexpected"; }],
    ["assignee", issue => { issue.fields.assignee = null; }],
    ["priority", issue => { issue.fields.priority = { id: "1" }; }],
    ["due date", issue => { issue.fields.duedate = "2026-12-01"; }],
    ["source URL", issue => { issue.fields.description = adf(`Research-Key: ${a.action_key}`); }],
  ]) {
    const changed = structuredClone(result);
    change(changed);
    const failure = verifyResult(a, changed);
    assert.equal(failure.action_status, "FAILED", label);
    assert.ok(failure.last_error.includes(label), label);
  }
  const update = withExecution(plan([jiraAction(0)], [issue("SCRUM-12", "To Do", managed(0))])[0]);
  assert.equal(verifyResult(update, verifiedIssue(update)).action_status, "UPDATED");
});

test("Jira REST v2 round-trip markers allow due-date finalization and preserve outside ADF on rerun", () => {
  const a = createPlan(), created = verifiedIssue(a);
  const nativeParagraph = { type: "paragraph", content: [
    { type: "text", text: "\u2014 n8n MANAGED SECTION START \u2014" }, { type: "hardBreak" },
    { type: "text", text: `Research-Key: ${a.action_key}` }, { type: "hardBreak" },
    { type: "text", text: "Source URL: " },
    { type: "text", text: a.source_url, marks: [{ type: "link", attrs: { href: a.source_url } }] },
    { type: "hardBreak" }, { type: "text", text: "\u2014 n8n MANAGED SECTION END \u2014" },
  ] };
  const [before, after] = adf("Human prefix", "Human suffix").content;
  created.fields.description = { type: "doc", version: 1, content: [before, nativeParagraph, after] };
  created.fields.status = { name: "To Do", statusCategory: { key: "new" } };
  created.fields.updated = "2026-11-18T12:00:00Z";
  delete created.fields.duedate;
  assert.equal(verifyResult(a, created).action_status, "FINALIZING");
  created.fields.duedate = a.jira_request.body.fields.duedate;
  assert.equal(verifyResult(a, created).action_status, "CREATED");
  const [updated] = plan([jiraAction(0)], [created]);
  assert.equal(updated.operation, "update");
  const content = updated.jira_request.body.fields.description.content;
  assert.deepEqual([content[0], content.at(-1)], [before, after]);
  const wrongSource = structuredClone(created);
  wrongSource.fields.description.content[1].content[5].text = "https://example.com/other";
  assert.equal(verifyResult(a, wrongSource).action_status, "FAILED");
  const unsafeBoundary = structuredClone(created);
  unsafeBoundary.fields.description.content[1].content.unshift({ type: "text", text: "Human text" }, { type: "hardBreak" });
  assert.throws(() => plan([jiraAction(0)], [unsafeBoundary]), /markers are missing or malformed/);
});

test("reconciles an uncertain create only with one exact key match and never retries a POST automatically", () => {
  const a = createPlan();
  const sources = { "Prepare Jira Operation": a };
  const exact = { key: "SCRUM-13", fields: { description: adf(`Research-Key: ${a.action_key}`) } };
  const found = nodeRun("Resolve Uncertain Jira Create", { issues: [exact], isLast: true }, sources)[0].json;
  assert.equal(found.can_verify, true);
  assert.equal(found.issue_key, exact.key);
  for (const search of [
    { issues: [], isLast: true }, { issues: [exact, { ...exact, key: "SCRUM-14" }], isLast: true },
    { issues: [exact], isLast: false, nextPageToken: "more" }, { error: "timeout" },
    { issues: [{ ...exact, fields: { description: adf(`Not Research-Key: ${a.action_key}`) } }], isLast: true },
  ]) {
    const unresolved = nodeRun("Resolve Uncertain Jira Create", search, sources)[0].json;
    assert.equal(unresolved.can_verify, false);
    assert.ok(unresolved.last_error);
    const failed = nodeRun("Prepare Jira Failure", unresolved, sources)[0].json;
    assert.equal(failed.action_status, "FAILED");
    const row = nodeRun("Prepare Action Execution Log", failed, {})[0].json;
    assert.equal(row.action_status, "FAILED");
    assert.match(row.last_error, /manual reconciliation/);
  }
  assert.equal(node("Jira - Create Issue").retryOnFail, false);
  assert.equal(workflow.connections["Jira - Create Issue"].main[1][0].node, "Jira - Reconcile Uncertain Create");
  assert.equal(workflow.connections["Reconciled Jira Create"].main[1][0].node, "Prepare Jira Failure");
});

test("logs skips without mutations and preserves the actual Jira owner, priority and due date", () => {
  const prior = { action_key: sha(url(0)), action_status: "UPDATED", owner_mapping_account_id: "old-rule", created_at: "original" };
  const a = withExecution(plan([jiraAction(0)], [issue("SCRUM-8", "In Progress", managed(0), {
    assignee: { accountId: "human-owner" }, priority: { name: "High" }, duedate: "2026-12-01",
  })], verifyContext(), [prior])[0]);
  const skipped = nodeRun("Jira - Skip Existing Issue", a, { "Prepare Jira Operation": a })[0].json;
  const row = nodeRun("Prepare Action Execution Log", skipped, {})[0].json;
  assert.equal(row.operation, "Skip");
  assert.equal(row.action_status, "SKIPPED");
  assert.equal(row.owner_account_id, "human-owner");
  assert.equal(row.owner_mapping_account_id, "old-rule");
  assert.equal(row.priority, "High");
  assert.equal(row.due_date, "2026-12-01");
  assert.equal(row.created_at, "original");
  assert.equal(a.jira_request, null);
});

test("per-action lifecycle upserts by key, preserves created_at and blocks unresolved reruns", () => {
  const a = createPlan();
  const preview = makePreview([a]);
  const pending = nodeRun("Prepare Action Approval Log", preview, { "Build Approval Preview": preview })[0].json;
  assert.equal(pending.action_status, "AWAITING_APPROVAL");
  assert.equal(pending.created_at, a.action_log_created_at);
  for (const decision of ["approved", "rejected"]) {
    const row = nodeRun("Prepare Action Decision Log", {}, { "Verify Jira Approval Decision": { ...preview, decision } })[0].json;
    assert.equal(row.action_status, decision === "approved" ? "APPROVED" : "REJECTED");
    assert.equal(row.created_at, pending.created_at);
  }
  const result = verifyResult(a, verifiedIssue(a));
  const row = nodeRun("Prepare Action Execution Log", result, {})[0].json;
  assert.equal(row.action_status, "CREATED");
  assert.equal(row.jira_issue_url, "https://robayetcse.atlassian.net/browse/SCRUM-13");
  assert.equal(row.created_at, pending.created_at);
  assert.ok(Date.parse(row.updated_at) >= Date.parse(pending.updated_at));
  assert.equal(node("Save Action Execution Log").parameters.filters.conditions[0].keyName, "action_key");
  for (const state of ["FAILED", "APPROVED", "AWAITING_APPROVAL"]) {
    assert.throws(() => plan([jiraAction(0)], [], verifyContext(), [{ ...row, action_status: state }]), /manual reconciliation/);
  }
  assert.throws(() => nodeRun("Prepare Action Execution Log", a, {}), /Unverified/);
  assert.throws(() => nodeRun("Verify Action Execution Log", { ...row, action_status: "UPDATED" }, { "Prepare Action Execution Log": row }), /not persisted/);
});

test("stale approvals and approval request errors persist FAILED action records", () => {
  const preview = makePreview([createPlan()]);
  const staleRecord = nodeRun("Audit Stale Approval", {}, {
    "Revalidate Jira State": { ...preview, revalidated: false, stale_reasons: [{ reason: "Jira changed" }] },
  })[0].json;
  const writeName = workflow.connections["Audit Stale Approval"].main[0][0].node;
  const write = evaluate(node(writeName).parameters, staleRecord);
  assert.equal(write.operation, "upsert");
  assert.equal(write.filters.conditions[0].keyValue, staleRecord.audit_id);
  assert.equal(write.columns.value.status, "stale");
  assert.equal(workflow.connections[writeName].main[0][0].node, "Verify Stale Approval Audit");
  assert.equal(nodeRun("Verify Stale Approval Record", write.columns.value, { "Audit Stale Approval": staleRecord })[0].json.status, "stale");
  for (const [name, source] of [
    ["Prepare Stale Action Log", "Verify Stale Approval Record"],
    ["Prepare Approval Failure Action Log", "Verify Approval Request Failure Record"],
  ]) {
    const row = nodeRun(name, {}, {
      "Build Approval Preview": preview,
      [source]: { execution_id: preview.execution_id, last_error: "Review could not authorize this action" },
    })[0].json;
    assert.equal(row.action_status, "FAILED");
    assert.equal(row.created_at, preview.plan[0].action_log_created_at);
    assert.match(row.last_error, /could not authorize/);
  }
});

test("batch lifecycle reads once after a multi-action upsert and detects missing or duplicate rows", () => {
  const preview = makePreview(plan([jiraAction(0), jiraAction(1), jiraAction(2)], []));
  const prepared = nodeRun("Prepare Action Approval Log", {}, { "Build Approval Preview": preview }).map(i => i.json);
  const verify = rows => new Function("$input", "$", code(workflow, "Verify Action Approval Log"))(
    { all: () => rows.map(json => ({ json })) },
    name => ({ all: () => prepared.map(json => ({ json })), first: () => ({ json: { "Build Approval Preview": preview }[name] }) }),
  );
  const readCount = node("Read Action Approval Log").executeOnce ? 1 : prepared.length;
  assert.equal(verify(Array.from({ length: readCount }, () => prepared).flat())[0].json, preview);
  assert.throws(() => verify(prepared.slice(1)), /not persisted/);
  assert.throws(() => verify([...prepared, prepared[0]]), /not persisted/);
});

test("the batch succeeds only when the loop returns exactly one verified outcome per proposed key", () => {
  const preview = makePreview(plan([jiraAction(0), jiraAction(1)], []));
  const rows = preview.plan.map((a, index) => ({ action_key: a.action_key, jira_issue_key: `SCRUM-${index + 1}`, action_status: index ? "SKIPPED" : "CREATED", operation: index ? "Skip" : "Create" }));
  const audit = values => new Function("$input", "$", code(workflow, "Prepare Execution Audit"))(
    { all: () => values.map(json => ({ json })) },
    name => ({ first: () => ({ json: { "Build Approval Preview": preview, "Revalidate Jira State": { responded_at: "approved", revalidation_json: "{}" } }[name] }) }),
  );
  assert.equal(audit(rows)[0].json.status, "executed");
  assert.equal(JSON.parse(audit(rows)[0].json.jira_results)[1].action_status, "SKIPPED");
  for (const invalid of [rows.slice(1), [rows[0], rows[0]], [rows[0], { ...rows[1], action_status: "FAILED" }]]) {
    assert.throws(() => audit(invalid), /Incomplete verified/);
  }
});

const fixtureManifest = () => {
  const runId = "a".repeat(32);
  const groups = Object.fromEntries(["main", "rejection", "invalid", "duplicate", "stale", "timeout"].map(name => {
    const source_url = `https://example.com/week7-tests/${runId}/${name}`;
    return [name, { source_url, action_key: fixtureSha(source_url) }];
  }));
  return {
    version: 1, run_id: runId, jira_base: JIRA_BASE, label: `week7-${runId}`, prefix: `[Week7 ${runId.slice(0, 8)}]`,
    project: { id: "10000", key: "SCRUM" }, project_id: null, owner_account_id: "acc-me", task_type_id: "10001", medium_priority_id: "3",
    production: { id: "production", fingerprint: "hash" }, executed_at: "2026-11-18T23:30:00Z", groups,
    tables: Object.fromEntries(["research_articles", "research_enrichment", "research_action_audit", "research_action_log"].map(name => [name, { id: `test-${name}`, name: `${name}_week7_${runId}` }])),
    issues: {}, stages: [], results: Array.from({ length: 15 }, (_, i) => ({ id: i + 1, status: "NOT_RUN" })),
  };
};

test("Week 7 manifests and issue ownership guards refuse protected or unrelated targets", () => {
  const m = fixtureManifest();
  assert.equal(validateManifest(m), m);
  const owned = issue("SCRUM-40", "To Do", adf(`Research-Key: ${m.groups.main.action_key}`), {
    project, summary: `${m.prefix} Test fixture`, labels: [m.label],
  });
  assert.throws(() => assertOwned(m, owned.key, owned), /not registered/);
  m.issues[owned.key] = { action_key: m.groups.main.action_key };
  assert.doesNotThrow(() => assertOwned(m, owned.key, owned));
  assert.throws(() => assertOwned(m, "SCRUM-1", issue("SCRUM-1", "To Do", managed(0))), /protected/);
  assert.throws(() => assertOwned(m, owned.key, { ...owned, fields: { ...owned.fields, labels: [] } }), /run label/);
  const poisoned = structuredClone(m);
  poisoned.issues["SCRUM-2"] = { action_key: m.groups.main.action_key };
  assert.throws(() => validateManifest(poisoned), /Protected/);
  poisoned.issues = {};
  poisoned.tables.research_action_log.name = "research_action_log";
  assert.throws(() => validateManifest(poisoned));
});

test("Week 7 copies preserve native execution and real tables but cannot send email or call Claude", () => {
  const m = fixtureManifest();
  const copy = buildFixture(workflow, m, { name: "create" });
  assert.equal(workflow.nodes.find(n => n.name === "Request Jira Action Approval").type, "n8n-nodes-base.gmail");
  assert.equal(copy.nodes.find(n => n.name === "Jira - Create Issue").type, "n8n-nodes-base.jira");
  assert.ok(copy.nodes.filter(n => n.type === "n8n-nodes-base.dataTable").every(n => Object.values(m.tables).some(t => t.id === n.parameters.dataTableId.value)));
  assert.ok(!copy.nodes.some(n => /gmail|scheduleTrigger|webhook/.test(n.type)));
  assert.ok(!copy.nodes.some(n => n.parameters.nodeCredentialType === "anthropicApi"));
  const guards = copy.nodes.filter(n => n.name.startsWith("Week7 - Guard"));
  assert.equal(guards.length, 2);
  const targetGuard = guards.find(n => n.name.includes("Planned"));
  const call = input => new Function("$input", targetGuard.parameters.jsCode)({ all: () => [{ json: input }] });
  const approved = { action_key: m.groups.main.action_key, source_url: m.groups.main.source_url, action_title: `${m.prefix} Evaluate cloud`, operation: "create", jira_request: { path: "/rest/api/3/issue" } };
  assert.doesNotThrow(() => call(approved));
  assert.throws(() => call({ ...approved, operation: "update", issue_key: "SCRUM-1" }), /unregistered|protected/);
  const rerun = buildFixture(workflow, m, { name: "rerun" });
  const rerunGuard = rerun.nodes.find(n => n.name === targetGuard.name);
  assert.throws(() => new Function("$input", rerunGuard.parameters.jsCode)({ all: () => [{ json: approved }] }), /unexpected create/);
});

test("Week 7 live Gmail opt-in retains Send and Wait only for rejection and guards against Jira writes", () => {
  const m = { ...fixtureManifest(), live_gmail_rejection: true };
  const rejection = buildFixture(workflow, m, { name: "rejection" });
  const mail = rejection.nodes.find(n => n.name === "Request Jira Action Approval");
  assert.equal(mail.type, "n8n-nodes-base.gmail");
  assert.equal(mail.parameters.operation, "sendAndWait");
  assert.equal(mail.parameters.sendTo, node(mail.name).parameters.sendTo);
  assert.match(mail.parameters.subject, /Test only - Reject/);
  assert.equal(mail.retryOnFail, false);
  assert.equal(buildFixture(workflow, m, { name: "create" }).nodes.find(n => n.name === mail.name).type, "n8n-nodes-base.code");
  const operation = rejection.nodes.find(n => n.name === "Prepare Jira Operation");
  const item = { json: {
    ...m.groups.rejection, action_title: `${m.prefix} Evaluate cloud`, operation: "create",
    jira_request: { path: "/rest/api/3/issue" },
  } };
  assert.throws(() => new Function("$input", operation.parameters.jsCode)({
    all: () => [item], first: () => item,
  }), /this stage permits no Jira mutation/);
});

test("Week 7 requires one fresh finished execution and reports simulated Gmail as a gap", () => {
  const stage = { workflow_id: "fixture", baseline_execution_id: "10", prepared_at: "2026-11-18T12:00:00Z" };
  const current = { id: "11", workflowId: "fixture", startedAt: "2026-11-18T12:01:00Z", status: "success" };
  assert.equal(freshExecution([current], stage), current);
  assert.throws(() => freshExecution([{ ...current, id: "9" }], stage), /fresh/);
  assert.throws(() => freshExecution([current, { ...current, id: "12" }], stage), /exactly one/);
  assert.throws(() => freshExecution([{ ...current, status: "running" }], stage), /not finished/);
  const m = fixtureManifest();
  m.results.forEach(r => { r.status = "PASS"; });
  m.results[9].status = "PARTIAL";
  assert.equal(validationSummary(m).overall, "NEEDS_SIGNOFF");
  assert.equal(validationSummary(m).counts.PARTIAL, 1);
  m.live_gmail_rejection = true;
  assert.ok(validationSummary(m).gaps.includes("Live Gmail rejection is unverified"));
  m.results[9].status = "PASS";
  assert.ok(validationSummary(m).gaps.includes("Gmail rejection is live; other approval decisions are simulated"));
  m.results[0].status = "FAIL";
  assert.equal(validationSummary(m).overall, "FAIL");
});

test("Week 7 timeout injection loses only the committed response and cannot schedule another POST", () => {
  const m = fixtureManifest();
  const copy = buildFixture(workflow, m, { name: "timeout" });
  assert.equal(copy.connections["Jira - Create Issue"].main[0][0].node, "Week7 - Lose Committed Create Response");
  assert.equal(copy.connections["Week7 - Lose Committed Create Response"].main[1][0].node, "Jira - Reconcile Uncertain Create");
  assert.equal(copy.nodes.filter(n => n.type === "n8n-nodes-base.jira" && n.parameters.operation === "create").length, 1);
  assert.equal(copy.nodes.find(n => n.name === "Jira - Create Issue").retryOnFail, false);
  assert.equal(copy.connections["Reconciled Jira Create"].main[1][0].node, "Prepare Jira Failure");
});

test("Week 7 independent field checks reject incorrect deadlines and redact exported tokens", t => {
  assert.equal(expectedDueDate("2026-11-18T23:30:00Z"), "2026-11-26");
  const m = fixtureManifest(), a = createPlan(), actual = verifiedIssue(a);
  actual.fields.issuetype = { id: m.task_type_id };
  actual.fields.labels.push(m.label);
  actual.fields.duedate = expectedDueDate(m.executed_at);
  assert.doesNotThrow(() => verifyIssueFields(m, actual, a));
  actual.fields.duedate = "2026-01-01";
  assert.throws(() => verifyIssueFields(m, actual, a));
  const before = process.env.JIRA_API_TOKEN;
  process.env.JIRA_API_TOKEN = "test-redaction-only-token";
  t.after(() => { if (before === undefined) delete process.env.JIRA_API_TOKEN; else process.env.JIRA_API_TOKEN = before; });
  assert.ok(!redact("test-redaction-only-token").includes("test-redaction-only-token"));
  assert.ok(!redact("Authorization: Basic-secret").includes("Basic-secret"));
});

test("Week 7 records a failed create without pretending its dependent owner/date assertions ran", () => {
  const m = fixtureManifest();
  const stage = { name: "create", execution_id: "347", exact_key_count: 0 };
  recordStageFailure(m, stage, new Error("Native Jira rejected the request"));
  assert.equal(stage.exit_code, 1);
  assert.equal(stage.verdict, "FAIL");
  assert.equal(m.results[2].status, "FAIL");
  assert.equal(m.results[3].status, "BLOCKED");
  assert.equal(m.results[4].status, "BLOCKED");
  assert.equal(m.results[5].status, "NOT_RUN");
  assert.equal(validationSummary(m).overall, "FAIL");
});
