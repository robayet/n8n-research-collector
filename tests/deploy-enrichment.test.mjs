import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { actionAuditColumns } from "../scripts/action-audit-columns.mjs";
import { actionLogColumns } from "../scripts/action-log-columns.mjs";

const script = fileURLToPath(new URL("../scripts/deploy-enrichment.sh", import.meta.url));
const key = "test-only-api-key";
const engineId = "rsScoringEngine1";
const labId = "fvc845BgNwHlSIgN";
const hasPty = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"], { stdio: "ignore" }).status === 0;
const terminalDriver = String.raw`
import errno, os, pty, select, signal, sys, time

key = os.environ.pop("TEST_PROMPT_KEY")
pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], [sys.argv[1]])

output = b""
sent = False
while True:
    ready, _, _ = select.select([terminal], [], [], 5)
    if not ready:
        os.kill(pid, signal.SIGTERM)
        raise TimeoutError("Terminal did not produce output")
    try:
        chunk = os.read(terminal, 8192)
    except OSError as error:
        if error.errno == errno.EIO:
            break
        raise
    if not chunk:
        break
    output += chunk
    if not sent and b"n8n API key:" in output:
        time.sleep(0.1)
        os.write(terminal, (key + "\n").encode())
        sent = True
os.close(terminal)
sys.stdout.buffer.write(output)
_, status = os.waitpid(pid, 0)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
`;

function cleanEnv() {
  const env = { ...process.env };
  for (const name of [
    "N8N_API_KEY", "N8N_BASE_URL", "SOURCE_TABLE", "ENRICHMENT_TABLE", "LAB_WORKFLOW_ID", "GMAIL_CREDENTIAL_ID", "GMAIL_CREDENTIAL_NAME",
    "JIRA_CREDENTIAL_ID", "JIRA_CREDENTIAL_NAME",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NODE_USE_ENV_PROXY",
  ]) delete env[name];
  return env;
}

