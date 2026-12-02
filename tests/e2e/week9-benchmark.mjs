// Live staged Week 9 verification and 5-question retrieval benchmark:
//   1. Pilot ingestion on 5 articles -> verify 1536-dim embeddings persisted
//   2. Full ingestion across all 37 articles -> verify 37 ready chunks
//   3. Duplicate-ingestion verification -> rerun on all 37 -> 0 new embeds, 37 skipped, 0 duplicates
//   4. 5-question benchmark across Keyword-Only, Semantic-Only, and Hybrid (0.4K + 0.6V)
//   5. Save real measured results to tests/week9-benchmark-results.json
//
// Usage:
//   node --env-file=.env.week8.local --env-file=.env.week9.local tests/e2e/week9-benchmark.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";

const base = process.env.N8N_BASE_URL?.replace(/\/+$/, "");
const apiKey = process.env.N8N_API_KEY;
const authHeaderName = process.env.W8_WEBHOOK_AUTH_HEADER_NAME ?? "X-Research-Api-Key";
const authHeaderValue = process.env.W8_WEBHOOK_AUTH_HEADER_VALUE;
assert.ok(base && apiKey, "Export N8N_BASE_URL and N8N_API_KEY first");
assert.ok(authHeaderValue, "Export W8_WEBHOOK_AUTH_HEADER_VALUE matching your n8n Header Auth credential");

const parsedBase = new URL(base);
const isLocalHost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsedBase.hostname);
assert.ok(
  parsedBase.protocol === "https:" || (parsedBase.protocol === "http:" && isLocalHost),
  `Refusing to send API credentials over plaintext HTTP to non-local host: ${base}`,
);

const headers = { "X-N8N-API-KEY": apiKey, "Content-Type": "application/json", Accept: "application/json" };
const tempWfIds = [];
const runTag = randomBytes(4).toString("hex");

async function api(path, method = "GET", body) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${path} -> HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function createBridgeWebhook(name, targetWfId, inputSchema, headerAuthCred) {
  const path = `w9-bench-${name}-${runTag}`;
  const valueMap = {};
  for (const field of inputSchema) {
    valueMap[field.id] = `={{ $json.${field.id} }}`;
  }
  const created = await api("/workflows", "POST", {
    name: `_tmp_w9_bench_${name}_${runTag}`,
    settings: { executionOrder: "v1" },
    nodes: [
      {
        parameters: { httpMethod: "POST", path, authentication: "headerAuth", responseMode: "responseNode", options: {} },
        type: "n8n-nodes-base.webhook",
        typeVersion: 2.1,
        position: [0, 0],
        id: `wh-${name}`,
        name: "Webhook",
        webhookId: path,
        credentials: { httpHeaderAuth: headerAuthCred },
      },
      {
        parameters: { jsCode: "return [{ json: $input.first().json.body ?? {} }];" },
        type: "n8n-nodes-base.code",
        typeVersion: 2,
        position: [220, 0],
        id: `body-${name}`,
        name: "Unwrap",
      },
      {
        parameters: {
          source: "database",
          workflowId: { __rl: true, value: targetWfId, mode: "id" },
          workflowInputs: {
            mappingMode: "defineBelow",
            value: valueMap,
            matchingColumns: [],
            schema: inputSchema.map(f => ({ ...f, displayName: f.id, required: false, defaultMatch: false, display: true })),
            attemptToConvertTypes: false,
            convertFieldsToString: false,
          },
          mode: "once",
          options: {},
        },
        type: "n8n-nodes-base.executeWorkflow",
        typeVersion: 1.2,
        position: [460, 0],
        id: `exec-${name}`,
        name: "Execute",
      },
      {
        parameters: { respondWith: "json", responseBody: "={{ JSON.stringify($json) }}", options: { responseCode: 200 } },
        type: "n8n-nodes-base.respondToWebhook",
        typeVersion: 1.5,
        position: [700, 0],
        id: `resp-${name}`,
        name: "Respond",
      },
    ],
    connections: {
      Webhook: { main: [[{ node: "Unwrap", type: "main", index: 0 }]] },
      Unwrap: { main: [[{ node: "Execute", type: "main", index: 0 }]] },
      Execute: { main: [[{ node: "Respond", type: "main", index: 0 }]] },
    },
  });
  tempWfIds.push(created.id);
  await api(`/workflows/${created.id}/publish`, "POST", {});
  await new Promise(r => setTimeout(r, 600));
  return `${base}/webhook/${path}`;
}

