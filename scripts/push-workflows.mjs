// Pushes enrichment workflows by default, only the weekly briefing with --briefing-only,
// or only the Research-to-Action Automation with --research-to-action-only (needs JIRA_CREDENTIAL_ID the first time).
// The lab and retry workflow stay inactive; the engine has only a sub-workflow trigger, so publishing it starts nothing on its own.
import assert from "node:assert/strict";
import fs from "node:fs";

// Print only the reason for an expected deployment stop instead of a full assertion dump.
process.on("uncaughtException", error => {
  console.error(error instanceof assert.AssertionError ? `Push stopped: ${error.message}` : error);
  process.exit(1);
});

const args = process.argv.slice(2);
const singleWorkflows = {
  "--briefing-only": "Weekly Research Intelligence Briefing.json",
  "--research-to-action-only": "Research-to-Action Automation.json",
};
assert.ok(args.length === 0 || (args.length === 1 && Object.hasOwn(singleWorkflows, args[0])), "Usage: node scripts/push-workflows.mjs [--briefing-only | --research-to-action-only]");
const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const key = process.env.N8N_API_KEY;
assert.ok(base && key, "Export N8N_BASE_URL and N8N_API_KEY first");
const LAB_ID = process.env.LAB_WORKFLOW_ID ?? "fvc845BgNwHlSIgN";
const ENGINE_ID = "rsScoringEngine1";

async function api(path, method = "GET", body, { notFoundMessage } = {}) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    redirect: "error",
    headers: { "X-N8N-API-KEY": key, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  const details = `${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`;
  assert.ok(response.ok, response.status === 404 && notFoundMessage ? `${details}. ${notFoundMessage}` : details);
  return text ? JSON.parse(text) : null;
}
const load = file => JSON.parse(fs.readFileSync(new URL(`../workflows/${file}`, import.meta.url), "utf8"));
const payload = workflow => ({ name: workflow.name, nodes: workflow.nodes, connections: workflow.connections, settings: workflow.settings });

async function verify(id, local, { published = false } = {}) {
  const saved = await api(`/workflows/${id}`);
  if (!published) assert.equal(saved.active, false, `${saved.name} must stay inactive`);
  assert.deepEqual(saved.connections, local.connections, `${saved.name}: connections differ`);
  for (const node of local.nodes) assert.ok(saved.nodes.some(item => item.name === node.name), `${saved.name}: missing node ${node.name}`);
  console.log(`Verified: ${saved.name} (${id})${published ? " - published" : ""}`);
}

async function pushInactiveByName(workflow) {
  const existing = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`/workflows?${query}`);
    existing.push(...page.data.filter(item => item.name === workflow.name));
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(existing.length <= 1, `More than one workflow named "${workflow.name}"`);
  const current = existing.length ? await api(`/workflows/${existing[0].id}`) : undefined;
  if (current) {
    assert.equal(current.active, false, `Stop: ${workflow.name} is active`);
  }
  const credentialSpecs = [
    { type: "gmailOAuth2", env: "GMAIL", label: "Gmail OAuth2", fallbackName: "Gmail account", uses: node => node.type === "n8n-nodes-base.gmail" },
    {
      type: "jiraSoftwareCloudApi", env: "JIRA", label: "Jira Software Cloud API", fallbackName: "Jira SW Cloud account",
      uses: node => node.type === "n8n-nodes-base.jira" || node.parameters?.nodeCredentialType === "jiraSoftwareCloudApi",
    },
  ];
  for (const spec of credentialSpecs) {
    // New nodes added locally have no saved credential yet; reuse the one already selected
    // on other nodes of the saved workflow, but only when that choice is unambiguous.
    const savedIds = [...new Map((current?.nodes ?? [])
      .map(saved => saved.credentials?.[spec.type])
      .filter(credential => credential?.id)
      .map(credential => [credential.id, credential])).values()];
    const sharedSaved = savedIds.length === 1 ? savedIds[0] : undefined;
    for (const node of workflow.nodes.filter(spec.uses)) {
      const configured = process.env[`${spec.env}_CREDENTIAL_ID`]
        ? { id: process.env[`${spec.env}_CREDENTIAL_ID`], name: process.env[`${spec.env}_CREDENTIAL_NAME`] ?? spec.fallbackName }
        : current?.nodes?.find(saved => saved.name === node.name)?.credentials?.[spec.type] ?? node.credentials?.[spec.type] ?? sharedSaved;
      assert.ok(configured?.id, `Select a ${spec.label} credential for ${node.name}, or export ${spec.env}_CREDENTIAL_ID before deploying`);
      // Guards against pasting an API token (e.g. Atlassian "ATATT…") where the n8n credential ID belongs.
      assert.ok(/^[A-Za-z0-9_-]{1,40}$/.test(configured.id) && !configured.id.startsWith("ATATT"),
        `${spec.env}_CREDENTIAL_ID must be the n8n credential ID (from the credential's URL in n8n), not an API token`);
      node.credentials = { ...node.credentials, [spec.type]: configured };
    }
  }
  const saved = existing.length
    ? await api(`/workflows/${existing[0].id}`, "PUT", payload(workflow))
    : await api("/workflows", "POST", payload(workflow));
  await verify(saved.id, workflow);
}

if (args.length) {
  await pushInactiveByName(load(singleWorkflows[args[0]]));
} else {
  const engine = load("Research Scoring Engine.json");
  await api(`/workflows/${ENGINE_ID}`, "GET", undefined, {
    notFoundMessage: `Import the scoring engine with ID ${ENGINE_ID} (see README, Research Scoring Engine)`,
  });
  await api(`/workflows/${ENGINE_ID}`, "PUT", payload(engine));
  await api(`/workflows/${ENGINE_ID}/publish`, "POST", {});
  await verify(ENGINE_ID, engine, { published: true });

  const lab = load("Research Article Enrichment - Lab.json");
  assert.equal(lab.nodes.find(node => node.name === "Score via Research Scoring Engine").parameters.workflowId.value, ENGINE_ID);
  assert.equal((await api(`/workflows/${LAB_ID}`)).active, false, "Stop: the lab is active");
  await api(`/workflows/${LAB_ID}`, "PUT", payload(lab));
  await verify(LAB_ID, lab);

  const retry = load("Research Enrichment - Manual Retry.json");
  retry.nodes.find(node => node.name === "Execute Enrichment").parameters.workflowId.value = LAB_ID;
  await pushInactiveByName(retry);
}
