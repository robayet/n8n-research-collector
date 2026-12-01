import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { actionAuditColumns } from "./action-audit-columns.mjs";
import { actionLogColumns } from "./action-log-columns.mjs";
import { enrichmentColumns } from "./enrichment-columns.mjs";

const root = new URL("../", import.meta.url);
const read = path => readFileSync(new URL(path, root), "utf8");
const out = new URL("portfolio/research-to-action/", root);
const write = (path, contents) => writeFileSync(new URL(path, out), contents);
const json = (path, data) => write(path, JSON.stringify(data, null, 2) + "\n");
const node = name => workflow.nodes.find(n => n.name === name);
const sha = value => createHash("sha256").update(value).digest("hex");
const jiraOrigin = "https://your-site.atlassian.net";
const workflow = JSON.parse(read("workflows/Research-to-Action Automation.json")
  .replaceAll("https://robayetcse.atlassian.net", jiraOrigin)
  .replaceAll("robayet.cse@gmail.com", "approver@example.com"));
const exported = {
  name: workflow.name, active: false, settings: workflow.settings, connections: workflow.connections,
  nodes: workflow.nodes.map(({ credentials, webhookId, ...n }) => n),
};
assert.ok(exported.nodes.every(n => !Object.hasOwn(n, "credentials")));
assert.ok(!/robayetcse|robayet\.cse|ATATT|sk-ant-|api[_-]?key["']\s*:\s*["'][^"'$\s]+/i.test(JSON.stringify(exported)),
  "Do not ship private bindings or inline keys");
const expr = node("Generate Action Proposals - Claude").parameters.jsonBody;
const body = JSON.parse(new Function("$json", `return (${expr.slice(3, -2)});`)({ articles: [] }));

const executedAt = "2026-11-18T12:00:00.000Z";
const owner = { accountId: "demo-account", displayName: "Demo platform owner", active: true };
const project = { key: "SCRUM", id: "10000", name: "Research Intelligence Lab" };
const task = { id: "10003", name: "Task", subtask: false };
const fields = [ "summary", "description", "assignee", "labels", "priority", "duedate" ].map(fieldId => ({ fieldId }));
const priorities = [{ id: "1", name: "High" }, { id: "3", name: "Medium" }, { id: "4", name: "Low" }];
fields.find(f => f.fieldId === "priority").allowedValues = priorities;

const replay = (name, input, sources = {}) => {
  const items = value => (Array.isArray(value) ? value : [value]).map(json => ({ json }));
  const access = value => ({ all: () => items(value), first: () => items(value)[0], item: items(value)[0] });
  return new Function("$input", "$", "$now", "$execution", "$workflow", node(name).parameters.jsCode)(
    access(input), source => access(sources[source]), { toMillis: () => Date.parse(executedAt) },
    { id: "offline-demo" }, { id: "portfolio" },
  ).map(item => item.json);
};
const synthetic = [
  ["Cloud policy simulator", "Evaluate cloud policy simulation for the landing zone",
    "A synthetic article describes a simulator that compares policy configurations before rollout.",
    "Compare its policy coverage against our landing zone guardrails and recommend whether to pilot it.",
    "The team can evaluate guardrail coverage before deciding whether a pilot is worthwhile.", "medium"],
  ["Snapshot restore verification", "Recommend a snapshot restore verification cadence",
    "A synthetic article describes validating snapshot restore paths with periodic recovery drills.",
    "Compare monthly and quarterly restore checks and recommend a cadence for a sandbox trial.",
    "The documented recovery drill offers a concrete way to compare verification schedules.", "high"],
];
const articles = synthetic.map(([title, , summary], i) => ({
  url: `https://example.com/research/${i === 0 ? "policy-simulation" : "snapshot-restore"}`,
  title, summary, source: "Synthetic evidence", author: "Portfolio demo", published_at: "2026-11-17", categories: "cloud",
}));
const enrichment = articles.map(({ url }, i) => ({
  url, enrichment_status: "completed", relevance_score: 97 - i, score_reasons: '["Relevant to platform engineering"]', relevance_reasons: "[]",
}));
const joined = replay("Join Research Data", {}, { "Get Enrichment Records": enrichment, "Get Research Articles": articles });
const selection = replay("Select Research Candidates", joined);
const [evidence] = replay("Build Evidence Payload", selection);
assert.equal(evidence.articles.length, 2);
const response = { actions: articles.map(({ url, title }, i) => ({
  source_url: url, source_title: title, action_title: synthetic[i][1], action_description: synthetic[i][3],
  rationale: synthetic[i][4], domain: "cloud_platform", action_type: i ? "prepare_recommendation" : "evaluate", priority: synthetic[i][5],
  acceptance_criteria: i
    ? ["Compare two verification schedules.", "Define success metrics for a restore drill.", "Record a recommended cadence and rationale."]
    : ["Compare at least three policy guardrails.", "Identify dependent landing zone components.", "Document a pilot recommendation and its trade-offs."],
})), no_action_reason: "" };
const messagesResponse = result => ({
  type: "message", role: "assistant", model: "claude-fixture", id: "msg_portfolio", stop_reason: "end_turn",
  content: [{ type: "text", text: JSON.stringify(result) }],
});
const [extracted] = replay("Extract Claude Response", messagesResponse(response));
const [validated] = replay("Validate Action Proposals", extracted, { "Build Evidence Payload": evidence });
const unknownSource = { ...response, actions: [{ ...response.actions[0], source_url: "https://example.com/unknown" }] };
assert.throws(() => replay("Validate Action Proposals",
  replay("Extract Claude Response", messagesResponse(unknownSource))[0], { "Build Evidence Payload": evidence }), /source|evidence/i);
