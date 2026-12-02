// Creates or verifies the Week 9 `research_knowledge_chunks` Data Table
// in the same n8n project as `research_articles`, without touching existing tables or rows.
import assert from "node:assert/strict";
import { knowledgeChunksColumns } from "./w9-table-columns.mjs";

process.on("uncaughtException", error => {
  console.error(error instanceof assert.AssertionError ? `Week 9 setup stopped: ${error.message}` : error);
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

const tableName = process.env.W9_KNOWLEDGE_TABLE ?? "research_knowledge_chunks";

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

const existingTables = await listTables();
const corpusTables = existingTables.filter(t => t.name === "research_articles");
assert.equal(corpusTables.length, 1, 'Expected exactly one "research_articles" table');
const projectId = corpusTables[0].projectId;

const matches = existingTables.filter(t => t.name === tableName);
assert.ok(matches.length <= 1, `More than one table named "${tableName}"`);

let table = matches[0];
if (!table) {
  table = await api("/data-tables", "POST", {
    name: tableName,
    columns: knowledgeChunksColumns,
    ...(projectId ? { projectId } : {}),
  });
  console.log(`Created "${tableName}" (${table.id})`);
} else {
  assert.equal(table.projectId, projectId, `"${tableName}" and "research_articles" must belong to the same project`);
  for (const column of knowledgeChunksColumns) {
    const current = table.columns.find(c => c.name === column.name);
    if (current) {
      assert.equal(current.type, column.type, `Unexpected type for ${tableName}.${column.name}`);
    } else {
      await api(`/data-tables/${table.id}/columns`, "POST", column);
    }
  }
}

const saved = (await listTables()).find(t => t.id === table.id);
assert.ok(saved, `Table "${tableName}" was not persisted`);
for (const column of knowledgeChunksColumns) {
  assert.equal(
    saved.columns.find(c => c.name === column.name)?.type,
    column.type,
    `Missing or incompatible column ${tableName}.${column.name}`,
  );
}
console.log(`Verified "${tableName}" (${saved.id}): ${knowledgeChunksColumns.length} columns. No rows were changed.`);
