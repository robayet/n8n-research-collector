import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { deliveryColumns } from "../scripts/digest-delivery-columns.mjs";

const workflow = JSON.parse(fs.readFileSync(new URL("../workflows/Weekly Research Intelligence Briefing.json", import.meta.url), "utf8"));
const node = name => workflow.nodes.find(entry => entry.name === name);
const execute = (name, values, contexts = {}, executionId = "execution-1") =>
  new Function("$input", "$", "$execution", "$workflow", node(name).parameters.jsCode)(
    { all: () => values.map(json => ({ json })) },
    name => {
      assert.ok(Object.hasOwn(contexts, name), `Missing context: ${name}`);
      return { first: () => ({ json: contexts[name] }) };
    },
    { id: executionId }, { id: "workflow-1" },
  );
const one = (...args) => execute(...args)[0].json;
const evidence = {
  profile_version: "profile|v1",
  articles: [{ url: "https://example.test/one" }, { url: "https://example.test/two" }],
};
const preview = {
  validated: true, send_allowed: false,
  briefing: { weekly_title: "Weekly research", executive_summary: "Review these claims.", limitations: "RSS only." },
  briefing_period: { start: "2026-11-09", end_exclusive: "2026-11-16", timezone: "UTC" },
  response_metadata: { model: "claude-opus-4-8" },
  subject: "Research\r\nbriefing", html: "<html><main>Escaped preview.</main></html>",
};
const draft = () => one("Prepare Delivery", [structuredClone(preview)], { "Build Research Evidence": evidence });
const decision = approved => one("Interpret Approval", [{ data: { approved, respondedAt: "2026-11-11T22:00:00Z" } }], { "Verify Draft Ready": draft() });
const approved = () => decision(true);

test("delivery keys stay stable across executions and vary by reporting week or profile", () => {
  const first = draft();
  const rerun = one("Prepare Delivery", [preview], { "Build Research Evidence": evidence }, "execution-2");
  assert.equal(first.delivery_key, rerun.delivery_key);
  assert.notEqual(first.execution_id, rerun.execution_id);
  assert.match(first.delivery_key, /profile%7Cv1/);
  for (const [changedPreview, changedEvidence] of [
    [{ ...preview, briefing_period: { ...preview.briefing_period, start: "2026-11-16" } }, evidence],
    [preview, { ...evidence, profile_version: "profile-v2" }],
  ]) {
    assert.notEqual(one("Prepare Delivery", [changedPreview], { "Build Research Evidence": changedEvidence }).delivery_key, first.delivery_key);
  }
  assert.equal(first.recipient, "robayet.cse@gmail.com");
  assert.equal(first.model, preview.response_metadata.model);
  assert.equal(first.candidate_count, 2);
  assert.equal(first.subject, "Research briefing");
  assert.ok(first.html.includes(first.delivery_key));
  assert.throws(() => one("Prepare Delivery", [{ ...preview, validated: false }], { "Build Research Evidence": evidence }), /validated/);
  assert.throws(() => one("Prepare Delivery", [preview], { "Build Research Evidence": { ...evidence, profile_version: "" } }), /metadata/);
});

test("sent records stop cleanly; every existing unsent or ambiguous record blocks another email", () => {
  const prepared = draft();
  const contexts = { "Prepare Delivery": prepared };
  assert.deepEqual(one("Check Delivery Key", [{}], contexts), prepared);
  assert.deepEqual(execute("Check Delivery Key", [{ ...prepared, delivery_status: "sent" }], contexts), []);
  for (const status of ["draft_ready", "approved", "rejected", "failed", "unexpected", null]) {
    assert.throws(() => execute("Check Delivery Key", [{ ...prepared, delivery_status: status }], contexts), /Reconcile/);
  }
  assert.throws(() => execute("Check Delivery Key", [prepared, prepared], contexts), /duplicate/);
  assert.throws(() => execute("Check Delivery Key", [{ ...prepared, delivery_key: "other-key" }], contexts), /mismatched/);
});

test("native approval requires a real boolean, and disapproval never enters the final-send branch", () => {
  assert.equal(decision(true).delivery_status, "approved");
  assert.equal(decision(false).delivery_status, "rejected");
  assert.equal(decision(false).approved_at, null);
  assert.ok(decision(true).approved_at);
  for (const data of [{}, { approved: "true" }, { approved: 1 }, { approved: null }, { approved: true, respondedAt: "invalid" }]) {
    assert.throws(() => execute("Interpret Approval", [{ data }], { "Verify Draft Ready": draft() }), /invalid or expired/);
  }
  const gate = node("Was Briefing Approved");
  assert.equal(gate.parameters.conditions.options.typeValidation, "strict");
  assert.equal(gate.parameters.conditions.conditions[0].rightValue, "approved");
  assert.deepEqual(workflow.connections[gate.name].main[1], []);
});

test("approval, draft and send-attempt writes must return the expected persisted row", () => {
  for (const [name, contextName, value] of [
    ["Verify Draft Ready", "Check Delivery Key", draft()],
    ["Verify Approval Decision", "Interpret Approval", approved()],
  ]) {
    assert.deepEqual(one(name, [value], { [contextName]: value }), value);
    for (const rows of [[{}], [], [value, value], [{ ...value, execution_id: "other-execution" }]]) {
      assert.throws(() => execute(name, rows, { [contextName]: value }), /not persisted/);
    }
  }
  const value = approved();
  const attempt = one("Authorize Final Send", [value], { "Verify Approval Decision": value });
  assert.ok(attempt.send_attempted_at);
  assert.match(attempt.last_error, /uncertain/);
  assert.deepEqual(one("Verify Final Send Attempt", [attempt], { "Authorize Final Send": attempt }), attempt);
  assert.throws(() => execute("Verify Final Send Attempt", [{ ...attempt, send_attempted_at: null }], { "Authorize Final Send": attempt }), /not persisted/);
});

