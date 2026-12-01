import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  JIRA_BASE, stages, runStages, client, requireLive, loadManifest, saveManifest, reportPath,
  verifyProduction, verifyFixtureTables, getIssue, assertOwned, updateOwned, searchExact, sleep,
  isMain, finishError, outsideManaged,
} from "./research-action-helpers.mjs";
import { collectStage } from "./research-action-audit.mjs";

const groupFor = stage => ["create", "rerun", "update", "in-progress", "done"].includes(stage) ? "main" : stage === "invalid-source" ? "invalid" : stage;
const edge = name => ({ node: name, type: "main", index: 0 });
const paragraph = text => ({ type: "paragraph", content: [{ type: "text", text }] });

export function buildFixture(saved, m, stage) {
  const w = structuredClone(saved);
  const groupName = groupFor(stage.name), group = m.groups[groupName];
  const title = `${m.prefix} Evaluate cloud roadmap ${groupName}${stage.name === "update" ? " revised" : ""}`;
  const proposal = {
    source_url: stage.name === "invalid-source" ? `${group.source_url}/unknown` : group.source_url,
    source_title: `${m.prefix} Cloud platform research ${groupName}`,
    action_title: title, action_description: "Assess the documented capability and recommend whether the platform roadmap should change.",
    rationale: stage.name === "update" ? "The revised synthetic evidence calls for comparing managed and self-hosted options." :
      "The supplied synthetic research describes a cloud platform capability relevant to the roadmap.",
    domain: "cloud_platform", action_type: "evaluate", priority: "medium",
    acceptance_criteria: ["Document at least three potential platform impacts.", "Identify the dependencies of each impacted component.", "Publish a recommendation with evidence and trade-offs."],
  };
  const node = name => {
    const n = w.nodes.find(v => v.name === name);
    assert.ok(n, `Saved workflow lacks ${name}; refresh the validation harness deliberately`);
    return n;
  };
  const replaceCode = (name, jsCode) => {
    const n = node(name);
    Object.assign(n, { type: "n8n-nodes-base.code", typeVersion: 2, parameters: { jsCode }, retryOnFail: false });
    delete n.credentials;
  };
  const add = (name, type, parameters, extra = {}) => {
    const n = { id: randomUUID(), name, type: `n8n-nodes-base.${type}`, typeVersion: type === "code" ? 2 : 4.2, position: [900, 900], parameters, ...extra };
    w.nodes.push(n);
    return n;
  };
  for (const n of w.nodes.filter(n => n.type === "n8n-nodes-base.dataTable")) {
    const table = m.tables[n.parameters.dataTableId.value];
    assert.ok(table, `Unrecognized production table reference at ${n.name}`);
    n.parameters.dataTableId = { __rl: true, mode: "id", value: table.id };
    if (["Get Enrichment Records", "Get Research Articles"].includes(n.name)) {
      n.parameters.filters = { conditions: [{ keyName: "url", condition: "eq", keyValue: group.source_url }] };
    }
  }
  replaceCode("Generate Action Proposals - Claude", `return [{json: ${JSON.stringify({
    type: "message", role: "assistant", model: "week7-deterministic-fixture", id: `week7-${m.run_id}`,
    stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ actions: [proposal], no_action_reason: "" }) }],
  })}}];`);
  const liveGmail = m.live_gmail_rejection === true && stage.name === "rejection";
  if (liveGmail) {
    const gmail = node("Request Jira Action Approval");
    assert.equal(gmail.type, "n8n-nodes-base.gmail");
    assert.equal(gmail.parameters.operation, "sendAndWait");
    assert.ok(gmail.credentials?.gmailOAuth2?.id, "Live rejection requires the saved Gmail credential");
    gmail.retryOnFail = false;
    gmail.parameters.subject = `${m.prefix} Test only - Reject this Jira approval`;
  } else {
    replaceCode("Request Jira Action Approval", `return [{json: {data: {approved: ${stage.name !== "rejection"}, respondedAt: new Date().toISOString()}}}];`);
  }
  node("Normalize Action Fields").parameters.jsCode = node("Normalize Action Fields").parameters.jsCode.replace(
    "const executedAt = new Date($now.toMillis()).toISOString();", `const executedAt = ${JSON.stringify(m.executed_at)};`,
  );
  const query = JSON.stringify({
    jql: `project = SCRUM AND description ~ "${group.action_key}"`,
    fields: ["summary", "description", "status", "assignee", "priority", "duedate", "labels", "updated"], maxResults: 100,
  });
  for (const name of ["Jira - Find Existing Research Actions", "Jira - Recheck Existing Research Actions"]) node(name).parameters.jsonBody = query;
  node("Jira - Create Issue").parameters.additionalFields.labels = `={{ [...$json.jira_request.body.fields.labels, ${JSON.stringify(m.label)}] }}`;
  const allowed = Object.entries(m.issues).filter(([, i]) => i.action_key === group.action_key).map(([key]) => key);
  const guard = `const testItems = $input.all();
if (testItems.length !== 1) throw new Error("Week7 guard: exactly one action is permitted");
for (const {json: a} of testItems) {
  if (a.action_key !== ${JSON.stringify(group.action_key)} || a.source_url !== ${JSON.stringify(group.source_url)} || !a.action_title.startsWith(${JSON.stringify(m.prefix)})) throw new Error("Week7 guard: action identity mismatch");
  if (a.operation !== "create" && !${JSON.stringify(allowed)}.includes(a.issue_key)) throw new Error("Week7 guard: unregistered issue");
  if (["SCRUM-1", "SCRUM-2"].includes(a.issue_key)) throw new Error("Week7 guard: protected issue");
  if (a.operation === "create" && !${JSON.stringify(["create", "timeout", "rejection"].includes(stage.name))}) throw new Error("Week7 guard: unexpected create; no retry allowed");
  if (a.jira_request && a.jira_request.path !== (a.operation === "create" ? "/rest/api/3/issue" : "/rest/api/3/issue/" + a.issue_key)) throw new Error("Week7 guard: unexpected mutation path");
}
return testItems;`;
  add("Week7 - Guard Planned Targets", "code", { jsCode: guard });
  w.connections["Build Jira Change Plan"] = { main: [[edge("Week7 - Guard Planned Targets")]] };
  w.connections["Week7 - Guard Planned Targets"] = { main: [[edge("Build Approval Preview")]] };
  const contextGuard = `const a = $input.first().json;
if (a.owner.account_id !== ${JSON.stringify(m.owner_account_id)} || a.project.key !== "SCRUM" || String(a.project.id) !== ${JSON.stringify(String(m.project.id))}) throw new Error("Week7 guard: saved Jira credential identity/project differs from terminal");
return $input.all();`;
  add("Week7 - Guard Jira Identity", "code", { jsCode: contextGuard });
  w.connections["Verify Jira Context"] = { main: [[edge("Week7 - Guard Jira Identity")]] };
  w.connections["Week7 - Guard Jira Identity"] = { main: [[edge("Jira - Find Existing Research Actions")]] };
  node("Prepare Jira Operation").parameters.jsCode = guard.replace("return testItems;", "") + `
if ($input.first().json.operation !== "skip" && !${JSON.stringify(["create", "rerun", "update", "timeout"].includes(stage.name))}) throw new Error("Week7 guard: this stage permits no Jira mutation");
` + node("Prepare Jira Operation").parameters.jsCode;
  if (stage.name === "stale") {
    assert.equal(allowed.length, 1);
    const template = node("Jira - Update Issue");
    const injected = add("Week7 - Edit After Preview", "httpRequest", {
      method: "PUT", url: `${JIRA_BASE}/rest/api/3/issue/${allowed[0]}`,
      authentication: "predefinedCredentialType", nodeCredentialType: "jiraSoftwareCloudApi",
      sendBody: true, specifyBody: "json", jsonBody: JSON.stringify({ fields: { summary: `${m.prefix} Deliberate edit after preview` } }),
      options: { timeout: 30000 },
    }, { credentials: template.credentials, alwaysOutputData: true, retryOnFail: false });
    const incoming = Object.values(w.connections).flatMap(c => c.main.flat()).filter(e => e.node === "Request Jira Action Approval");
    assert.equal(incoming.length, 1);
    incoming[0].node = injected.name;
    w.connections[injected.name] = { main: [[edge("Request Jira Action Approval")]] };
  }
  if (stage.name === "timeout") {
    add("Week7 - Lose Committed Create Response", "code", { jsCode: 'throw new Error("Week7 injected response loss after one real committed create; not a socket timeout");' }, { onError: "continueErrorOutput" });
    w.connections["Jira - Create Issue"].main[0] = [edge("Week7 - Lose Committed Create Response")];
    w.connections["Week7 - Lose Committed Create Response"] = { main: [[], [edge("Jira - Reconcile Uncertain Create")]] };
  }
  assert.equal(w.nodes.filter(n => n.type === "n8n-nodes-base.manualTrigger").length, 1);
  assert.ok(!w.nodes.some(n => /webhook|scheduleTrigger/.test(n.type)), "Test copy must not contain webhook triggers or schedules");
  assert.deepEqual(w.nodes.filter(n => n.type.includes("gmail")).map(n => n.name), liveGmail ? ["Request Jira Action Approval"] : []);
  for (const n of w.nodes.filter(n => n.type === "n8n-nodes-base.httpRequest")) {
    assert.ok(String(n.parameters.url).includes("robayetcse.atlassian.net") || String(n.parameters.url).includes("jira_request.path"), `Unexpected outbound HTTP node: ${n.name}`);
  }
  return {
    name: `Week7 ${m.run_id} ${stage.name}`, nodes: w.nodes, connections: w.connections,
    settings: { ...w.settings, saveManualExecutions: true, saveDataSuccessExecution: "all", saveDataErrorExecution: "all" },
  };
}