async function run(env, { terminal = false, args = [], briefing = false, deliveryTable = false, actionAuditTable = false } = {}) {
  const pushFlag = briefing === true ? "--briefing-only" : briefing;
  const command = briefing || deliveryTable || actionAuditTable ? process.execPath : terminal ? "python3" : script;
  const commandArgs = terminal
    ? ["-c", terminalDriver, script]
    : briefing ? [fileURLToPath(new URL("../scripts/push-workflows.mjs", import.meta.url)), pushFlag]
      : deliveryTable ? [fileURLToPath(new URL("../scripts/create-digest-delivery-table.mjs", import.meta.url))]
        : actionAuditTable ? [fileURLToPath(new URL("../scripts/create-action-audit-table.mjs", import.meta.url)), ...(actionAuditTable === "log" ? ["--action-log"] : [])] : args;
  const child = spawn(command, commandArgs, {
    cwd: os.tmpdir(),
    env: terminal ? { ...env, TEST_PROMPT_KEY: key } : env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [status, signal] = await once(child, "close");
  return { status, signal, stdout, stderr, prompted: stdout.includes("n8n API key:") };
}

async function mockN8n(t, { failTableRead = false, engineStatus, engineRedirect } = {}) {
  const state = {
    tables: [{ id: "source-id", name: "research_articles", projectId: "test-project", columns: [] }],
    workflows: new Map([
      [engineId, { id: engineId, name: "Old engine", active: false, nodes: [], connections: {} }],
      [labId, { id: labId, name: "Old lab", active: false, nodes: [], connections: {} }],
    ]),
    requests: [],
    errors: [],
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const request = `${req.method} ${url.pathname}`;
    state.requests.push(request);
    const reply = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    try {
      if (req.headers["x-n8n-api-key"] !== key) return reply(401, { message: "Invalid API key" });
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;

      if (request === "GET /api/v1/data-tables") {
        return failTableRead ? reply(403, { message: "Forbidden" }) : reply(200, { data: state.tables });
      }
      if (request === "POST /api/v1/data-tables") {
        const table = { id: `table-${state.tables.length}`, ...body };
        state.tables.push(table);
        return reply(201, table);
      }
      const columns = url.pathname.match(/^\/api\/v1\/data-tables\/([^/]+)\/columns$/);
      if (req.method === "POST" && columns) {
        const table = state.tables.find(item => item.id === columns[1]);
        if (!table) return reply(404, { message: "Table not found" });
        table.columns.push(body);
        return reply(201, body);
      }
      if (request === "GET /api/v1/workflows") return reply(200, { data: [...state.workflows.values()] });
      if (request === "POST /api/v1/workflows") {
        const workflow = { id: "retry-id", active: false, ...body };
        state.workflows.set(workflow.id, workflow);
        return reply(201, workflow);
      }
      const match = url.pathname.match(/^\/api\/v1\/workflows\/([^/]+)(?:\/(publish))?$/);
      if (match) {
        const workflow = state.workflows.get(match[1]);
        if (!workflow) return reply(404, { message: "Workflow not found" });
        if (req.method === "GET" && !match[2]) {
          if (match[1] === engineId && engineRedirect) {
            res.writeHead(302, { location: engineRedirect });
            return res.end();
          }
          if (match[1] === engineId && engineStatus) return reply(engineStatus, { message: "Engine request failed" });
          return reply(200, workflow);
        }
        if (req.method === "PUT" && !match[2]) {
          Object.assign(workflow, body);
          return reply(200, workflow);
        }
        if (req.method === "POST" && match[2] === "publish") {
          workflow.active = true;
          return reply(200, workflow);
        }
      }
      return reply(404, { message: `Unexpected request: ${request}` });
    } catch (error) {
      state.errors.push(error);
      return reply(500, { message: error.message });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return { state, base: `http://127.0.0.1:${server.address().port}` };
}

test("deploys and reruns the real scripts against an isolated API", async t => {
  fs.accessSync(script, fs.constants.X_OK);
  const { state, base } = await mockN8n(t);
  const env = { ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key };

  const first = await run(env);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Enrichment deployment completed/);
  assert.doesNotMatch(first.stdout + first.stderr, new RegExp(key));

  const table = state.tables.find(item => item.name === "research_enrichment");
  assert.ok(table);
  assert.equal(table.projectId, "test-project");
  assert.ok(table.columns.some(column => column.name === "last_error"));
  const engine = state.workflows.get(engineId);
  const lab = state.workflows.get(labId);
  const retry = state.workflows.get("retry-id");
  assert.equal(engine.name, "Research Scoring Engine");
  assert.equal(engine.active, true);
  assert.equal(lab.active, false);
  assert.equal(retry.active, false);
  assert.equal(lab.nodes.find(node => node.name === "Score via Research Scoring Engine").parameters.workflowId.value, engineId);
  assert.equal(retry.nodes.find(node => node.name === "Execute Enrichment").parameters.workflowId.value, labId);

  table.columns = table.columns.filter(column => column.name !== "last_error");
  const second = await run(env);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(table.columns.some(column => column.name === "last_error"));
  assert.equal(state.requests.filter(request => request === "POST /api/v1/data-tables").length, 1);
  assert.equal(state.requests.filter(request => request === "POST /api/v1/workflows").length, 1);
  assert.equal(state.requests.filter(request => request === "PUT /api/v1/workflows/retry-id").length, 1);
  assert.deepEqual(state.errors, []);
});

test("briefing-only creates and updates only the inactive briefing without touching tables", async t => {
  const { state, base } = await mockN8n(t);
  const env = { ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key };
  for (const attempt of [1, 2]) {
    const result = await run(attempt === 1 ? { ...env, GMAIL_CREDENTIAL_ID: "gmail-test-id" } : env, { briefing: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verified: Weekly Research Intelligence Briefing/);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(key));
  }
  const saved = state.workflows.get("retry-id");
  assert.equal(saved.name, "Weekly Research Intelligence Briefing");
  assert.equal(saved.active, false);
  const local = JSON.parse(fs.readFileSync(new URL("../workflows/Weekly Research Intelligence Briefing.json", import.meta.url), "utf8"));
  assert.equal(saved.nodes.length, local.nodes.length);
  for (const node of saved.nodes.filter(node => node.type === "n8n-nodes-base.gmail")) {
    assert.equal(node.credentials.gmailOAuth2.id, "gmail-test-id");
  }
  assert.equal(state.requests.filter(request => request === "POST /api/v1/workflows").length, 1);
  assert.equal(state.requests.filter(request => request === "PUT /api/v1/workflows/retry-id").length, 1);
  assert.ok(state.requests.every(request => ["GET /api/v1/workflows", "POST /api/v1/workflows", "GET /api/v1/workflows/retry-id", "PUT /api/v1/workflows/retry-id"].includes(request)));
  assert.deepEqual(state.errors, []);
});

test("research-to-action-only creates and updates only the inactive workflow with a Jira credential", async t => {
  const { state, base } = await mockN8n(t);
  const env = { ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key };
  const missing = await run(env, { briefing: "--research-to-action-only" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /JIRA_CREDENTIAL_ID/);
  const token = await run({ ...env, JIRA_CREDENTIAL_ID: "ATATT3xFakeToken-abc_def=12345678" }, { briefing: "--research-to-action-only" });
  assert.notEqual(token.status, 0);
  assert.match(token.stderr, /not an API token/);
  assert.equal(state.requests.filter(request => request.startsWith("POST ")).length, 0);
  for (const attempt of [1, 2]) {
    const result = await run(attempt === 1 ? { ...env, JIRA_CREDENTIAL_ID: "jira-test-id" } : env, { briefing: "--research-to-action-only" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verified: Research-to-Action Automation/);
  }
  const local = JSON.parse(fs.readFileSync(new URL("../workflows/Research-to-Action Automation.json", import.meta.url), "utf8"));
  const saved = [...state.workflows.values()].find(workflow => workflow.name === local.name);
  assert.equal(saved.active, false);
  assert.deepEqual(saved.connections, local.connections);
  const jiraNodes = saved.nodes.filter(node => node.type === "n8n-nodes-base.jira" || node.parameters.nodeCredentialType === "jiraSoftwareCloudApi");
  assert.ok(jiraNodes.some(node => node.name === "Jira - Verify Issue"));
  for (const node of jiraNodes) assert.deepEqual(node.credentials.jiraSoftwareCloudApi, { id: "jira-test-id", name: "Jira SW Cloud account" });
  assert.deepEqual(
    saved.nodes.find(node => node.name === "Request Jira Action Approval").credentials.gmailOAuth2,
    local.nodes.find(node => node.name === "Request Jira Action Approval").credentials.gmailOAuth2,
  );
  assert.ok(saved.nodes.some(node => node.name === "Jira - Recheck Existing Research Actions"));
  assert.ok(saved.nodes.some(node => node.name === "Jira - Create Issue"));
  assert.equal(saved.nodes.find(node => node.name === "Generate Action Proposals - Claude").credentials.anthropicApi.id, "81piHx8r4R3nzPGn");
  assert.equal(state.requests.filter(request => request === "POST /api/v1/workflows").length, 1);
  assert.ok(state.requests.every(request => /^(GET|POST|PUT) \/api\/v1\/workflows/.test(request)));
  assert.deepEqual(state.errors, []);
});

test("research-to-action-only reuses the saved Jira credential for newly added Jira nodes", async t => {
  const { state, base } = await mockN8n(t);
  const credential = { id: "saved-jira-id", name: "Jira SW Cloud account" };
  state.workflows.set("r2a-id", {
    id: "r2a-id", name: "Research-to-Action Automation", active: false,
    nodes: [{ name: "Jira - Get Project", credentials: { jiraSoftwareCloudApi: credential } }],
  });
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key }, { briefing: "--research-to-action-only" });
  assert.equal(result.status, 0, result.stderr);
  const saved = state.workflows.get("r2a-id");
  for (const name of ["Jira - Recheck Existing Research Actions", "Jira - Create Issue", "Jira - Update Issue", "Jira - Set Due Date", "Jira - Verify Issue"]) {
    assert.deepEqual(saved.nodes.find(node => node.name === name).credentials.jiraSoftwareCloudApi, credential);
  }
});

test("research-to-action-only refuses to guess when saved Jira nodes use different credentials", async t => {
  const { state, base } = await mockN8n(t);
  state.workflows.set("r2a-id", {
    id: "r2a-id", name: "Research-to-Action Automation", active: false,
    nodes: [
      { name: "Jira - Get Project", credentials: { jiraSoftwareCloudApi: { id: "jira-a", name: "A" } } },
      { name: "Jira - Get Owner", credentials: { jiraSoftwareCloudApi: { id: "jira-b", name: "B" } } },
    ],
  });
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key }, { briefing: "--research-to-action-only" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JIRA_CREDENTIAL_ID/);
  assert.ok(state.requests.every(request => request.startsWith("GET ")));
});

test("briefing-only rejects an empty saved Gmail credential before making workflow changes", async t => {
  const { state, base } = await mockN8n(t);
  state.workflows.set("briefing-id", {
    id: "briefing-id", name: "Weekly Research Intelligence Briefing", active: false,
    nodes: [{ name: "Request Gmail Approval", credentials: { gmailOAuth2: {} } }],
  });
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key }, { briefing: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GMAIL_CREDENTIAL_ID/);
  assert.ok(state.requests.every(request => request.startsWith("GET ")));
});

test("delivery table provisioning creates once, adds missing columns, and refuses incompatible types", async t => {
  const { state, base } = await mockN8n(t);
  const env = { ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key };
  for (const attempt of [1, 2]) {
    const result = await run(env, { deliveryTable: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verified digest_delivery_log/);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(key));
  }
  const table = state.tables.find(table => table.name === "digest_delivery_log");
  assert.equal(table.projectId, "test-project");
  assert.equal(state.requests.filter(request => request === "POST /api/v1/data-tables").length, 1);
  const removed = table.columns.pop();
  assert.equal((await run(env, { deliveryTable: true })).status, 0);
  assert.deepEqual(table.columns.at(-1), removed);
  table.columns.find(column => column.name === "candidate_count").type = "string";
  const failed = await run(env, { deliveryTable: true });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Unexpected type for candidate_count/);
  assert.ok(state.requests.every(request => request.includes("/data-tables")));
});

