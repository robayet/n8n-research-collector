// Creates the research_enrichment Data Table via the n8n public API. Re-running adds missing columns.
import assert from "node:assert/strict";
import { enrichmentColumns as columns } from "./enrichment-columns.mjs";

const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const key = process.env.N8N_API_KEY;
const tableName = process.env.ENRICHMENT_TABLE ?? "research_enrichment";
const projectTable = process.env.SOURCE_TABLE ?? "research_articles";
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

let tables = await listTables();
const source = tables.filter(table => table.name === projectTable);
assert.equal(source.length, 1, `Expected exactly one table named "${projectTable}"`);
const existing = tables.filter(table => table.name === tableName);
assert.ok(existing.length <= 1, `More than one table named "${tableName}"`);

if (existing.length === 0) {
  const created = await api("/data-tables", "POST", {
    name: tableName,
    columns,
    ...(source[0].projectId ? { projectId: source[0].projectId } : {}),
  });
  console.log(`Created "${tableName}" (${created.id})`);
  tables = await listTables();
} else {
  console.log(`Exists: "${tableName}" (${existing[0].id})`);
  for (const column of columns.filter(column => !existing[0].columns.some(current => current.name === column.name))) {
    await api(`/data-tables/${existing[0].id}/columns`, "POST", column);
    console.log(`Added: ${column.name} (${column.type})`);
  }
  tables = await listTables();
}

const table = tables.find(item => item.name === tableName);
for (const column of columns) {
  const actual = table.columns.find(item => item.name === column.name);
  assert.ok(actual, `Missing column ${column.name}`);
  assert.equal(actual.type, column.type, `Column ${column.name} has type ${actual.type}, expected ${column.type}`);
}
console.log(`Verified "${tableName}" (${table.id}): ${columns.map(column => column.name).join(", ")}`);
