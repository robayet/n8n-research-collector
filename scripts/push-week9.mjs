// Dedicated deployment script for Week 9: Persistent Research Knowledge Ingestion & Hybrid Retrieval.
// Leaves Week 5, 6, and 7 workflows and scripts untouched.
//
// Usage:
//   node --env-file=.env.week8.local --env-file=.env.week9.local scripts/push-week9.mjs
//
// Required env:
//   N8N_BASE_URL, N8N_API_KEY
//   OPENROUTER_CREDENTIAL_ID (required on first deploy; n8n httpHeaderAuth credential ID for OpenRouter API)
// Optional env:
//   OPENROUTER_CREDENTIAL_NAME (default: "OpenRouter API")
import assert from "node:assert/strict";
import fs from "node:fs";

process.on("uncaughtException", error => {
  console.error(error instanceof assert.AssertionError ? `Week 9 push stopped: ${error.message}` : error);
  process.exit(1);
});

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

const INGEST_FILE = "Research Knowledge Ingestion - Week 9.json";
const RETRIEVAL_FILE = "Research Knowledge Retrieval - Week 9.json";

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

  const required = ["research_articles", "research_knowledge_chunks", "w8_investigation_sources"];
  const map = new Map();
  for (const name of required) {
    const matches = tables.filter(t => t.name === name);
    assert.equal(matches.length, 1, `Expected exactly one Data Table named "${name}"`);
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
      !id.startsWith("sk-") &&
      !id.startsWith("Bearer"),
    `${envName} must be an n8n credential ID (not a raw API key or Bearer token)`,
  );
}

function bindOpenRouterCredential(workflow, current) {
  const httpNodes = workflow.nodes.filter(
    n => n.type === "n8n-nodes-base.httpRequest" && n.parameters?.genericAuthType === "httpHeaderAuth",
  );
  for (const node of httpNodes) {
    const savedCred = current?.nodes?.find(n => n.name === node.name)?.credentials?.httpHeaderAuth;
    const cred = process.env.OPENROUTER_CREDENTIAL_ID
      ? {
          id: process.env.OPENROUTER_CREDENTIAL_ID,
          name: process.env.OPENROUTER_CREDENTIAL_NAME ?? "OpenRouter API",
        }
      : savedCred;
    assert.ok(cred?.id, "Create the OpenRouter API Header Auth credential in n8n and export OPENROUTER_CREDENTIAL_ID");
    assertCredentialId(cred.id, "OPENROUTER_CREDENTIAL_ID");
    node.credentials = { httpHeaderAuth: cred };
  }
}

async function upsertAndPublish(existingList, workflow, tableMap) {
  const matches = existingList.filter(item => item.name === workflow.name);
  assert.ok(matches.length <= 1, `More than one workflow named "${workflow.name}"`);
  const current = matches.length ? await api(`/workflows/${matches[0].id}`) : undefined;
  bindExactTableIds(workflow, tableMap);
  bindOpenRouterCredential(workflow, current);

  const saved = current
    ? await api(`/workflows/${current.id}`, "PUT", payload(workflow))
    : await api("/workflows", "POST", payload(workflow));
  await api(`/workflows/${saved.id}/publish`, "POST", {});

  const verified = await api(`/workflows/${saved.id}`);
  assert.equal(verified.active, true, `${verified.name} must be published`);
  assert.deepEqual(verified.connections, workflow.connections, `${verified.name}: connections differ`);
  for (const node of workflow.nodes) {
    assert.ok(verified.nodes.some(n => n.name === node.name), `${verified.name}: missing node ${node.name}`);
  }
  console.log(`Verified: ${verified.name} (${verified.id}) - published`);
  return verified.id;
}

const existingWorkflows = await listWorkflows();
const tableMap = await resolveTableIds();

const ingestId = await upsertAndPublish(existingWorkflows, load(INGEST_FILE), tableMap);
const retrievalId = await upsertAndPublish(existingWorkflows, load(RETRIEVAL_FILE), tableMap);

console.log(`Week 9 deployment complete: ingestion=${ingestId}, retrieval=${retrievalId}`);
