import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const JIRA_BASE = "https://robayetcse.atlassian.net";
export const resultNames = [
  "Project connectivity", "Issue retrieval", "New issue creation", "Owner assignment",
  "Due date and priority", "Idempotent rerun", "Existing To Do issue",
  "In Progress protection", "Done protection", "Gmail rejection",
  "Invalid research source", "Duplicate conflict", "Stale approval",
  "API timeout handling", "Audit verification",
];
export const stages = ["create", "rerun", "update", "in-progress", "done", "rejection", "invalid-source", "duplicate", "stale", "timeout"];
export const runStages = m => m.scope === "gmail-rejection" ? ["rejection"] : m.scope === "closure" ? ["create", "stale", "rejection"] :
  m.scope === "jira-controls" ? ["create", "rerun", "update", "in-progress", "done", "invalid-source", "duplicate"] : stages;
export const reportPath = () => path.resolve(process.env.WEEK7_RUN_FILE ?? "tests/week7-validation-report.json");
export const sha = value => createHash("sha256").update(value).digest("hex");
export const adfText = n => !n || typeof n !== "object" ? "" : n.type === "text" ? n.text ?? "" : n.type === "hardBreak" ? "\n" : (n.content ?? []).map(adfText).join(["paragraph", "heading"].includes(n.type) ? "" : "\n");
export function outsideManaged(description) {
  assert.ok(description?.type === "doc" && Array.isArray(description.content), "Expected an ADF description");
  const startMarkers = ["--- n8n MANAGED SECTION START ---", "\u2014 n8n MANAGED SECTION START \u2014"];
  const endMarkers = ["--- n8n MANAGED SECTION END ---", "\u2014 n8n MANAGED SECTION END \u2014", "[n8n-managed:end]"];
  const content = description.content;
  const markers = content.flatMap((block, index) => {
    if (block.type !== "paragraph") return [];
    const lines = adfText(block).trim().split("\n").map(line => line.trim());
    return lines.flatMap((line, i) => {
      if (startMarkers.includes(line) || /^\[n8n-managed:start\](?:\s.*)?$/.test(line)) return [{ index, start: true, boundary: i === 0 }];
      if (endMarkers.includes(line)) return [{ index, start: false, boundary: i === lines.length - 1 }];
      return [];
    });
  });
  assert.ok(markers.length === 2 && markers[0].start && !markers[1].start && markers.every(m => m.boundary), "Managed section is malformed");
  return [...content.slice(0, markers[0].index), ...content.slice(markers[1].index + 1)];
}
export const exactKey = (issue, key) => adfText(issue.fields?.description).split("\n").some(line => line.trim() === `Research-Key: ${key}`);
export const fingerprint = value => {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return sha(JSON.stringify(canonical(value)));
};
export const workflowFingerprint = w => fingerprint({ name: w.name, active: w.active, nodes: w.nodes, connections: w.connections, settings: w.settings });
export const issueFields = "project,issuetype,summary,description,status,assignee,priority,duedate,labels,updated";
export const isMain = url => Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(url);
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function config() {
  const n8nBase = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
  const n8nKey = process.env.N8N_API_KEY;
  const email = process.env.JIRA_EMAIL ?? process.env.JIRA_USER_EMAIL ?? process.env.ATLASSIAN_EMAIL;
  const token = process.env.JIRA_API_TOKEN ?? process.env.JIRA_API_KEY ?? process.env.ATLASSIAN_API_TOKEN;
  assert.ok(n8nBase && n8nKey, "Export N8N_BASE_URL and N8N_API_KEY");
  assert.ok(email && token, "Export JIRA_EMAIL and JIRA_API_TOKEN (JIRA_USER_EMAIL/ATLASSIAN_EMAIL and JIRA_API_KEY/ATLASSIAN_API_TOKEN are also supported)");
  assert.equal(process.env.JIRA_BASE_URL?.replace(/\/+$/, "") ?? JIRA_BASE, JIRA_BASE, "This runner is pinned to the approved Jira site");
  const parsed = new URL(n8nBase);
  assert.ok(!parsed.username && !parsed.password && !parsed.search && !parsed.hash, "N8N_BASE_URL must not contain credentials or query parameters");
  assert.ok(parsed.protocol === "https:" || (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)), "Use HTTPS for non-local n8n");
  return { n8nBase, n8nKey, email, token };
}