async function seedIssue(m, jira, groupName) {
  const group = m.groups[groupName];
  m.pending_seed = { group: groupName, action_key: group.action_key, at: new Date().toISOString() };
  saveManifest(m);
  const created = await jira("/issue", "POST", { fields: {
    project: { id: m.project.id }, issuetype: { id: m.task_type_id },
    summary: `${m.prefix} Seeded ${groupName} conflict fixture`, assignee: { accountId: m.owner_account_id },
    labels: ["research-action", m.label], priority: { id: m.medium_priority_id },
    description: { type: "doc", version: 1, content: [
      paragraph("--- n8n MANAGED SECTION START ---"), paragraph(`Research-Key: ${group.action_key}`),
      paragraph(`Source URL: ${group.source_url}`), paragraph("Seed fixture, not a recommendation."),
      paragraph("--- n8n MANAGED SECTION END ---"),
    ] },
  } });
  assert.match(created.key ?? "", /^SCRUM-[1-9][0-9]*$/);
  assert.ok(!["SCRUM-1", "SCRUM-2"].includes(created.key));
  m.issues[created.key] = { action_key: group.action_key, group: groupName, created_by: "fixture-setup" };
  m.pending_seed = null;
  saveManifest(m);
  assertOwned(m, created.key, await getIssue(jira, created.key));
}

