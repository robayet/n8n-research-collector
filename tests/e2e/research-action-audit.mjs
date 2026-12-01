import assert from "node:assert/strict";
import fs from "node:fs";
import {
  runStages, client, loadManifest, saveManifest, reportPath, verifyProduction, verifyFixtureTables,
  getIssue, searchExact, rows, allPages, fingerprint, exactKey, adfText,
  dueDate, executionData, nodeItems, freshExecution, record, summary, redact,
  isMain, finishError, outsideManaged, sha,
} from "./research-action-helpers.mjs";

const scenarioIds = { create: [3, 4, 5], rerun: [6], update: [7], "in-progress": [8], done: [9], rejection: [10], "invalid-source": [11], duplicate: [12], stale: [13], timeout: [14] };
const mutationCount = (data, name) => (data[name] ?? []).length;
export function recordStageFailure(m, stage, error) {
  stage.collection_error = redact(error.message);
  stage.exit_code = 1;
  stage.verdict = "FAIL";
  for (const id of scenarioIds[stage.name]) record(m, id, "FAIL", "runtime evidence", stage.collection_error);
  if (stage.name === "create" && stage.exact_key_count === 0) {
    for (const id of [4, 5]) record(m, id, "BLOCKED", "live Jira", `No issue available to verify: creation failed in execution ${stage.execution_id}`);
  }
  m.verdict = summary(m);
}

export function verifyIssueFields(m, issue, planned) {
  assert.equal(issue.fields.project.key, "SCRUM");
  assert.equal(String(issue.fields.project.id), String(m.project.id));
  assert.equal(String(issue.fields.issuetype.id), String(m.task_type_id));
  assert.equal(issue.fields.summary, planned.jira_request.body.fields.summary);
  assert.equal(planned.owner_policy.account_id, m.owner_account_id, "Planned owner differs from the verified Jira identity");
  assert.equal(issue.fields.assignee?.accountId ?? "", m.owner_account_id);
  assert.equal(String(issue.fields.priority.id), String(m.medium_priority_id));
  assert.equal(issue.fields.priority.name, "Medium");
  assert.equal(issue.fields.duedate, dueDate(m.executed_at));
  assert.ok(exactKey(issue, planned.action_key));
  assert.ok(adfText(issue.fields.description).includes(planned.source_url));
  outsideManaged(issue.fields.description);
  assert.ok(issue.fields.labels.includes(m.label), "Test issue has no run label");
}

