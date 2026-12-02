// Dedicated deployment script for Week 8: AI Research Investigation Agent.
// Leaves all Week 5, Week 6, and Week 7 workflows and scripts untouched.
//
// Usage:
//   node scripts/push-week8.mjs [--tools-only | --publish-agent]
//
// Required env:
//   N8N_BASE_URL, N8N_API_KEY
// Optional env:
//   W8_WEBHOOK_AUTH_CREDENTIAL_ID   (required on first agent deploy; n8n httpHeaderAuth credential ID)
//   W8_WEBHOOK_AUTH_CREDENTIAL_NAME (optional display name)
//   ANTHROPIC_CREDENTIAL_ID         (overrides saved/default anthropicApi credential ID)
//   ANTHROPIC_CREDENTIAL_NAME       (optional display name)
//   W8_ANTHROPIC_MODEL              (overrides default lower-cost model: claude-haiku-4-5-20251001)
import assert from "node:assert/strict";
import fs from "node:fs";

process.on("uncaughtException", error => {
  console.error(error instanceof assert.AssertionError ? `Week 8 push stopped: ${error.message}` : error);
  process.exit(1);
});

const args = process.argv.slice(2);
const allowedFlags = new Set(["--tools-only", "--publish-agent"]);
assert.ok(
  args.length === 0 || (args.length === 1 && allowedFlags.has(args[0])),
  "Usage: node scripts/push-week8.mjs [--tools-only | --publish-agent]",
);
const toolsOnly = args[0] === "--tools-only";
const publishAgent = args[0] === "--publish-agent";

const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const key = process.env.N8N_API_KEY;
assert.ok(base && key, "Export N8N_BASE_URL and N8N_API_KEY first");
{
  const u = new URL(base);
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  assert.ok(
    u.protocol === "https:" || (u.protocol === "http:" && isLoopback),
    `Refusing to send N8N_API_KEY over plain HTTP to non-localhost host (${u.hostname}); use HTTPS`,
  );
}

const SEARCH_FILE = "W8 Tool - Search Research Corpus.json";
const FETCH_FILE = "W8 Tool - Fetch Source Evidence.json";
const AGENT_FILE = "AI Research Investigation Agent - Week 8.json";

const load = file => JSON.parse(fs.readFileSync(new URL(`../workflows/${file}`, import.meta.url), "utf8"));
const payload = wf => ({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: wf.settings });

async function api(path, method = "GET", body) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    redirect: "error",
    headers: { "X-N8N-API-KEY": key, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function listWorkflows() {
  const all = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`/workflows?${query}`);
    all.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

async function resolveTableIds() {
  const tables = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`/data-tables?${query}`);
    tables.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);

  const required = ["research_articles", "w8_investigation_sources", "research_investigations"];
  const map = new Map();
  for (const name of required) {
    const matches = tables.filter(t => t.name === name);
    assert.equal(matches.length, 1, `Expected exactly one Data Table named "${name}" (run scripts/create-w8-tables.mjs first)`);
    map.set(name, matches[0].id);
  }
  return map;
}

function bindExactTableIds(workflow, tableMap) {
  for (const node of workflow.nodes) {
    if (node.type === "n8n-nodes-base.dataTable" && node.parameters?.dataTableId) {
      const targetName = node.parameters.dataTableId.cachedResultName || node.parameters.dataTableId.value;
      const exactId = tableMap.get(targetName);
      if (exactId) {
        node.parameters.dataTableId = {
          __rl: true,
          value: exactId,
          mode: "id",
          cachedResultName: targetName,
        };
      }
    }
  }
}

function assertCredentialId(id, envName) {
  assert.ok(
    typeof id === "string" &&
      /^[A-Za-z0-9_-]{1,40}$/.test(id) &&
      !id.startsWith("sk-ant-") &&
      !id.startsWith("ATATT"),
    `${envName} must be an n8n credential ID (not a raw API key or secret)`,
  );
}

async function verifyWorkflow(id, local, { published }) {
  const saved = await api(`/workflows/${id}`);
  if (published) {
    assert.equal(saved.active, true, `${saved.name} must be published/active`);
  } else {
    assert.equal(saved.active, false, `${saved.name} must stay inactive`);
  }
  assert.deepEqual(saved.connections, local.connections, `${saved.name}: connections differ`);
  for (const node of local.nodes) {
    assert.ok(saved.nodes.some(item => item.name === node.name), `${saved.name}: missing node ${node.name}`);
  }
  console.log(`Verified: ${saved.name} (${id})${published ? " - published" : " - inactive"}`);
  return saved;
}

async function upsertByName(existingList, workflow, { publish = false, allowActiveUpdate = false } = {}) {
  const matches = existingList.filter(item => item.name === workflow.name);
  assert.ok(matches.length <= 1, `More than one workflow named "${workflow.name}"`);
  const current = matches.length ? await api(`/workflows/${matches[0].id}`) : undefined;
  if (current && !allowActiveUpdate) {
    assert.equal(current.active, false, `Stop: "${workflow.name}" is active. Unpublish it or pass --publish-agent.`);
  }
  const saved = current
    ? await api(`/workflows/${current.id}`, "PUT", payload(workflow))
    : await api("/workflows", "POST", payload(workflow));
  if (publish) {
    await api(`/workflows/${saved.id}/publish`, "POST", {});
  }
  await verifyWorkflow(saved.id, workflow, { published: publish });
  return { id: saved.id, current };
}