test("action audit table provisioning creates the expected project-scoped schema without rows", async t => {
  const { state, base } = await mockN8n(t);
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key }, { actionAuditTable: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verified "research_action_audit"/);
  const table = state.tables.find(item => item.name === "research_action_audit");
  assert.equal(table.projectId, "test-project");
  assert.deepEqual(table.columns, actionAuditColumns);
  assert.ok(state.requests.every(request => request === "GET /api/v1/data-tables" || request === "POST /api/v1/data-tables"));
});

test("action log provisioning is idempotent and restores missing columns without changing rows", async t => {
  const { state, base } = await mockN8n(t);
  const env = { ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run(env, { actionAuditTable: "log" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verified "research_action_log"/);
  }
  const table = state.tables.find(item => item.name === "research_action_log");
  assert.equal(table.projectId, "test-project");
  assert.deepEqual(table.columns, actionLogColumns);
  assert.equal(state.requests.filter(request => request === "POST /api/v1/data-tables").length, 1);
  const missing = table.columns.pop();
  assert.equal((await run(env, { actionAuditTable: "log" })).status, 0);
  assert.deepEqual(table.columns.at(-1), missing);
  table.columns[0].type = "number";
  assert.notEqual((await run(env, { actionAuditTable: "log" })).status, 0);
  assert.ok(state.requests.every(request => request.includes("/data-tables") && !request.includes("/rows")));
});

test("briefing-only refuses to update an active briefing", async t => {
  const { state, base } = await mockN8n(t);
  state.workflows.set("briefing-id", { id: "briefing-id", name: "Weekly Research Intelligence Briefing", active: true });
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key }, { briefing: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Stop: Weekly Research Intelligence Briefing is active/);
  assert.ok(state.requests.every(request => request.startsWith("GET ")));
});