export async function collectStage(name) {
  const m = loadManifest(), { n8n, jira } = client();
  if (m.scope === "stale-timeout") assert.ok(["stale", "timeout"].includes(name), "Name the pilot stage to collect: stale or timeout");
  else assert.equal(name, undefined, "Collect the latest stage in the full Week 7 run");
  const stage = name ? m.stages.find(s => s.name === name) : m.stages.at(-1);
  assert.ok(stage?.workflow_id, "Prepare a stage and manually execute its workflow first");
  assert.ok(!stage.collected, "Stage already collected; prepare the next named stage, never execute the same fixture again");
  const attempts = await allPages(n8n, `/executions?workflowId=${encodeURIComponent(stage.workflow_id)}`);
  const fresh = freshExecution(attempts, stage);
  const execution = await n8n(`/executions/${fresh.id}?includeData=true`);
  const data = executionData(execution);
  stage.execution_id = String(execution.id);
  stage.execution_status = execution.status;
  stage.workflow_create_attempts = mutationCount(data, "Jira - Create Issue");
  stage.workflow_update_attempts = mutationCount(data, "Jira - Update Issue");
  stage.workflow_due_date_attempts = mutationCount(data, "Jira - Set Due Date");
  const group = m.groups[stage.group];
  try {
    await verifyProduction(m, n8n);
    await verifyFixtureTables(m, n8n);
    if (m.scope === "stale-timeout") {
      for (const [key, baseline] of Object.entries(m.protected)) {
        assert.equal(fingerprint((await getIssue(jira, key)).fields), baseline.fingerprint, `${key} changed since preflight`);
      }
    }
    const expectedError = ["invalid-source", "duplicate", "stale"].includes(stage.name);
    const timeoutFailure = stage.name === "timeout" && execution.status === "error";
    const matches = await searchExact(jira, group.action_key);
    const current = {};
    for (const match of matches) current[match.key] = await getIssue(jira, match.key);
    const logRows = (await rows(n8n, m.tables.research_action_log.id)).filter(r => r.action_key === group.action_key);
    const batches = (await rows(n8n, m.tables.research_action_audit.id)).filter(r => String(r.execution_id) === String(execution.id));
    const planned = nodeItems(data, "Build Jira Change Plan")[0];
    stage.issue_keys = matches.map(i => i.key);
    stage.action_log = logRows[0] ?? null;
    stage.batch_audit = batches[0] ?? null;
    stage.exact_key_count = matches.length;
    stage.native_create_errors = nodeItems(data, "Jira - Create Issue", 1).map(item => redact(typeof item.error === "string" ? item.error : item.error?.message ?? "Native Jira error without details"));
    assert.equal(execution.status, expectedError || timeoutFailure ? "error" : "success", `Unexpected execution outcome; inspect execution ${execution.id}${stage.native_create_errors.length ? ": " + stage.native_create_errors.join("; ") : ""}`);
    if (["create", "rerun", "update", "in-progress", "done", "stale", "timeout"].includes(stage.name)) assert.equal(matches.length, 1, "Expected exactly one Jira issue; indexing delay is not permission to replay a write");
    if (["create", "timeout"].includes(stage.name)) {
      assert.equal(stage.workflow_create_attempts, 1, "Expected one native create attempt");
      assert.equal(stage.workflow_update_attempts, 0);
      const key = matches[0].key;
      assert.ok(!["SCRUM-1", "SCRUM-2"].includes(key));
      assert.ok(current[key].fields.summary.startsWith(m.prefix));
      assert.ok(exactKey(current[key], group.action_key) && current[key].fields.labels.includes(m.label));
      m.issues[key] = { group: stage.group, action_key: group.action_key, created_by: "native-workflow" };
    } else assert.equal(stage.workflow_create_attempts, 0, "No new Jira issue was permitted");
    if (["rerun", "update"].includes(stage.name)) assert.equal(stage.workflow_update_attempts, 1);
    else assert.equal(stage.workflow_update_attempts, 0, "This stage must not update Jira through the mutation branch");
    if (["create", "timeout"].includes(stage.name)) assert.ok(stage.workflow_due_date_attempts <= 1, "Due-date finalization must not retry");
    else assert.equal(stage.workflow_due_date_attempts, 0, "This stage must not finalize a created issue");
    if (m.scope === "closure" && stage.name === "create") {
      assert.equal(stage.workflow_due_date_attempts, 1, "Closure must exercise the corrected due-date write");
      assert.equal(nodeItems(data, "Jira - Set Due Date", 1).length, 0, "Due-date write returned an error");
    }
    if (["create", "rerun", "update", "timeout"].includes(stage.name) && !timeoutFailure) {
      assert.ok(planned, "No planned action was recorded");
      verifyIssueFields(m, current[matches[0].key], planned);
      assert.equal(mutationCount(data, "Jira - Verify Issue"), 1 + stage.workflow_due_date_attempts, "Issue was not retrieved after every mutation");
      assert.equal(nodeItems(data, "Verify Jira Issue Fields").at(-1)?.action_status, ["create", "timeout"].includes(stage.name) ? "CREATED" : "UPDATED");
      assert.equal(logRows.length, 1);
      assert.equal(logRows[0].action_status, ["create", "timeout"].includes(stage.name) ? "CREATED" : "UPDATED");
      assert.equal(batches[0]?.status, "executed");
    }
    if (stage.name === "rerun") {
      assert.deepEqual(matches.map(i => i.key), Object.keys(stage.before), "Rerun must reuse the original Jira issue");
    }
    if (stage.name === "update") {
      const key = matches[0].key;
      assert.deepEqual(outsideManaged(current[key].fields.description), outsideManaged(stage.before[key].description), "Human ADF outside the managed section changed");
      assert.ok(outsideManaged(stage.before[key].description).length > 0, "No user-owned content was seeded");
      assert.notEqual(adfText(current[key].fields.description), adfText(stage.before[key].description), "Managed description did not change");
      assert.equal(adfText(current[key].fields.description), adfText(planned.jira_request.body.fields.description), "Jira did not persist the planned description");
      assert.equal(current[key].fields.assignee?.accountId ?? "", stage.before[key].assignee?.accountId ?? "");
      assert.match(current[key].fields.summary, /revised$/);
    }
    if (["in-progress", "done"].includes(stage.name)) {
      const key = matches[0].key;
      assert.deepEqual(current[key].fields, stage.before[key], "Skipped issue was modified after its transition baseline");
      assert.equal(current[key].fields.status.statusCategory.key, stage.name === "done" ? "done" : "indeterminate");
      assert.equal(planned.operation, "skip");
      assert.equal(mutationCount(data, "Jira - Skip Existing Issue"), 1);
      assert.equal(logRows[0]?.action_status, "SKIPPED");
      assert.equal(logRows[0]?.owner_account_id, current[key].fields.assignee?.accountId ?? "");
      assert.equal(batches[0]?.status, "executed");
    }
    if (stage.name === "rejection") {
      assert.equal(matches.length, 0);
      assert.equal(nodeItems(data, "Interpret Jira Approval")[0]?.decision, "rejected");
      assert.equal(logRows[0]?.action_status, "REJECTED");
      assert.equal(logRows[0]?.approval_status, "Rejected");
      assert.equal(batches[0]?.status, "rejected");
      assert.equal(batches[0]?.decision, "rejected");
      if (stage.live_gmail) {
        const request = execution.workflowData?.nodes?.find(n => n.name === "Request Jira Action Approval");
        assert.equal(request?.type, "n8n-nodes-base.gmail");
        assert.equal(request.parameters.operation, "sendAndWait");
        assert.equal(mutationCount(data, request.name), 1);
        assert.equal(nodeItems(data, request.name)[0]?.data?.approved, false);
      }
    }
    if (stage.name === "invalid-source") {
      const message = execution.data.resultData.error?.message ?? "";
      assert.match(message, /not in the research evidence/);
      assert.equal(matches.length, 0);
      assert.equal((await searchExact(jira, sha(`${group.source_url}/unknown`))).length, 0, "The rejected source has a matching Jira issue");
      assert.ok(!data["Build Approval Preview"] && !data["Request Jira Action Approval"]);
      assert.equal(logRows.length, 0);
      assert.equal(batches.length, 0);
    }
    if (stage.name === "duplicate") {
      assert.equal(matches.length, 2);
      assert.match(execution.data.resultData.error?.message ?? "", /manual reconciliation/);
      assert.ok(!data["Build Approval Preview"]);
      assert.equal(logRows.length, 0);
      for (const issue of matches) assert.deepEqual(current[issue.key].fields, stage.before[issue.key], "Duplicate-conflict fixture was changed");
    }
    if (stage.name === "stale") {
      assert.equal(mutationCount(data, "Week7 - Edit After Preview"), 1);
      const recheck = nodeItems(data, "Revalidate Jira State")[0];
      assert.equal(recheck?.revalidated, false);
      assert.ok(recheck.stale_reasons.some(r => /updated timestamp changed/.test(r.reason)));
      assert.equal(batches[0]?.status, "stale");
      assert.equal(logRows[0]?.action_status, "FAILED");
      assert.ok(logRows[0].last_error);
      const { summary, updated, ...unchanged } = current[matches[0].key].fields;
      const { summary: previousSummary, updated: previousUpdated, ...before } = stage.before[matches[0].key];
      assert.equal(summary, `${m.prefix} Deliberate edit after preview`);
      assert.notEqual(summary, previousSummary);
      assert.notEqual(updated, previousUpdated);
      assert.deepEqual(unchanged, before, "Jira changed beyond the deliberate post-preview edit");
    }
    if (stage.name === "timeout") {
      assert.equal(mutationCount(data, "Week7 - Lose Committed Create Response"), 1);
      assert.equal(mutationCount(data, "Jira - Reconcile Uncertain Create"), 1);
      if (timeoutFailure) {
        assert.equal(logRows[0]?.action_status, "FAILED");
        assert.ok(logRows[0].last_error);
      } else assert.equal(nodeItems(data, "Resolve Uncertain Jira Create")[0]?.issue_key, matches[0].key);
    }
    if (logRows.length) {
      assert.equal(logRows.length, 1);
      const log = logRows[0];
      assert.equal(String(log.execution_id), String(execution.id));
      assert.equal(log.source_url, group.source_url);
      assert.ok(log.created_at && log.updated_at);
      assert.equal(batches.length, 1);
      assert.equal(String(batches[0].execution_id), String(execution.id));
      if (["CREATED", "UPDATED", "SKIPPED"].includes(log.action_status)) {
        const actual = current[log.jira_issue_key];
        assert.ok(actual, "Audit points to an unexpected Jira issue");
        assert.equal(log.jira_issue_url, `${m.jira_base}/browse/${actual.key}`);
        assert.equal(log.owner_account_id, actual.fields.assignee?.accountId ?? "");
        assert.equal(log.priority, actual.fields.priority?.name ?? "");
        assert.equal(log.due_date, actual.fields.duedate ?? "");
        assert.equal(log.approval_status, "Approved");
      }
      const earlier = m.stages.filter(s => s !== stage && s.group === stage.group && s.action_log).at(-1)?.action_log;
      if (earlier) {
        assert.equal(log.created_at, earlier.created_at, "Original created_at changed");
        assert.equal(String(log.id), String(earlier.id), "Upsert inserted another action row");
        assert.ok(Date.parse(log.updated_at) > Date.parse(earlier.updated_at), "updated_at was not refreshed");
      }
    }
    stage.collected = true;
    stage.verdict = (stage.name === "rejection" && !stage.live_gmail) || timeoutFailure ? "PARTIAL" : "PASS";
    stage.exit_code = 0;
    stage.coverage = stage.name === "rejection" ? (stage.live_gmail ? "live Gmail send and rejection; no Jira mutation" : "simulated approval; live Gmail UNVERIFIED") : stage.name === "timeout" ? "live Jira + injected post-commit response loss" : "live Jira / real n8n tables; simulated approval";
    for (const id of scenarioIds[stage.name]) record(m, id, stage.verdict, stage.coverage, `Execution ${execution.id}; exact-key matches=${matches.length}; native creates=${stage.workflow_create_attempts}; updates=${stage.workflow_update_attempts}${timeoutFailure ? "; safe failure logged; automatic reconciliation did not complete" : ""}`);
    m.verdict = summary(m);
    saveManifest(m);
    const next = runStages(m)[m.stages.length];
    const guidance = m.scope === "stale-timeout" ? "Pilot evidence saved separately from the full Week 7 run." :
      next ? `Next: node tests/e2e/research-action-scenarios.mjs prepare ${next}` : "Next: node tests/e2e/research-action-audit.mjs";
    console.log(`${stage.name}: ${stage.verdict}, execution ${execution.id}.\n${guidance}\nProgress: ${JSON.stringify(summary(m).counts)}`);
  } catch (error) {
    recordStageFailure(m, stage, error);
    saveManifest(m);
    throw error;
  }
}