async function postJson(url, body) {
  const started = Date.now();
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", [authHeaderName]: authHeaderValue },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });
  const text = await res.text();
  assert.ok(res.ok, `POST ${url} -> HTTP ${res.status} ${text.slice(0, 300)}`);
  return { ms: Date.now() - started, json: JSON.parse(text) };
}

try {
  const workflows = (await api("/workflows?limit=100")).data;
  const ingestWf = workflows.find(w => w.name === "Research Knowledge Ingestion - Week 9");
  const retrievalWf = workflows.find(w => w.name === "Research Knowledge Retrieval - Week 9");
  const agentWf = workflows.find(w => w.name === "AI Research Investigation Agent - Week 8");
  assert.ok(ingestWf && retrievalWf, "Run scripts/push-week9.mjs first");

  let agentWebhookCred = null;
  if (agentWf) {
    const agentFull = await api(`/workflows/${agentWf.id}`);
    agentWebhookCred = agentFull.nodes.find(n => n.name === "Webhook - Research Investigation")?.credentials?.httpHeaderAuth ?? null;
  }
  const envCredId = process.env.W8_WEBHOOK_AUTH_CREDENTIAL_ID?.trim();
  const headerAuthCred = envCredId
    ? { id: envCredId, name: agentWebhookCred?.name ?? "Week 8 Research Webhook Header Auth" }
    : agentWebhookCred;
  assert.ok(
    headerAuthCred?.id,
    "Missing httpHeaderAuth credential ID (set W8_WEBHOOK_AUTH_CREDENTIAL_ID or configure Header Auth on Week 8 agent webhook)",
  );

  const tables = (await api("/data-tables?limit=100")).data;
  const chunksTable = tables.find(t => t.name === "research_knowledge_chunks");
  assert.ok(chunksTable, "Run scripts/create-w9-tables.mjs first");

  const ingestUrl = await createBridgeWebhook("ingest", ingestWf.id, [
    { id: "max_articles", type: "number" },
    { id: "force_reembed", type: "boolean" },
  ], headerAuthCred);
  const retrieveUrl = await createBridgeWebhook("retrieve", retrievalWf.id, [
    { id: "question", type: "string" },
    { id: "top_k", type: "number" },
    { id: "mode", type: "string" },
    { id: "investigation_id", type: "string" },
  ], headerAuthCred);

  // Step 1: 5-article pilot
  const pilot = await postJson(ingestUrl, { max_articles: 5, force_reembed: false });
  console.log("[STEP 1 — 5-article pilot]", pilot.ms + "ms", JSON.stringify(pilot.json));
  assert.equal(pilot.json.ok, true);
  assert.equal(pilot.json.articles_processed, 5);
  assert.equal(pilot.json.chunks_failed, 0);

  // Step 2: Full 37-article ingestion
  const full = await postJson(ingestUrl, { max_articles: 50, force_reembed: false });
  console.log("[STEP 2 — Full 37-article ingest]", full.ms + "ms", JSON.stringify(full.json));
  assert.equal(full.json.ok, true);
  assert.equal(full.json.articles_processed, 37);
  assert.equal(full.json.chunks_failed, 0);

  const rowsAfterFull = (await api(`/data-tables/${chunksTable.id}/rows?limit=250`)).data;
  const uniqueChunkIds = new Set(rowsAfterFull.map(r => r.chunk_id));
  assert.equal(rowsAfterFull.length, uniqueChunkIds.size, "No duplicate chunk_id rows allowed");
  assert.equal(rowsAfterFull.filter(r => r.embedding_status === "ready").length, rowsAfterFull.length);
  const sampleRow = rowsAfterFull[0];
  const sampleVec = JSON.parse(sampleRow.embedding);
  assert.equal(sampleVec.length, 1536);

  // Step 3: Duplicate-ingestion verification (rerun unchanged corpus -> 0 embeddings generated!)
  const dedup = await postJson(ingestUrl, { max_articles: 50, force_reembed: false });
  console.log("[STEP 3 — Duplicate rerun]", dedup.ms + "ms", JSON.stringify(dedup.json));
  assert.equal(dedup.json.ok, true);
  assert.equal(dedup.json.chunks_embedded, 0, "Unchanged corpus must regenerate ZERO embeddings");
  assert.equal(dedup.json.chunks_skipped, rowsAfterFull.length);
  const rowsAfterDedup = (await api(`/data-tables/${chunksTable.id}/rows?limit=250`)).data;
  assert.equal(rowsAfterDedup.length, rowsAfterFull.length, "Rerun must not create duplicate rows");

  // Step 4: 5-question benchmark across keyword, semantic, and hybrid
  const evalSet = JSON.parse(fs.readFileSync(new URL("../week9-eval-baseline.json", import.meta.url), "utf8"));
  const benchmark = [];
  for (const q of evalSet.questions) {
    const expected = new Set(q.expected_urls);
    const modes = {};
    for (const mode of ["keyword", "semantic", "hybrid"]) {
      const { ms, json } = await postJson(retrieveUrl, {
        question: q.question,
        top_k: 5,
        mode,
        investigation_id: "",
      });
      const results = json.results ?? [];
      const urls = results.map(r => r.article_url);
      const uniqueReturned = new Set(urls);
      const duplicateArticles = urls.length - uniqueReturned.size;
      const hits = [...uniqueReturned].filter(u => expected.has(u)).length;
      const recallAt5 = Number((hits / expected.size).toFixed(4));
      const precisionAt5 = Number((results.filter(r => expected.has(r.article_url)).length / 5).toFixed(4));
      modes[mode] = {
        latency_ms: ms,
        returned_count: results.length,
        hits,
        expected_count: expected.size,
        recall_at_5: recallAt5,
        precision_at_5: precisionAt5,
        duplicate_articles_in_top_5: duplicateArticles,
        top_results: results.map(r => ({
          article_title: r.article_title,
          article_url: r.article_url,
          chunk_id: r.chunk_id,
          keyword_score: r.keyword_score,
          semantic_score: r.semantic_score,
          combined_score: r.combined_score,
          relevant: expected.has(r.article_url),
        })),
      };
    }
    benchmark.push({ id: q.id, label: q.label, question: q.question, expected_urls: q.expected_urls, modes });
    console.log(
      `[BENCH ${q.id}] Keyword=${(modes.keyword.recall_at_5 * 100).toFixed(1)}% | Semantic=${(modes.semantic.recall_at_5 * 100).toFixed(1)}% | Hybrid=${(modes.hybrid.recall_at_5 * 100).toFixed(1)}%`,
    );
  }

  const avg = (mode, metric) =>
    Number((benchmark.reduce((s, b) => s + b.modes[mode][metric], 0) / benchmark.length).toFixed(4));

  const summary = {
    generated_at: new Date().toISOString(),
    embedding_model: "openai/text-embedding-3-small",
    embedding_dimensions: 1536,
    corpus_articles: 37,
    total_chunks: rowsAfterFull.length,
    sample_chunk_evidence: {
      chunk_id: sampleRow.chunk_id,
      article_url: sampleRow.article_url,
      article_title: sampleRow.article_title,
      content_hash: sampleRow.content_hash,
      embedding_model: sampleRow.embedding_model,
      embedding_dimensions: sampleRow.embedding_dimensions,
      embedding_first_5: sampleVec.slice(0, 5),
      created_at: sampleRow.created_at,
    },
    ingestion_runs: {
      pilot_5: { ms: pilot.ms, ...pilot.json },
      full_37: { ms: full.ms, ...full.json },
      duplicate_rerun_37: { ms: dedup.ms, ...dedup.json },
    },
    averages: {
      keyword: { recall_at_5: avg("keyword", "recall_at_5"), precision_at_5: avg("keyword", "precision_at_5"), avg_latency_ms: Math.round(avg("keyword", "latency_ms")) },
      semantic: { recall_at_5: avg("semantic", "recall_at_5"), precision_at_5: avg("semantic", "precision_at_5"), avg_latency_ms: Math.round(avg("semantic", "latency_ms")) },
      hybrid: { recall_at_5: avg("hybrid", "recall_at_5"), precision_at_5: avg("hybrid", "precision_at_5"), avg_latency_ms: Math.round(avg("hybrid", "latency_ms")) },
    },
    queries: benchmark,
  };

  fs.writeFileSync(new URL("../week9-benchmark-results.json", import.meta.url), JSON.stringify(summary, null, 2) + "\n");
  console.log("\n=== BENCHMARK AVERAGES ===");
  console.log(JSON.stringify(summary.averages, null, 2));
} finally {
  for (const id of [...tempWfIds].reverse()) {
    try {
      await api(`/workflows/${id}/deactivate`, "POST", {});
    } catch (err) {
      console.error(`Warning: failed to deactivate temp workflow ${id}: ${err.message}`);
    }
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await api(`/workflows/${id}`, "DELETE");
        break;
      } catch (err) {
        if (String(err.message).includes("HTTP 409") && attempt < 6) {
          await new Promise(resolve => setTimeout(resolve, 400 * attempt));
          continue;
        }
        console.error(`Warning: failed to delete temp workflow ${id}: ${err.message}`);
        break;
      }
    }
  }
}