test("defaults to localhost and runs from outside the repository", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "n8n-deploy-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const log = path.join(temp, "calls");
  fs.writeFileSync(path.join(temp, "node"), "#!/bin/sh\nprintf '%s %s\\n' \"$N8N_BASE_URL\" \"$1\" >> \"$TEST_CALLS\"\n", { mode: 0o755 });
  const result = await run({ ...cleanEnv(), PATH: `${temp}${path.delimiter}${process.env.PATH}`, N8N_API_KEY: key, TEST_CALLS: log });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^http:\/\/localhost:5678 .*\/create-enrichment-table\.mjs$/);
  assert.match(calls[1], /^http:\/\/localhost:5678 .*\/push-workflows\.mjs$/);
});

test("stops before deploying workflows when table setup fails", async t => {
  const { state, base } = await mockN8n(t, { failTableRead: true });
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HTTP 403/);
  assert.match(result.stderr, /Table setup failed; workflows were not deployed/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(key));
  assert.deepEqual(state.requests, ["GET /api/v1/data-tables"]);
});

test("reports possible partial changes if workflow deployment fails", async t => {
  const { state, base } = await mockN8n(t);
  state.workflows.get(labId).active = true;
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Stop: the lab is active/);
  assert.match(result.stderr, /Workflow deployment failed; earlier changes may already have been applied/);
  assert.equal(state.workflows.get(engineId).active, true);
  assert.ok(!state.requests.includes(`PUT /api/v1/workflows/${labId}`));
  assert.ok(!state.requests.includes("POST /api/v1/workflows"));
});