export async function finalAudit() {
  const m = loadManifest(), { n8n, jira } = client();
  try {
  assert.deepEqual(m.stages.map(s => s.name), runStages(m), "Finish the named stages for this run before final audit");
  assert.ok(m.stages.every(s => s.collected && s.exit_code === 0), "Uncollected or failing stage remains");
  await verifyProduction(m, n8n);
  await verifyFixtureTables(m, n8n);
  for (const [key, baseline] of Object.entries(m.protected)) {
    assert.equal(fingerprint((await getIssue(jira, key)).fields), baseline.fingerprint, `${key} changed since preflight; investigate external activity before sign-off`);
  }
  const logs = await rows(n8n, m.tables.research_action_log.id);
  const batches = await rows(n8n, m.tables.research_action_audit.id);
  const expectedKeys = new Set(m.stages.map(s => s.action_log?.action_key).filter(Boolean));
  assert.equal(logs.length, expectedKeys.size, "Missing or unexpected action log rows");
  assert.equal(batches.length, m.stages.filter(s => s.batch_audit).length, "Unexpected or missing batch audit rows");
  const seen = new Set();
  for (const row of logs) {
    assert.ok(!seen.has(row.action_key), "Duplicate business key in action log");
    seen.add(row.action_key);
    const last = m.stages.filter(s => s.action_log?.action_key === row.action_key).at(-1);
    assert.ok(last, "Unexpected action log");
    assert.equal(fingerprint(row), fingerprint(last.action_log), "Action log changed after collection");
  }
  for (const stage of m.stages.filter(s => s.batch_audit)) {
    const matches = batches.filter(r => String(r.id) === String(stage.batch_audit.id));
    assert.equal(matches.length, 1);
    assert.equal(fingerprint(matches[0]), fingerprint(stage.batch_audit), "Historical batch record changed");
  }
  for (const stage of m.stages) {
    const execution = await n8n(`/executions/${stage.execution_id}?includeData=true`);
    assert.equal(execution.workflowId, stage.workflow_id);
    assert.equal(execution.status, stage.execution_status);
    const data = executionData(execution);
    assert.equal(mutationCount(data, "Jira - Create Issue"), stage.workflow_create_attempts);
    assert.equal(mutationCount(data, "Jira - Update Issue"), stage.workflow_update_attempts);
    assert.equal(mutationCount(data, "Jira - Set Due Date"), stage.workflow_due_date_attempts);
  }
  const states = new Set(m.stages.map(s => s.action_log?.action_status).filter(Boolean));
  const expectedStates = m.scope === "jira-controls" ? ["CREATED", "UPDATED", "SKIPPED"] :
    m.scope === "gmail-rejection" ? ["REJECTED"] : m.scope === "closure" ? ["CREATED", "REJECTED", "FAILED"] : ["CREATED", "UPDATED", "SKIPPED", "REJECTED", "FAILED"];
  if (m.scope === "gmail-rejection") assert.equal(m.stages[0].verdict, "PASS", "Gmail-only audit requires an actual Gmail rejection");
  for (const state of expectedStates) assert.ok(states.has(state), `No real-table evidence for ${state}`);
  for (const [key, owned] of Object.entries(m.issues)) {
    const actual = await getIssue(jira, key);
    assert.ok(actual.fields.labels.includes(m.label) && exactKey(actual, owned.action_key), "Cleanup inventory contains an unowned issue");
  }
  record(m, 15, "PASS", "real isolated Data Tables + historical n8n execution evidence", `${expectedStates.join("/")} verified; one row per business key and collected snapshots unchanged`);
  m.cleanup_proposal = {
    approved: false, deleted: false, issue_keys: Object.keys(m.issues),
    workflow_ids: m.stages.map(s => s.workflow_id), table_ids: Object.values(m.tables).map(t => t.id),
    note: "Inventory only. No deletion, archiving, row reset or execution cleanup is authorized.",
  };
  m.verdict = summary(m);
  m.audit_exit_code = 0;
  saveManifest(m);
  const markdown = `# Runtime Validation Report

Target: ${m.jira_base}, SCRUM; run ${m.run_id}

## Summary

Overall: **${m.verdict.overall}**

Local baseline: 44 passed, 0 failed, exit_code: 0 before runner implementation.
Runtime collection: ${m.stages.length} stages, all collector exit_code: 0.
Audit verifier: exit_code: 0.

| # | Scenario | Status | Coverage |
|---|---|---|---|
${m.results.map(r => `| ${r.id} | ${r.name} | ${r.status} | ${r.coverage ?? "not run"} |`).join("\n")}

## Coverage limits

- ${m.verdict.gaps.join("\n- ")}
- Manual n8n editor execution; no independent browser rendering verification.
- Real n8n/Jira used; no Docker provisioning claim. Podman readiness was checked during planning.

## Evidence

Manifest: ${reportPath()}
Protected issues SCRUM-1 and SCRUM-2 unchanged; production workflow unchanged and inactive.
Historical batch rows and collected action-log snapshots checked independently.

## Cleanup proposal — not approved or executed

- Issues: ${m.cleanup_proposal.issue_keys.join(", ")}
- Workflows: ${m.cleanup_proposal.workflow_ids.join(", ")}
- Tables: ${m.cleanup_proposal.table_ids.join(", ")}

Keep all resources until a separate exact-target cleanup approval.

## Verdict

\`\`\`text
environment:
  node: AVAILABLE — ${m.environment.node}
  docker: NOT_USED — existing Podman-backed n8n; Docker absent in planning checks
  playwright: NOT_REQUIRED — no application browser flow in the approved scope
  infra-tier: PRIMARY — real existing n8n, live Jira, real isolated Data Tables
  browser-tier: SKIPPED — no automated browser checks
startup: PASS — existing server /healthz and authenticated API checks; no server restart
integration: PASS — exit_code: 0; ${m.stages.length} staged runtime collectors; real API/table persistence
e2e: PARTIAL — exit_code: 0; ${m.verdict.counts.PASS} PASS, ${m.verdict.counts.PARTIAL} PARTIAL, ${m.verdict.counts.FAIL} FAIL; see coverage limits above
overall: ${m.verdict.overall} — explicit coverage gaps require sign-off
\`\`\`
`;
  if (process.env.WEEK7_REPORT_MD) fs.writeFileSync(process.env.WEEK7_REPORT_MD, markdown, { mode: 0o600 });
  console.log(markdown);
  } catch (error) {
    record(m, 15, "FAIL", "independent audit", redact(error.message));
    m.audit_exit_code = 1;
    saveManifest(m);
    throw error;
  }
}

if (isMain(import.meta.url)) finalAudit().catch(finishError);