export function redact(value) {
  let text = String(value);
  for (const name of ["N8N_API_KEY", "JIRA_API_TOKEN", "JIRA_API_KEY", "ATLASSIAN_API_TOKEN"]) {
    if (process.env[name]) text = text.replaceAll(process.env[name], "[REDACTED]");
  }
  return text.replace(/(authorization|x-n8n-api-key)\s*[:=]\s*\S+/gi, "$1: [REDACTED]");
}

export function client() {
  const c = config();
  async function request(base, headers, route, method = "GET", body) {
    assert.ok(route.startsWith("/") && !route.startsWith("//"), "Expected a relative API path");
    let response;
    try {
      response = await fetch(base + route, {
        method, redirect: "error", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw new Error(`${method} ${route.split("?")[0]} transport failure${method === "GET" ? "" : "; outcome may be uncertain: do not retry mutations"}: ${redact(error.message)}`);
    }
    assert.ok(response.ok, `${method} ${route.split("?")[0]}: HTTP ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  return {
    n8n: (route, method, body) => request(c.n8nBase + "/api/v1", { "X-N8N-API-KEY": c.n8nKey }, route, method, body),
    jira: (route, method, body) => request(JIRA_BASE + "/rest/api/3", { Authorization: `Basic ${Buffer.from(`${c.email}:${c.token}`).toString("base64")}` }, route, method, body),
    n8nBase: c.n8nBase,
  };
}

export function requireLive() {
  assert.equal(process.env.WEEK7_ALLOW_LIVE, "1", "Set WEEK7_ALLOW_LIVE=1 to allow only the approved isolated live-test writes");
}

export function validateManifest(m) {
  assert.equal(m.version, 1, "Unsupported Week 7 manifest version");
  assert.match(m.run_id, /^[0-9a-f]{32}$/);
  assert.equal(m.label, `week7-${m.run_id}`);
  assert.equal(m.prefix, `[Week7 ${m.run_id.slice(0, 8)}]`);
  assert.equal(m.jira_base, JIRA_BASE);
  assert.equal(m.project.key, "SCRUM");
  assert.ok(m.production?.id && m.production.fingerprint);
  assert.ok(m.issues && m.groups && Array.isArray(m.stages) && Array.isArray(m.results));
  for (const [name, group] of Object.entries(m.groups)) {
    assert.equal(group.source_url, `https://example.com/week7-tests/${m.run_id}/${name}`);
    assert.equal(group.action_key, sha(group.source_url));
  }
  for (const [name, table] of Object.entries(m.tables)) {
    assert.equal(table.name, `${name}_week7_${m.run_id}`);
    assert.ok(table.id, "Missing registered table ID");
  }
  for (const [key, owned] of Object.entries(m.issues)) {
    assert.ok(!["SCRUM-1", "SCRUM-2"].includes(key), "Protected Jira issues cannot be registered as test fixtures");
    assert.match(key, /^SCRUM-[1-9][0-9]*$/);
    assert.ok(Object.values(m.groups).some(g => g.action_key === owned.action_key), "Unregistered fixture action key");
  }
  return m;
}

export const loadManifest = () => validateManifest(JSON.parse(fs.readFileSync(reportPath(), "utf8")));
export function saveManifest(m) {
  validateManifest(m);
  m.updated_at = new Date().toISOString();
  fs.writeFileSync(reportPath(), JSON.stringify(m, null, 2) + "\n", { mode: 0o600 });
}
export function record(m, id, status, coverage, details) {
  Object.assign(m.results[id - 1], { status, coverage, details, checked_at: new Date().toISOString() });
}

export async function allPages(api, route) {
  const rows = [];
  let cursor;
  const seen = new Set();
  do {
    const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
    const page = await api(`${route}${route.includes("?") ? "&" : "?"}${query}`);
    assert.ok(Array.isArray(page.data), `Invalid paginated response for ${route}`);
    rows.push(...page.data);
    cursor = page.nextCursor;
    if (cursor) {
      assert.ok(!seen.has(cursor), "Repeated pagination cursor");
      seen.add(cursor);
    }
  } while (cursor);
  return rows;
}
export const rows = (api, id) => allPages(api, `/data-tables/${encodeURIComponent(id)}/rows`);
export const getIssue = (api, key) => api(`/issue/${encodeURIComponent(key)}?fields=${issueFields}`);
export async function searchExact(api, actionKey) {
  assert.match(actionKey, /^[0-9a-f]{64}$/);
  const issues = [];
  let nextPageToken;
  const seen = new Set();
  do {
    const page = await api("/search/jql", "POST", {
      jql: `project = SCRUM AND description ~ "${actionKey}"`, fields: issueFields.split(","), maxResults: 100,
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    assert.ok(Array.isArray(page.issues), "Jira search has no issues array");
    issues.push(...page.issues);
    nextPageToken = page.nextPageToken;
    assert.ok(page.isLast !== false || nextPageToken, "Incomplete Jira search");
    if (nextPageToken) {
      assert.ok(!seen.has(nextPageToken), "Repeated Jira search token");
      seen.add(nextPageToken);
    }
  } while (nextPageToken);
  return issues.filter(issue => exactKey(issue, actionKey));
}

export function assertOwned(m, key, issue) {
  validateManifest(m);
  assert.ok(!["SCRUM-1", "SCRUM-2"].includes(key), "Refusing write to protected Jira issue");
  const owned = m.issues[key];
  assert.ok(owned, `Issue ${key} is not registered to this test run`);
  assert.equal(issue.key, key);
  assert.equal(issue.fields?.project?.key, "SCRUM");
  assert.ok(issue.fields?.labels?.includes(m.label), "Fixture run label is missing");
  assert.ok(exactKey(issue, owned.action_key), "Fixture action key is missing");
  assert.ok(issue.fields.summary.startsWith(m.prefix), "Fixture summary prefix is missing");
}

export async function updateOwned(m, jira, key, body, transition = false) {
  requireLive();
  const before = await getIssue(jira, key);
  assertOwned(m, key, before);
  m.pending_mutation = { key, kind: transition ? "transition" : "update", at: new Date().toISOString() };
  saveManifest(m);
  await jira(`/issue/${key}${transition ? "/transitions" : ""}`, transition ? "POST" : "PUT", body);
  m.pending_mutation = null;
  saveManifest(m);
}
export async function verifyProduction(m, n8n) {
  const saved = await n8n(`/workflows/${encodeURIComponent(m.production.id)}`);
  assert.equal(saved.active, false, "Production workflow must remain inactive");
  assert.equal(workflowFingerprint(saved), m.production.fingerprint, "Production workflow changed; stop for investigation");
}
export async function verifyFixtureTables(m, n8n) {
  const tables = await allPages(n8n, "/data-tables");
  for (const table of Object.values(m.tables)) {
    const current = tables.find(t => t.id === table.id);
    assert.equal(current?.name, table.name, "Fixture table ID/name ownership mismatch");
    assert.equal(current.projectId ?? null, m.project_id, "Fixture table project mismatch");
  }
}
export function dueDate(executedAt, priority = "medium") {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(executedAt));
  const byType = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const date = new Date(`${byType.year}-${byType.month}-${byType.day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + { high: 3, medium: 7, low: 14 }[priority]);
  return date.toISOString().slice(0, 10);
}
export function executionData(e) {
  assert.ok(e.data?.resultData?.runData, "Execution details unavailable; enable saving successful/failed execution data for test workflows");
  return e.data.resultData.runData;
}
export const nodeItems = (data, name, output = 0) => (data[name] ?? []).flatMap(run => run.data?.main?.[output] ?? []).map(i => i.json);
export function freshExecution(list, stage) {
  const matches = list.filter(e => String(e.workflowId) === String(stage.workflow_id) && Number(e.id) > Number(stage.baseline_execution_id) && Date.parse(e.startedAt) >= Date.parse(stage.prepared_at));
  assert.equal(matches.length, 1, "Expected exactly one fresh manual execution; do not click Execute again or reuse an earlier run");
  const e = matches[0];
  assert.ok(["success", "error", "crashed", "canceled"].includes(e.status), `Execution ${e.id} is not finished (${e.status})`);
  return e;
}
export function summary(m) {
  const counts = Object.fromEntries(["PASS", "PARTIAL", "FAIL", "BLOCKED", "NOT_RUN"].map(status => [status, m.results.filter(r => r.status === status).length]));
  const gmailPassed = m.live_gmail_rejection === true && m.results.find(r => r.id === 10)?.status === "PASS";
  return { counts, overall: counts.FAIL ? "FAIL" : "NEEDS_SIGNOFF", gaps: [
    gmailPassed ? "Gmail rejection is live; other approval decisions are simulated" : "Live Gmail rejection is unverified",
    "Uncertain-create fault is injected response loss, not a socket-level timeout",
  ] };
}
export function finishError(error) {
  console.error(redact(error.message));
  process.exitCode = 1;
}