test("distinguishes a missing scoring engine from an authorization failure", async t => {
  for (const status of [403, 404]) {
    const { state, base } = await mockN8n(t, { engineStatus: status });
    const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`HTTP ${status}`));
    if (status === 404) assert.match(result.stderr, /Import the scoring engine/);
    else assert.doesNotMatch(result.stderr, /Import the scoring engine/);
    assert.ok(!state.requests.includes(`PUT /api/v1/workflows/${engineId}`));
  }
});

test("does not forward the API key when the engine endpoint redirects", async t => {
  let redirectRequests = 0;
  const target = http.createServer((req, res) => {
    redirectRequests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  t.after(() => new Promise((resolve, reject) => target.close(error => error ? reject(error) : resolve())));
  const engineRedirect = `http://127.0.0.1:${target.address().port}/unexpected`;
  const { base } = await mockN8n(t, { engineRedirect });
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base, N8N_API_KEY: key });
  assert.notEqual(result.status, 0);
  assert.equal(redirectRequests, 0);
  assert.match(result.stderr, /Workflow deployment failed/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(key));
});

test("rejects missing credentials, arguments and incompatible table overrides", async () => {
  const missing = await run(cleanEnv());
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Set N8N_API_KEY or run this script in a terminal/);

  const unexpected = await run(cleanEnv(), { args: ["unexpected"] });
  assert.equal(unexpected.status, 2);
  assert.match(unexpected.stderr, /Usage:/);

  for (const name of ["SOURCE_TABLE", "ENRICHMENT_TABLE"]) {
    for (const value of ["different_table", ""]) {
      const result = await run({ ...cleanEnv(), N8N_API_KEY: key, [name]: value });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /exported workflows require/);
    }
  }
});

test("prompts for the API key without echoing it", {
  skip: !hasPty,
}, async t => {
  const { base } = await mockN8n(t);
  const result = await run({ ...cleanEnv(), N8N_BASE_URL: base }, { terminal: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.prompted, true);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(key));
  assert.match(result.stdout, /Enrichment deployment completed/);
});
