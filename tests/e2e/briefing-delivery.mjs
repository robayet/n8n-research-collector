// Installed n8n control-flow checks. Gmail and Data Table operations are fixtures:
// this never sends email and does not establish external exactly-once delivery.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { deliveryColumns } from "../../scripts/digest-delivery-columns.mjs";

const container = process.env.N8N_CONTAINER ?? "n8n";
const id = "digestCheck" + randomBytes(6).toString("hex");
const name = `Task E delivery runtime check ${id}`;
const temp = `/tmp/${id}.json`;
const original = JSON.parse(fs.readFileSync(new URL("../../workflows/Weekly Research Intelligence Briefing.json", import.meta.url), "utf8"));
const run = (args, { input, failureAllowed = false } = {}) => {
  const result = spawnSync("podman", args, { input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 90000 });
  if (!failureAllowed && result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error));
  return result;
};
const script = code => run(["exec", "-i", container, "node"], { input: code }).stdout;

console.log(script(`
const assert = require("node:assert/strict");
const {createRequire} = require("node:module");
const load = createRequire("/usr/local/lib/node_modules/n8n/package.json");
const root = require("node:path").dirname(load.resolve("n8n-nodes-base/package.json"));
const utils = require(root + "/dist/utils/sendAndWait/utils.js");
const generic = require(root + "/dist/nodes/Google/Gmail/GenericFunctions.js");
const {GmailV2} = require(root + "/dist/nodes/Google/Gmail/v2/GmailV2.node.js");
const {ScheduleTrigger} = require(root + "/dist/nodes/Schedule/ScheduleTrigger.node.js");
const {CronTime} = createRequire(root + "/package.json")("cron");
let calls = 0, waiting = false;
generic.googleApiRequest = async function(method, endpoint, body) {
  assert.equal(method, "POST");
  assert.equal(endpoint, "/gmail/v1/users/me/messages/send");
  assert.ok(body.raw);
  calls++;
  return {id: "fixture"};
};
const html = '<main><h1>Review</h1><p>&lt;img src=x onerror=alert(1)&gt; &amp; text<br>Another line. Literal \\\\n.</p><a href="https://example.test/a?b=1&amp;c=2">Source</a></main>';
const prepare = new Function("$input", "$", "$execution", "$workflow", ${JSON.stringify(original.nodes.find(node => node.name === "Prepare Delivery").parameters.jsCode)});
const draft = prepare(
  {all: () => [{json: {
    validated: true, send_allowed: false, html, subject: "Review",
    briefing_period: {start: "2026-11-09"},
    response_metadata: {model: "fixture"},
  }}]},
  () => ({first: () => ({json: {profile_version: "fixture", articles: [{}]}})}),
  {id: "fixture"}, {id: "fixture"}
)[0].json;
const expected = draft.html.replace(/\\\\n/g, "&#92;n").replace(/<br>/g, "<br/>");
const parameters = {
  resource: "message", operation: "sendAndWait", sendTo: "reviewer@example.test",
  subject: "Review", message: draft.approval_html, responseType: "approval",
  approvalOptions: { values: {approvalType: "double"} }, options: {appendAttribution: false}
};
const context = {
  getInputData: () => [{json: {draft: true}}],
  getNodeParameter: (key, index, fallback) => key.split(".").reduce((v,k) => v?.[k], parameters) ?? fallback,
  getNode: () => ({name: "Gmail fixture", typeVersion: 2.2}),
  getInstanceId: () => "fixture", continueOnFail: () => false,
  getSignedResumeUrl: query => "http://localhost:5678/fixture?approved=" + query.approved,
  putExecutionToWait: async () => {waiting = true;},
};
(async () => {
  const trigger = ${JSON.stringify(original.nodes.find(node => node.type === "n8n-nodes-base.scheduleTrigger"))};
  const timezone = ${JSON.stringify(original.settings.timezone)};
  assert.equal(timezone, "Europe/Stockholm");
  const rules = [];
  const staticData = {};
  await new ScheduleTrigger().trigger.call({
    getNode: () => trigger,
    getNodeParameter: () => trigger.parameters.rule,
    getTimezone: () => timezone,
    getWorkflowStaticData: () => staticData,
    getWorkflow: () => ({id: "schedule-fixture"}),
    getMode: () => "trigger",
    helpers: {registerCron: rule => rules.push(rule)},
    emit: () => assert.fail("Schedule verification must not execute the briefing"),
  });
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].source, {field: "weeks", size: 1});
  assert.match(rules[0].expression, /^\\d+ 0 8 \\* \\* 1$/);
  const cron = new CronTime(rules[0].expression, timezone);
  for (const [after, expected] of [
    ["2026-03-22T12:00:00Z", "2026-03-23T07:00"],
    ["2026-03-28T12:00:00Z", "2026-03-30T06:00"],
    ["2026-10-17T12:00:00Z", "2026-10-19T06:00"],
    ["2026-10-24T12:00:00Z", "2026-10-26T07:00"],
  ]) {
    const next = cron.getNextDateFrom(new Date(after), timezone);
    assert.equal(next.weekday, 1);
    assert.equal(next.hour, 8);
    assert.equal(next.minute, 0);
    assert.equal(next.toUTC().toFormat("yyyy-MM-dd'T'HH:mm"), expected);
  }
  console.log("PASS installed Schedule Trigger: weekly Monday 08:00 Stockholm, including both DST changes; no schedule registered.");
  const config = utils.getSendAndWaitConfig(context);
  assert.equal(config.message, expected);
  assert.equal(config.options.length, 2);
  const email = utils.createEmail(context);
  assert.ok(email.htmlBody.includes(expected));
  assert.doesNotMatch(email.htmlBody, /<img|<script/);
  await new GmailV2({}).execute.call(context);
  assert.equal(calls, 1);
  assert.equal(waiting, true);
  for (const approved of [true, false]) {
    const response = await utils.sendAndWaitWebhook.call({
      getRequestObject: () => ({method: "GET", headers: {"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36"}, query: {approved: String(approved)}}),
      getResponseObject: () => ({}), getNodeParameter: () => "approval",
    });
    assert.equal(response.workflowData[0][0].json.data.approved, approved);
    assert.ok(response.workflowData[0][0].json.data.respondedAt);
  }
  console.log("PASS installed Gmail: encoded HTML round-trips safely, two approval buttons, wait entered, boolean responses.");
})().catch(error => {console.error(error);process.exitCode=1;});
`));

