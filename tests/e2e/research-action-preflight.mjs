import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { actionAuditColumns } from "../../scripts/action-audit-columns.mjs";
import { actionLogColumns } from "../../scripts/action-log-columns.mjs";
import {
  JIRA_BASE, resultNames, reportPath, client, requireLive, allPages, getIssue,
  fingerprint, workflowFingerprint, sha, saveManifest, record, rows, isMain, finishError,
} from "./research-action-helpers.mjs";

export async function preflight({ pilot = false, liveGmail = false, closure = false, gmailOnly = false, jiraControls = false } = {}) {
  requireLive();
  if (pilot || liveGmail || closure || gmailOnly || jiraControls) assert.ok(process.env.WEEK7_RUN_FILE, "This run requires a separate WEEK7_RUN_FILE");
  if (closure) assert.ok(liveGmail && !pilot, "Closure requires live Gmail and excludes the response-loss pilot");
  if (gmailOnly) assert.ok(liveGmail && !pilot && !closure, "Gmail-only validation requires a dedicated live run");
  if (jiraControls) assert.ok(!pilot && !closure && !liveGmail && !gmailOnly, "Jira controls must run without Gmail or other pilot stages");
  assert.ok(!fs.existsSync(reportPath()), "Run file already exists; use the existing manifest, never overwrite it to replay a live test");
  const { n8n, jira, n8nBase } = client();
  const health = await fetch(`${n8nBase}/healthz`, { redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.ok(health.ok, "n8n is not healthy");
  for (const url of [`${n8nBase}/api/v1/workflows?limit=1`, `${JIRA_BASE}/rest/api/3/myself`]) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
    assert.ok([401, 403].includes(response.status), "Unauthenticated API unexpectedly accessible");
  }
  const project = await jira("/project/SCRUM");
  assert.equal(project.key, "SCRUM");
  assert.equal(project.name, "Research Intelligence Lab");
  const owner = await jira("/myself");
  assert.ok(owner.accountId && owner.active !== false, "Expected an active Jira account");
  const permissions = await jira("/mypermissions?projectKey=SCRUM&permissions=BROWSE_PROJECTS,CREATE_ISSUES,EDIT_ISSUES,ASSIGN_ISSUES,TRANSITION_ISSUES");
  for (const name of ["BROWSE_PROJECTS", "CREATE_ISSUES", "EDIT_ISSUES", "ASSIGN_ISSUES", "TRANSITION_ISSUES"]) {
    assert.equal(permissions.permissions?.[name]?.havePermission, true, `Missing Jira permission: ${name}`);
  }
  const types = await jira(`/issue/createmeta/${project.id}/issuetypes?maxResults=100`);
  const tasks = (types.issueTypes ?? types.values ?? []).filter(t => t.name === "Task" && !t.subtask);
  assert.equal(tasks.length, 1, "Expected exactly one Task issue type");
  const task = tasks[0];
  const meta = await jira(`/issue/createmeta/${project.id}/issuetypes/${task.id}?maxResults=100`);
  const fields = meta.fields ?? meta.values;
  assert.ok(Array.isArray(fields) && (!meta.total || meta.total <= fields.length), "Incomplete Jira create metadata");
  for (const id of ["summary", "description", "assignee", "labels", "priority", "duedate"]) {
    assert.ok(fields.some(f => (f.fieldId ?? f.key) === id), `Week 7 prerequisite unavailable: ${id}`);
  }
  const medium = fields.find(f => (f.fieldId ?? f.key) === "priority").allowedValues?.find(p => p.name === "Medium");
  assert.ok(medium?.id, "Medium priority is not available");
  const workflows = await allPages(n8n, "/workflows");
  const matches = workflows.filter(w => w.name === "Research-to-Action Automation");
  assert.equal(matches.length, 1, "Expected exactly one production Research-to-Action workflow");
  const saved = await n8n(`/workflows/${matches[0].id}`);
  assert.equal(saved.active, false, "Production workflow must stay inactive");
  if (liveGmail) assert.ok(saved.nodes.find(n => n.name === "Request Jira Action Approval")?.credentials?.gmailOAuth2?.id, "Select a Gmail credential before the live rejection test");
  assert.ok(saved.nodes.filter(n => n.type === "n8n-nodes-base.jira" || n.parameters?.nodeCredentialType === "jiraSoftwareCloudApi").every(n => n.credentials?.jiraSoftwareCloudApi?.id), "Saved Jira credentials must be selected");
  const tables = await allPages(n8n, "/data-tables");
  const source = tables.filter(t => t.name === "research_articles");
  assert.equal(source.length, 1, "Expected exactly one production source table");
  const runId = randomUUID().replaceAll("-", "");
  const m = {
    version: 1, run_id: runId, jira_base: JIRA_BASE, label: `week7-${runId}`, prefix: `[Week7 ${runId.slice(0, 8)}]`,
    started_at: new Date().toISOString(), executed_at: new Date().toISOString(),
    environment: { node: process.version, n8n_health: "PASS", infrastructure: "existing n8n server + live Jira; no container provisioning" },
    project: { key: project.key, id: project.id }, owner_account_id: owner.accountId,
    ...(jiraControls ? { scope: "jira-controls" } : gmailOnly ? { scope: "gmail-rejection" } : closure ? { scope: "closure" } : pilot ? { scope: "stale-timeout" } : {}),
    ...(liveGmail ? { live_gmail_rejection: true } : {}),
    task_type_id: task.id, medium_priority_id: String(medium.id), project_id: source[0].projectId ?? null,
    production: { id: saved.id, fingerprint: workflowFingerprint(saved) },
    protected: {}, tables: {}, issues: {}, groups: {}, stages: [],
    results: resultNames.map((name, i) => ({ id: i + 1, name, status: "NOT_RUN" })),
    command_evidence: [{ command: "research-action-preflight", exit_code: null }],
  };
  for (const key of ["SCRUM-1", "SCRUM-2"]) {
    const issue = await getIssue(jira, key);
    assert.equal(issue.key, key);
    m.protected[key] = { fingerprint: fingerprint(issue.fields), updated: issue.fields.updated };
  }
  for (const name of jiraControls ? ["main", "invalid", "duplicate"] : gmailOnly ? ["rejection"] : closure ? ["main", "stale", "rejection"] : pilot ? ["stale", "timeout"] : ["main", "rejection", "invalid", "duplicate", "stale", "timeout"]) {
    const sourceUrl = `https://example.com/week7-tests/${runId}/${name}`;
    m.groups[name] = { source_url: sourceUrl, action_key: sha(sourceUrl) };
  }
  saveManifest(m);
  const stringColumns = names => names.map(name => ({ name, type: "string" }));
  const schemas = {
    research_articles: stringColumns(["url", "title", "summary", "source", "published_at"]),
    research_enrichment: [...stringColumns(["url", "enrichment_status", "score_reasons", "relevance_reasons"]), { name: "relevance_score", type: "number" }],
    research_action_audit: actionAuditColumns, research_action_log: actionLogColumns,
  };
  for (const [name, columns] of Object.entries(schemas)) {
    m.pending_setup = { kind: "table", name: `${name}_week7_${runId}` };
    saveManifest(m);
    const table = await n8n("/data-tables", "POST", {
      name: m.pending_setup.name, columns, ...(m.project_id ? { projectId: m.project_id } : {}),
    });
    m.tables[name] = { id: table.id, name: table.name };
    m.pending_setup = null;
    saveManifest(m);
  }
  const fixtures = Object.entries(m.groups).map(([name, group]) => ({
    url: group.source_url, title: `${m.prefix} Cloud platform research ${name}`, summary: "Evaluate a documented cloud platform capability against the roadmap.",
    source: "Week 7 synthetic fixture", published_at: m.executed_at.slice(0, 10),
  }));
  await n8n(`/data-tables/${m.tables.research_articles.id}/rows`, "POST", { data: fixtures });
  await n8n(`/data-tables/${m.tables.research_enrichment.id}/rows`, "POST", { data: fixtures.map(f => ({
    url: f.url, enrichment_status: "completed", relevance_score: 99,
    score_reasons: '["Week 7 synthetic cloud evidence"]', relevance_reasons: "[]",
  })) });
  assert.equal((await rows(n8n, m.tables.research_articles.id)).length, fixtures.length);
  assert.equal((await rows(n8n, m.tables.research_enrichment.id)).length, fixtures.length);
  const persisted = await allPages(n8n, "/data-tables");
  for (const [name, table] of Object.entries(m.tables)) {
    const actual = persisted.find(t => t.id === table.id);
    assert.equal(actual?.projectId ?? null, m.project_id, "Fixture table project differs from source table");
    for (const c of schemas[name]) assert.equal(actual.columns.find(v => v.name === c.name)?.type, c.type);
  }
  record(m, 1, "PASS", "live Jira REST", "SCRUM metadata, Task fields and permissions verified; workflow credential identity will also be guarded during execution");
  record(m, 2, "PASS", "live Jira GET only", "SCRUM-1 and SCRUM-2 retrieved and fingerprinted; reserved against test writes");
  m.command_evidence[0].exit_code = 0;
  m.setup_complete = true;
  saveManifest(m);
  console.log(`Preflight passed. Manifest: ${reportPath()}\nNext: node tests/e2e/research-action-scenarios.mjs prepare ${gmailOnly ? "rejection" : pilot ? "stale" : "create"}`);
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => {
    assert.ok(args.length === 0 || (args.length === 1 && ["--pilot", "--live-gmail", "--closure", "--gmail-rejection", "--jira-controls"].includes(args[0])), "Usage: research-action-preflight.mjs [--pilot | --live-gmail | --closure | --gmail-rejection | --jira-controls]");
    return preflight({ pilot: args[0] === "--pilot", liveGmail: ["--live-gmail", "--closure", "--gmail-rejection"].includes(args[0]), closure: args[0] === "--closure", gmailOnly: args[0] === "--gmail-rejection", jiraControls: args[0] === "--jira-controls" });
  }).catch(finishError);
}