export async function prepare(name) {
  requireLive();
  assert.ok(stages.includes(name), `Choose one of: ${stages.join(", ")}`);
  const m = loadManifest(), { n8n, jira, n8nBase } = client();
  assert.ok(m.setup_complete && !m.pending_seed && !m.pending_mutation && !m.pending_setup, "Incomplete or uncertain setup; reconcile the manifest before continuing");
  assert.ok(!m.stages.some(s => s.name === name), "Stage already prepared: collect its existing execution; never prepare again to replay a write");
  if (m.scope === "stale-timeout") {
    assert.ok(["stale", "timeout"].includes(name), "This pilot permits only stale approval and response loss");
  } else {
    assert.ok(m.stages.every(s => s.collected && s.verdict !== "FAIL"), "Collect and resolve the previous stage first");
    assert.equal(name, runStages(m)[m.stages.length], "Run stages in the documented order");
  }
  await verifyProduction(m, n8n);
  await verifyFixtureTables(m, n8n);
  const groupName = groupFor(name), group = m.groups[groupName];
  let matches = await searchExact(jira, group.action_key);
  const owned = Object.entries(m.issues).filter(([, i]) => i.action_key === group.action_key).map(([key]) => key);
  assert.ok(matches.every(i => owned.includes(i.key)), "Unexpected pre-existing issue carries this test action key; do not mutate it");
  if (name === "duplicate" || name === "stale") {
    assert.equal(matches.length, 0, "Seed target must be new");
    await seedIssue(m, jira, groupName);
    if (name === "duplicate") await seedIssue(m, jira, groupName);
    const count = name === "duplicate" ? 2 : 1;
    for (let attempt = 0; attempt < 10; attempt++) {
      matches = await searchExact(jira, group.action_key);
      if (matches.length === count) break;
      await sleep(1000);
    }
    assert.equal(matches.length, count, "Seed issues are not all indexed; stop, do not seed again");
  }
  if (["rerun", "update", "in-progress", "done"].includes(name)) assert.equal(matches.length, 1);
  if (["create", "rejection", "invalid-source", "timeout"].includes(name)) assert.equal(matches.length, 0);
  if (name === "update") {
    const key = matches[0].key, issue = await getIssue(jira, key);
    assertOwned(m, key, issue);
    outsideManaged(issue.fields.description);
    await updateOwned(m, jira, key, { fields: { description: {
      ...issue.fields.description,
      content: [paragraph("Week7 human-authored prefix"), ...issue.fields.description.content, paragraph("Week7 human-authored footer")],
    } } });
  }
  if (["in-progress", "done"].includes(name)) {
    const key = matches[0].key, issue = await getIssue(jira, key);
    assertOwned(m, key, issue);
    const transitions = await jira(`/issue/${key}/transitions`);
    const category = name === "done" ? "done" : "indeterminate";
    const choices = transitions.transitions.filter(t => t.to?.statusCategory?.key === category);
    const expectedName = name === "done" ? "Done" : "In Progress";
    const transition = choices.find(t => t.to.name === expectedName) ?? (choices.length === 1 ? choices[0] : null);
    assert.ok(transition, `BLOCKED: no unambiguous ${expectedName} transition; no substitute transition was applied`);
    await updateOwned(m, jira, key, { transition: { id: transition.id } }, true);
  }
  const before = {};
  for (const issue of matches) before[issue.key] = (await getIssue(jira, issue.key)).fields;
  const stage = { name, group: groupName, prepared_at: new Date().toISOString(), baseline_execution_id: "0", before, workflow_id: null, collected: false,
    ...(m.live_gmail_rejection === true && name === "rejection" ? { live_gmail: true } : {}),
  };
  const production = await n8n(`/workflows/${m.production.id}`);
  const fixture = buildFixture(production, m, stage);
  m.pending_setup = { kind: "workflow", name: fixture.name };
  saveManifest(m);
  const saved = await n8n("/workflows", "POST", fixture);
  stage.workflow_id = saved.id;
  m.stages.push(stage);
  m.pending_setup = null;
  saveManifest(m);
  const persisted = await n8n(`/workflows/${saved.id}`);
  assert.equal(persisted.active, false);
  assert.deepEqual(persisted.connections, fixture.connections);
  console.log(`Stage ${name}: open ${n8nBase}/workflow/${saved.id}\nClick Execute workflow ONCE and wait for completion (an error is expected for invalid-source, duplicate and stale).\nThen run: node tests/e2e/research-action-scenarios.mjs collect${m.scope === "stale-timeout" ? ` ${name}` : ""}\nManifest: ${reportPath()}`);
}

export async function main() {
  const [command, stage, ...extra] = process.argv.slice(2);
  assert.equal(extra.length, 0);
  if (command === "prepare") return prepare(stage);
  assert.ok(command === "collect", "Usage: research-action-scenarios.mjs prepare <stage> | collect [pilot stage]");
  return collectStage(stage);
}
if (isMain(import.meta.url)) main().catch(finishError);
