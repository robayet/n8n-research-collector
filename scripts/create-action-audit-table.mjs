import assert from "node:assert/strict";
import { actionAuditColumns } from "./action-audit-columns.mjs";
import { actionLogColumns } from "./action-log-columns.mjs";

const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const key = process.env.N8N_API_KEY;
const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--action-log"), "Usage: node scripts/create-action-audit-table.mjs [--action-log]");
const isActionLog = args[0] === "--action-log";
const columns = isActionLog ? actionLogColumns : actionAuditColumns;
const tableName = isActionLog ? "research_action_log" : process.env.ACTION_AUDIT_TABLE ?? "research_action_audit";
assert.ok(base && key, "Export N8N_BASE_URL and N8N_API_KEY first");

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

async function listTables() {
  const tables = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`/data-tables?${query}`);
    tables.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return tables;
}

const tables = await listTables();
const sources = tables.filter(table => table.name === "research_articles");
assert.equal(sources.length, 1, 'Expected exactly one "research_articles" table');
const matches = tables.filter(table => table.name === tableName);
assert.ok(matches.length <= 1, `More than one table named "${tableName}"`);

let table = matches[0];
if (!table) {
  table = await api("/data-tables", "POST", {
    name: tableName,
    columns,
    ...(sources[0].projectId ? { projectId: sources[0].projectId } : {}),
  });
  console.log(`Created "${tableName}" (${table.id})`);
} else {
  assert.equal(table.projectId, sources[0].projectId, "Audit and source tables must belong to the same project");
  for (const column of columns) {
    const existing = table.columns.find(current => current.name === column.name);
    if (existing) assert.equal(existing.type, column.type, `Unexpected type for ${column.name}`);
    else await api(`/data-tables/${table.id}/columns`, "POST", column);
  }
}

const saved = (await listTables()).find(current => current.id === table.id);
assert.ok(saved, "Audit table was not persisted");
for (const column of columns) {
  assert.equal(saved.columns.find(current => current.name === column.name)?.type, column.type, `Missing or incompatible column ${column.name}`);
}
console.log(`Verified "${tableName}" (${saved.id}): ${columns.length} columns. No rows were changed.`);