test("a resumed approval cannot overwrite a sent or reconciled delivery record", () => {
  const value = approved();
  const pending = { ...value, delivery_status: "draft_ready" };
  assert.deepEqual(one("Verify Approval Ownership", [pending], { "Interpret Approval": value }), value);
  for (const patch of [
    { delivery_status: "sent" }, { delivery_status: "rejected" }, { execution_id: "another" },
    { created_at: "changed" }, { send_attempted_at: "2026-11-11T22:15:00Z" },
  ]) {
    assert.throws(() => execute("Verify Approval Ownership", [{ ...pending, ...patch }], { "Interpret Approval": value }), /log changed while waiting/);
  }
});

test("final send rechecks approval ownership and blocks sent, stale, and already-attempted deliveries", () => {
  const value = approved();
  for (const patch of [
    { delivery_status: "sent" }, { delivery_status: "rejected" }, { execution_id: "other-execution" },
    { delivery_key: "another" }, { recipient: "other@example.test" }, { approved_at: null },
    { send_attempted_at: "2026-11-11T22:10:00Z" }, { sent_at: "2026-11-11T22:10:00Z" },
    { gmail_message_id: "already-sent" },
  ]) {
    assert.throws(() => execute("Authorize Final Send", [{ ...value, ...patch }], { "Verify Approval Decision": value }), /Final send blocked/);
  }
  assert.throws(() => execute("Authorize Final Send", [], { "Verify Approval Decision": value }), /blocked/);
  assert.throws(() => execute("Authorize Final Send", [value], { "Verify Approval Decision": decision(false) }), /blocked/);
});

test("Gmail receipts are required; failures preserve attempt markers and cannot overwrite sent rows", () => {
  const value = approved();
  const attempt = one("Authorize Final Send", [value], { "Verify Approval Decision": value });
  const sent = one("Prepare Sent Receipt", [{ id: "gmail-message" }], { "Verify Final Send Attempt": attempt });
  assert.equal(sent.delivery_status, "sent");
  assert.equal(sent.gmail_message_id, "gmail-message");
  assert.equal(sent.last_error, null);
  assert.equal(sent.send_attempted_at, attempt.send_attempted_at);
  assert.ok(sent.sent_at);
  for (const result of [{}, { error: "timeout" }, { id: "" }]) {
    assert.throws(() => execute("Prepare Sent Receipt", [result], { "Verify Final Send Attempt": attempt }), /Outcome uncertain/);
  }
  assert.deepEqual(one("Verify Sent Delivery", [sent], { "Prepare Sent Receipt": sent }), sent);
  assert.throws(() => execute("Verify Sent Delivery", [{}], { "Prepare Sent Receipt": sent }), /never retry/);
  const error = one("Capture Delivery Error", [{ error: { message: "Gmail timeout" } }], { "Prepare Delivery": draft() });
  assert.match(error.last_error, /Gmail timeout/);
  const failed = one("Prepare Failed Delivery", [attempt], { "Prepare Delivery": draft(), "Capture Delivery Error": error });
  assert.equal(failed.delivery_status, "failed");
  assert.equal(failed.send_attempted_at, attempt.send_attempted_at);
  assert.throws(() => execute("Prepare Failed Delivery", [sent], { "Prepare Delivery": draft(), "Capture Delivery Error": error }), /cannot safely update/);
});

test("all Gmail sends disable retries and route failures into a persisted error followed by a stop", () => {
  for (const name of ["Request Gmail Approval", "Send Approved Briefing"]) {
    const gmail = node(name);
    assert.equal(gmail.type, "n8n-nodes-base.gmail");
    assert.equal(gmail.retryOnFail, false);
    assert.equal(gmail.onError, "continueErrorOutput");
    assert.equal(gmail.parameters.sendTo, "={{ $json.recipient }}");
    assert.equal(workflow.connections[name].main[1][0].node, "Capture Delivery Error");
  }
  assert.equal(node("Request Gmail Approval").parameters.operation, "sendAndWait");
  assert.equal(node("Request Gmail Approval").parameters.approvalOptions.values.approvalType, "double");
  assert.equal(node("Request Gmail Approval").parameters.subject, "Review: Weekly Research Intelligence Briefing");
  assert.equal(node("Request Gmail Approval").parameters.message, "={{ $json.approval_html }}");
  for (const name of ["Save Draft Ready", "Save Approval Decision", "Save Final Send Attempt", "Save Sent Delivery", "Save Failed Delivery"]) {
    const writer = node(name);
    assert.equal(writer.parameters.operation, "upsert");
    assert.equal(writer.parameters.filters.conditions[0].keyName, "delivery_key");
    assert.equal(writer.parameters.dataTableId.value, "digest_delivery_log");
    assert.deepEqual(Object.keys(writer.parameters.columns.value), deliveryColumns.map(column => column.name));
    assert.equal(writer.onError, undefined);
  }
  assert.equal(workflow.connections["Save Failed Delivery"].main[0][0].node, "Stop Failed Delivery");
  assert.equal(workflow.connections["Verify Sent Delivery"], undefined);
  assert.equal(workflow.settings.saveDataErrorExecution, "all");
  assert.equal(workflow.settings.saveDataSuccessExecution, "all");
  assert.equal(workflow.settings.saveManualExecutions, true);
});