const keyed = replay("Normalize Action Fields", validated).map(action => ({ ...action, action_key: sha(action.source_url) }));
const [context] = replay("Verify Jira Context", owner, {
  "Jira - Get Task Fields": { fields }, "Resolve Task Issue Type": { project, task_issue_type: task },
  "Jira - Get Current User": owner, "Jira - Get Owner": owner, "Jira - Get Assignable Users": [owner],
});
const plan = replay("Build Jira Change Plan", {}, {
  "Jira - Find Existing Research Actions": { issues: [], isLast: true }, "Read Research Action Log": [],
  "Verify Jira Context": context, "Validate Action Proposals": validated, "Generate Action Key": keyed,
});
assert.deepEqual(plan.map(a => a.operation), ["create", "create"]);
const [preview] = replay("Build Approval Preview", plan);
const issues = [], actionLog = [];
for (const [i, a] of plan.entries()) {
  const input = { ...a, execution_id: "offline-demo", action_log_created_at: executedAt };
  const issue = {
    key: `SCRUM-${901 + i}`, fields: { ...a.jira_request.body.fields, project, issuetype: task,
      assignee: owner, priority: priorities.find(p => p.id === a.jira_request.body.fields.priority.id),
      status: { name: "To Do", statusCategory: { key: "new" } }, updated: executedAt },
  };
  const target = { ...input, issue_key: issue.key };
  const verify = (receipt, t) => replay("Verify Jira Issue Fields", receipt, {
    "Prepare Jira Operation": input, "Set Jira Verification Target": t, "Verify Jira Context": context,
  })[0];
  assert.equal(verify({ ...issue, fields: { ...issue.fields, duedate: null } }, target).action_status, "FINALIZING");
  const result = verify(issue, { ...target, due_date_finalization_attempted: true });
  assert.equal(result.action_status, "CREATED");
  const row = replay("Prepare Action Execution Log", result)[0];
  row.updated_at = executedAt;
  assert.equal(row.jira_issue_key, issue.key);
  issues.push(issue);
  actionLog.push(row);
}
const rerun = replay("Build Jira Change Plan", {}, {
  "Jira - Find Existing Research Actions": { issues, isLast: true }, "Read Research Action Log": actionLog,
  "Verify Jira Context": context, "Validate Action Proposals": validated, "Generate Action Key": keyed,
});
assert.deepEqual(rerun.map(a => a.operation), ["update", "update"]);

const testOutput = execFileSync(process.execPath, ["--test", "--test-reporter=spec",
  "tests/research-to-action.test.mjs", "tests/deploy-enrichment.test.mjs"],
  { cwd: fileURLToPath(root), encoding: "utf8" }).trim();
