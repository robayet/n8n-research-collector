// Creates or verifies the Week 8 Data Tables (`w8_investigation_sources` and `research_investigations`)
// in the same n8n project as `research_articles`, without modifying any existing tables or rows.
import assert from "node:assert/strict";
import { investigationSourcesColumns, researchInvestigationsColumns } from "./w8-table-columns.mjs";

process.on("uncaughtException", error => {
  console.error(error instanceof assert.AssertionError ? `Setup stopped: ${error.message}` : error);
  process.exit(1);
});

const args = process.argv.slice(2);
const allowedFlags = new Set(["--sources-only", "--investigations-only"]);
assert.ok(
  args.length === 0 || (args.length === 1 && allowedFlags.has(args[0])),
  "Usage: node scripts/create-w8-tables.mjs [--sources-only | --investigations-only]",
);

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

const sourcesTableName = process.env.W8_SOURCES_TABLE ?? "w8_investigation_sources";
const investigationsTableName = process.env.W8_INVESTIGATIONS_TABLE ?? "research_investigations";

const targets = [];
if (args[0] !== "--investigations-only") {
  targets.push({ name: sourcesTableName, columns: investigationSourcesColumns });
}
if (args[0] !== "--sources-only") {
  targets.push({ name: investigationsTableName, columns: researchInvestigationsColumns });
}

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
const corpusTables = existingTables.filter(table => table.name === "research_articles");
assert.equal(corpusTables.length, 1, 'Expected exactly one "research_articles" table');
const projectId = corpusTables[0].projectId;

for (const { name, columns } of targets) {
  const matches = existingTables.filter(table => table.name === name);
  assert.ok(matches.length <= 1, `More than one table named "${name}"`);

  let table = matches[0];
  if (!table) {
    table = await api("/data-tables", "POST", {
      name,
      columns,
      ...(projectId ? { projectId } : {}),
    });
    console.log(`Created "${name}" (${table.id})`);
  } else {
    assert.equal(table.projectId, projectId, `"${name}" and "research_articles" must belong to the same project`);
    for (const column of columns) {
      const current = table.columns.find(col => col.name === column.name);
      if (current) {
        assert.equal(current.type, column.type, `Unexpected type for ${name}.${column.name}`);
      } else {
        await api(`/data-tables/${table.id}/columns`, "POST", column);
      }
    }
  }

  const saved = (await listTables()).find(current => current.id === table.id);
  assert.ok(saved, `Table "${name}" was not persisted`);
  for (const column of columns) {
    assert.equal(
      saved.columns.find(current => current.name === column.name)?.type,
      column.type,
      `Missing or incompatible column ${name}.${column.name}`,
    );
  }
  console.log(`Verified "${name}" (${saved.id}): ${columns.length} columns. No rows were changed.`);
}