const savedExecution = () => JSON.parse(script(`
const {DatabaseSync} = require("node:sqlite");
const {createRequire} = require("node:module");
const load = createRequire("/usr/local/lib/node_modules/n8n/package.json");
const flatted = createRequire(load.resolve("n8n-workflow"))("flatted");
const db = new DatabaseSync("/home/node/.n8n/database.sqlite", {readOnly: true});
const row = db.prepare("select e.status,d.data from execution_entity e join execution_data d on d.executionId=e.id where e.workflowId=? order by e.id desc limit 1").get(${JSON.stringify(id)});
console.log(JSON.stringify({status: row.status, result: flatted.parse(row.data).resultData}));
`));
const codeNode = (node, jsCode) => Object.assign(node, {
  type: "n8n-nodes-base.code", typeVersion: 2, parameters: { jsCode }, credentials: undefined,
});
const cases = [
  { name: "approved", approved: true, finalStatus: "sent", emails: 2 },
  { name: "rejected", approved: false, finalStatus: "rejected", emails: 1 },
  { name: "already-sent", initialStatus: "sent", emails: 0 },
  { name: "uncertain-prior-attempt", initialStatus: "approved", initialAttempt: true, emails: 0, error: true },
  { name: "send-timeout", approved: true, failSend: true, finalStatus: "failed", emails: 2, error: true },
  { name: "post-send-log-failure", approved: true, failSave: true, emails: 2, error: true },
  { name: "invalid-approval", approved: "true", finalStatus: "failed", emails: 1, error: true },
];
let imported = false;
try {
  for (const fixture of cases) {
    const workflow = structuredClone(original);
    workflow.id = id;
    workflow.name = name;
    workflow.active = false;
    const trigger = workflow.nodes.find(node => node.type === "n8n-nodes-base.scheduleTrigger");
    assert.ok(trigger, "Expected the production schedule trigger");
    // Fixture executions stay manual and never register a production schedule.
    Object.assign(trigger, {type: "n8n-nodes-base.manualTrigger", typeVersion: 1, parameters: {}});
    workflow.nodes = workflow.nodes.filter(node => node === trigger || node.name === "Build Research Evidence" || original.nodes.indexOf(original.nodes.find(n => n.name === node.name)) >= 9);
    const names = new Set(workflow.nodes.map(node => node.name));
    workflow.connections = Object.fromEntries(Object.entries(workflow.connections).filter(([name]) => names.has(name)));
    workflow.connections[trigger.name] = { main: [[{node: "Build Research Evidence", type: "main", index: 0}]] };
    workflow.connections["Build Research Evidence"] = { main: [[{node: "Render HTML Briefing", type: "main", index: 0}]] };
    codeNode(workflow.nodes.find(node => node.name === "Build Research Evidence"), `
      const state = $getWorkflowStaticData("global");
      state.rows = [];
      state.seeded = false;
      return [{json: {
        profile_version: "fixture-v1", articles: [{url: "https://example.test/one"}],
        validated: true, response_metadata: {model: "fixture-model", stop_reason: "end_turn"},
        briefing_period: {start: "2026-11-09", end_exclusive: "2026-11-16", timezone: "UTC"},
        briefing: {weekly_title: "Fixture briefing", executive_summary: "Fixture only.",
          themes: [], articles: [{url: "https://example.test/one", title: "Fixture", why_it_matters: "Fixture", key_points: ["Fixture"], confidence: "low"}],
          watchlist: [], limitations: "Fixture; not a live digest."}
      }}];`);
    for (const node of workflow.nodes) {
      if (node.type === "n8n-nodes-base.dataTable") {
        if (node.parameters.operation === "get") {
          codeNode(node, `
            const state = $getWorkflowStaticData("global");
            if (!state.seeded) {
              state.seeded = true;
              if (${JSON.stringify(fixture.initialStatus ?? null)}) state.rows = [{
                ...$("Prepare Delivery").first().json,
                delivery_status: ${JSON.stringify(fixture.initialStatus ?? null)},
                send_attempted_at: ${fixture.initialAttempt ? '"2026-11-11T22:00:00Z"' : "null"}
              }];
            }
            return state.rows.map(json => ({json}));`);
        } else {
          codeNode(node, `
            ${fixture.failSave && node.name === "Save Sent Delivery" ? 'throw new Error("Fixture: database unavailable after Gmail success");' : ""}
            const state = $getWorkflowStaticData("global");
            const row = Object.fromEntries(${JSON.stringify(deliveryColumns.map(column => column.name))}.map(key => [key, $input.first().json[key] ?? null]));
            state.rows = [{...row, id: 1}];
            return state.rows.map(json => ({json}));`);
        }
      } else if (node.type === "n8n-nodes-base.gmail") {
        const approval = node.parameters.operation === "sendAndWait";
        const fail = node.name === "Send Approved Briefing" && fixture.failSend;
        codeNode(node, fail ? 'throw new Error("Fixture: Gmail transport timeout; outcome uncertain");'
          : approval ? `return [{json: {data: {approved: ${JSON.stringify(fixture.approved)}, respondedAt: "2026-11-11T22:00:00Z"}}}];`
            : 'return [{json: {id: "final-fixture-id"}}];');
      }
    }
    run(["exec", "-i", container, "sh", "-c", 'umask 077; cat > "$1"', "sh", temp], { input: JSON.stringify(workflow) });
    run(["exec", container, "n8n", "import:workflow", `--input=${temp}`]);
    imported = true;
    run(["exec", "-e", `N8N_RUNNERS_BROKER_PORT=${19000 + Math.floor(Math.random() * 10000)}`, container, "n8n", "execute", `--id=${id}`, "--rawOutput"], { failureAllowed: fixture.error === true });
    const execution = savedExecution();
    assert.equal(execution.status, fixture.error ? "error" : "success", fixture.name);
    const data = execution.result.runData;
    const getOutput = name => data[name]?.at(-1)?.data?.main?.[0]?.[0]?.json;
    const emails = ["Request Gmail Approval", "Send Approved Briefing"].filter(name => data[name]).length;
    assert.equal(emails, fixture.emails, fixture.name);
    if (fixture.finalStatus) {
      const writer = fixture.finalStatus === "sent" ? "Save Sent Delivery" : fixture.finalStatus === "failed" ? "Save Failed Delivery" : "Save Approval Decision";
      assert.equal(getOutput(writer).delivery_status, fixture.finalStatus, fixture.name);
    }
    if (fixture.failSend || fixture.failSave) {
      assert.ok(getOutput("Save Final Send Attempt").send_attempted_at, fixture.name);
      assert.equal(data["Send Approved Briefing"].length, 1, "No automatic retry");
    }
    console.log(`PASS ${fixture.name}: ${execution.status}, ${emails} fixture email steps`);
  }
} finally {
  if (imported) script(`
    const assert = require("node:assert/strict");
    const {DatabaseSync} = require("node:sqlite");
    const db = new DatabaseSync("/home/node/.n8n/database.sqlite");
    db.exec("PRAGMA foreign_keys=ON");
    const row = db.prepare("select name,active from workflow_entity where id=?").get(${JSON.stringify(id)});
    assert.equal(row.name, ${JSON.stringify(name)});
    assert.equal(row.active, 0);
    db.prepare("delete from workflow_statistics where workflowId=?").run(${JSON.stringify(id)});
    db.prepare("delete from workflow_entity where id=?").run(${JSON.stringify(id)});
    console.log("Removed isolated runtime workflow and executions.");
  `);
  run(["exec", container, "rm", "--", temp]);
}