const passed = testOutput.match(/^ℹ pass (\d+)$/m)?.[1];
assert.ok(passed && /^ℹ fail 0$/m.test(testOutput), "Unexpected test summary");
const report = JSON.parse(read("tests/week7-validation-report.json"));
const live = report.results.map(({ id, name, status, coverage }) => ({ id, name, status, coverage }));
assert.equal(live.length, 15);
const counts = { PASS: 0, PARTIAL: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
for (const r of live) counts[r.status] = (counts[r.status] ?? 0) + 1;
assert.equal(counts.FAIL, 0, "Expected zero failing scenarios in consolidated report");
assert.equal(counts.PASS, 14, "Expected 14 passing scenarios in consolidated report");
assert.equal(counts.PARTIAL, 1, "Expected 1 partial scenario (injected response loss)");

mkdirSync(new URL("examples/", out), { recursive: true });
mkdirSync(new URL("media/", out), { recursive: true });
json("workflow.json", exported);
copyFileSync(new URL(".github/modernize/assessment/engines/facts/architecture-diagram.md", root), new URL("architecture.md", out));
write("claude-prompt.md", `# Claude prompt\n\nExtracted from the exported n8n HTTP Request node. Configured model: \`${body.model}\`. The user message contains the selected evidence as JSON.\n\n## System prompt\n\n\`\`\`text\n${body.system}\n\`\`\`\n\nThe API uses the [structured-output schema](claude-output-schema.json). The subsequent n8n validation enforces evidence URL and title matching, no duplicate URLs, a maximum of three actions, and exactly three acceptance criteria per action.\n`);
json("claude-output-schema.json", body.output_config.format.schema);
json("examples/research-inputs.json", { research_articles: articles, research_enrichment: enrichment });
json("examples/data-tables.json", {
  research_articles: ["url", "title", "source", "summary", "author", "published_at", "categories"].map(name => ({ name, type: "string" })),
  research_enrichment: enrichmentColumns, research_action_audit: actionAuditColumns, research_action_log: actionLogColumns,
});
json("examples/jira-issues.json", { provenance: "Offline workflow replay with synthetic inputs and mocked Jira responses; issue keys are not live records.", issues });
json("examples/research_action_log.schema.json", { table: "research_action_log", upsert_key: "action_key", columns: actionLogColumns });
const quote = value => `"${String(value ?? "").replaceAll('"', '""')}"`;
const columns = actionLogColumns.map(c => c.name);
write("examples/research_action_log.csv", [columns.join(","), ...actionLog.map(row => columns.map(c => quote(row[c])).join(","))].join("\n") + "\n");
write("test-results.md", `# Test results

**Local focused suites:** ${passed} tests passed, zero failed, exit 0. See the [captured test summary](media/tests.png).

\`\`\`sh
node --test tests/research-to-action.test.mjs tests/deploy-enrichment.test.mjs
\`\`\`

The offline replay exercises the exported 97-node workflow's evidence selection, prompt-response parsing, source validation, planning, preview, result verification and audit row formatting. An unknown source was rejected, both synthetic issues passed final verification, and planning the same sources again selected updates instead of creates. Service responses in the offline demo are fixtures; no data was written outside the repo.

**Consolidated live Jira & Gmail validation (2026-11-20):** **${counts.PASS} PASS, ${counts.PARTIAL} PARTIAL, ${counts.FAIL} FAIL, ${counts.BLOCKED} BLOCKED, ${counts.NOT_RUN} NOT RUN** across isolated live SCRUM fixtures and real n8n Data Tables.
- Live Jira creation, owner assignment, priority, due-date PUT + read-back, idempotent rerun, To Do ADF-preserving update, In Progress/Done protection, invalid-source rejection, duplicate conflict stop, stale post-preview approval blocking, and independent audit read-back all passed.
- **Real Gmail rejection** passed live (execution \`360\`: \`approved=false\`, zero Jira mutations, \`REJECTED\` persisted).
- **Scoped coverage gaps (explicit):** Approval decisions other than Gmail rejection used simulated approval callbacks; Scenario 14 (\`API timeout handling\`) used injected post-commit response loss rather than a socket-level timeout and remains \`PARTIAL\`.

| # | Scenario | Consolidated live result | Verification scope |
|---|---|---|---|
${live.map(r => `| ${r.id} | ${r.name} | **${r.status.replaceAll("_", " ")}** | ${r.coverage} |`).join("\n")}
`);

const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const flow = steps => `<div class="flow">${steps.map(s => `<b>${esc(s)}</b>`).join("<span>→</span>")}</div>`;
const card = (title, text) => `<article><h2>${esc(title)}</h2><p>${esc(text)}</p></article>`;
const rows = values => `<dl>${values.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
const screen = (step, title, content, caption) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${esc(title)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#101729;color:#f5f7fb;font:23px system-ui,sans-serif}
main{width:1280px;height:720px;padding:52px 72px;background:radial-gradient(ellipse at 90% 5%,#233461,transparent 58%)}
header,footer{font-size:16px;letter-spacing:1.6px;color:#aab8d3}header strong{color:#7ee7d0}
h1{font-size:57px;line-height:1.08;letter-spacing:-1.7px;margin:23px 0 29px;max-width:1070px}h2{font-size:27px;margin:0 0 10px}
p{line-height:1.45;margin:8px 0 0}article,pre{background:#1b2740;border:1px solid #3c4b65;border-radius:16px;padding:22px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.flow{display:flex;align-items:center;gap:14px;margin:24px 0}
.flow b{padding:18px 15px;background:#1f3651;border-radius:10px;font-size:20px}.flow span,dt{color:#7ee7d0}
dl{display:grid;grid-template-columns:165px auto;gap:11px 18px;margin:0}dd{margin:0}dt{font-weight:bold}
pre{font:19px/1.5 ui-monospace,monospace;white-space:pre-wrap;margin:0}small{font-size:17px;color:#bac6db;overflow-wrap:anywhere}
footer{position:absolute;bottom:40px;width:1136px;border-top:1px solid #3c4b65;padding-top:15px;letter-spacing:.3px}
</style><main><header><strong>RESEARCH TO ACTION</strong> &nbsp; / &nbsp; OFFLINE DEMO &nbsp; / &nbsp; ${step}</header>
<h1>${esc(title)}</h1>${content}<footer>${esc(caption)} &nbsp; • &nbsp; Synthetic inputs and mocked service responses</footer></main></html>`;
const first = issues[0], f = first.fields;
const testSummary = testOutput.split("\n").filter(l => /^ℹ (tests|pass|fail|skipped) /.test(l)).join("\n");
const screens = {
  intro: screen("01", "Turn technology research into approved Jira work", flow(["Research", "Claude", "n8n validation", "Gmail approval", "Jira + audit"])
    + card("The division of labor", "Claude proposes the work. Workflow rules supply the owner, deadline and operation. A person approves the change."), "n8n · Claude Messages API · Gmail · Jira Cloud"),
  review: screen("02", "Review the evidence before writing to Jira", `<div class="grid">${card("Supplied article", articles[0].summary)}
    ${card("Proposed action", plan[0].action_title)}${card("Validation", "The source URL and title must match the evidence. An unknown URL was rejected.")}${card("Approval preview", `Rendered from the workflow: ${preview.plan.length} proposed actions, no writes yet. A fresh Jira read is required after approval.`)}</div>`,
  "Claude response and approval are simulated in this replay"),
  issue: screen("03", f.summary, `<article>${rows([["Issue", `${first.key} · Task · To Do`], ["Assignee", f.assignee.displayName], ["Priority / due", `${f.priority.name} · ${f.duedate}`], ["Source", articles[0].url], ["Action", response.actions[0].action_description]])}
    <p><small>Research-Key: ${keyed[0].action_key}</small></p></article>`, "Rendered Jira fixture after verification; not a live Jira screenshot"),
  audit: screen("04", "Read back the issue. Then record the result.", `<div class="grid">${card("First read", "Verify project, summary, assignee, priority and the source marker. Set the missing due date on the new To Do issue.")}${card("Final read", "Verify the due date before logging CREATED. A partial failure retains the issue key and stops.")}</div>
    <pre style="margin-top:18px">${esc(actionLog.map(r => `${r.jira_issue_key}   ${r.action_status}   ${r.priority.padEnd(6)}   due ${r.due_date}`).join("\n"))}</pre>`,
  "Audit rows formatted by workflow code; repeat planning selected UPDATE, not CREATE"),
  tests: screen("05", `${passed} local tests. 14/15 live Jira & Gmail controls passed.`, `<div class="grid"><article><h2>Focused local suites</h2><pre>${esc(testSummary)}</pre></article>
    ${card("Consolidated live Jira & Gmail validation", `${counts.PASS} PASS, ${counts.PARTIAL} PARTIAL, ${counts.FAIL} FAIL. Live create, ADF-preserving update, In Progress/Done protection, stale-approval block, duplicate conflict, and live Gmail rejection all verified. Scenario 14 (injected response loss) remains PARTIAL.`)}</div>`,
  "Actual local test counts and consolidated live verdicts"),
};
for (const [name, html] of Object.entries(screens)) write(`media/${name}.html`, html);
console.log(`Portfolio generated: ${passed} local tests passed; ${issues.length} verified offline fixtures.`);