const existingWorkflows = await listWorkflows();
const tableMap = await resolveTableIds();

// 1. Deploy and publish both read-only tool sub-workflows (sub-workflow triggers start nothing independently).
const searchWf = load(SEARCH_FILE);
bindExactTableIds(searchWf, tableMap);
const { id: searchId } = await upsertByName(existingWorkflows, searchWf, {
  publish: true,
  allowActiveUpdate: true,
});

const fetchWf = load(FETCH_FILE);
bindExactTableIds(fetchWf, tableMap);
const { id: fetchId } = await upsertByName(existingWorkflows, fetchWf, {
  publish: true,
  allowActiveUpdate: true,
});

if (toolsOnly) {
  console.log(`Week 8 tools deployed: search=${searchId}, fetch=${fetchId}`);
  process.exit(0);
}

// 2. Bind tool workflow IDs, optional model override, and credentials on the main agent workflow.
const agentWf = load(AGENT_FILE);
bindExactTableIds(agentWf, tableMap);
const agentMatches = existingWorkflows.filter(item => item.name === agentWf.name);
assert.ok(agentMatches.length <= 1, `More than one workflow named "${agentWf.name}"`);
const currentAgent = agentMatches.length ? await api(`/workflows/${agentMatches[0].id}`) : undefined;

const searchToolNode = agentWf.nodes.find(n => n.name === "Tool - Search Research Corpus");
const fetchToolNode = agentWf.nodes.find(n => n.name === "Tool - Fetch Source Evidence");
const knowledgeToolNode = agentWf.nodes.find(n => n.name === "Tool - Search Persistent Research Knowledge");
const claudeNode = agentWf.nodes.find(n => n.name === "Anthropic Chat Model");
const webhookNode = agentWf.nodes.find(n => n.name === "Webhook - Research Investigation");
assert.ok(searchToolNode && fetchToolNode && claudeNode && webhookNode, "Week 8 agent workflow is missing required nodes");

searchToolNode.parameters.workflowId.value = searchId;
fetchToolNode.parameters.workflowId.value = fetchId;
if (knowledgeToolNode) {
  const w9Retrieval = existingWorkflows.find(w => w.name === "Research Knowledge Retrieval - Week 9");
  if (w9Retrieval) {
    knowledgeToolNode.parameters.workflowId.value = w9Retrieval.id;
  }
}

if (process.env.W8_ANTHROPIC_MODEL) {
  claudeNode.parameters.model.value = process.env.W8_ANTHROPIC_MODEL.trim();
  claudeNode.parameters.model.cachedResultName = process.env.W8_ANTHROPIC_MODEL.trim();
}

const savedAnthropic = currentAgent?.nodes?.find(n => n.name === claudeNode.name)?.credentials?.anthropicApi;
const anthropicCred = process.env.ANTHROPIC_CREDENTIAL_ID
  ? { id: process.env.ANTHROPIC_CREDENTIAL_ID, name: process.env.ANTHROPIC_CREDENTIAL_NAME ?? "Anthropic account" }
  : savedAnthropic ?? claudeNode.credentials?.anthropicApi;
assert.ok(anthropicCred?.id, "Export ANTHROPIC_CREDENTIAL_ID or select an Anthropic API credential first");
assertCredentialId(anthropicCred.id, "ANTHROPIC_CREDENTIAL_ID");
claudeNode.credentials = { anthropicApi: anthropicCred };

const savedHeaderAuth = currentAgent?.nodes?.find(n => n.name === webhookNode.name)?.credentials?.httpHeaderAuth;
const headerAuthCred = process.env.W8_WEBHOOK_AUTH_CREDENTIAL_ID
  ? {
      id: process.env.W8_WEBHOOK_AUTH_CREDENTIAL_ID,
      name: process.env.W8_WEBHOOK_AUTH_CREDENTIAL_NAME ?? "W8 Investigation Header Auth",
    }
  : savedHeaderAuth;
assert.ok(
  headerAuthCred?.id,
  "Create a Header Auth credential in n8n and export W8_WEBHOOK_AUTH_CREDENTIAL_ID before first deployment",
);
assertCredentialId(headerAuthCred.id, "W8_WEBHOOK_AUTH_CREDENTIAL_ID");
webhookNode.credentials = { httpHeaderAuth: headerAuthCred };

const { id: agentId } = await upsertByName(existingWorkflows, agentWf, {
  publish: publishAgent,
  allowActiveUpdate: publishAgent,
});

console.log(
  `Week 8 deployment complete: search=${searchId}, fetch=${fetchId}, agent=${agentId} (${publishAgent ? "published" : "inactive"})`,
);
