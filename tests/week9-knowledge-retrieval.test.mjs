import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { knowledgeChunksColumns } from "../scripts/w9-table-columns.mjs";

const execFileAsync = promisify(execFile);
const root = new URL("../", import.meta.url);
const readJson = rel => JSON.parse(fs.readFileSync(new URL(rel, root), "utf8"));

const ingestWf = readJson("workflows/Research Knowledge Ingestion - Week 9.json");
const retrievalWf = readJson("workflows/Research Knowledge Retrieval - Week 9.json");

const getNode = (wf, name) => {
  const n = wf.nodes.find(node => node.name === name);
  assert.ok(n, `Missing node "${name}" in ${wf.name}`);
  return n;
};

function runCodeNode(wf, nodeName, input, sources = {}) {
  const node = getNode(wf, nodeName);
  const toItems = val => (Array.isArray(val) ? val : [val]).map(json => ({ json }));
  const makeAccessor = val => {
    const items = toItems(val);
    return { all: () => items, first: () => items[0], item: items[0] };
  };
  return new Function("$input", "$", node.parameters.jsCode)(
    makeAccessor(input),
    name => makeAccessor(sources[name] ?? []),
  ).map(item => item.json);
}

test("Week 9 chunking is deterministic, matches native SHA-256, preserves article tails, and skips unchanged chunks", () => {
  const opts = {
    max_articles: 10,
    force_reembed: false,
    embedding_model: "openai/text-embedding-3-small",
    embedding_dimensions: 1536,
    chunk_tokens: 700,
    overlap_tokens: 100,
    min_chunk_tokens: 100,
  };
  // Long article (~1100 words + unique tail marker) to verify multi-chunk overlap & tail preservation.
  const longBody = Array.from({ length: 1120 }, (_, i) => `word${i}`).join(" ") + " FINAL_TAIL_SENTINEL_MARKER";
  const articles = [
    {
      url: "https://example.com/long-article",
      title: "Long Enterprise AI Guide",
      source: "Tech Blog",
      published_at: "2026-10-20",
      categories: "ai, architecture",
      summary: longBody,
    },
  ];

  const planned = runCodeNode(ingestWf, "Clean Chunk and Plan Ingestion", {}, {
    "Normalize Ingestion Options": opts,
    "Read Research Articles": articles,
    "Read Existing Knowledge Chunks": [],
  });

  assert.ok(planned.length >= 2, `Expected multi-chunk split, got ${planned.length}`);
  assert.ok(
    planned[planned.length - 1].chunk_text.includes("FINAL_TAIL_SENTINEL_MARKER"),
    "Chunking must never silently discard the end of an article",
  );
  // Pure-JS SHA-256 matches Node's native crypto SHA-256 exactly.
  const expectedChunk0Id = createHash("sha256").update("https://example.com/long-article#0").digest("hex").slice(0, 32);
  assert.equal(planned[0].chunk_id, expectedChunk0Id);

  // Rerun with all chunks already ready & same content_hash -> skip all (0 OpenRouter calls)
  const existingReady = planned.map(c => ({
    ...c,
    embedding: JSON.stringify([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
    embedding_status: "ready",
    created_at: "2026-12-01T00:00:00.000Z",
  }));
  const rerun = runCodeNode(ingestWf, "Clean Chunk and Plan Ingestion", {}, {
    "Normalize Ingestion Options": opts,
    "Read Research Articles": articles,
    "Read Existing Knowledge Chunks": existingReady,
  });
  assert.equal(rerun.length, 1);
  assert.equal(rerun[0].skip_all, true);
  assert.equal(rerun[0].chunks_skipped, planned.length);
  assert.equal(rerun[0].chunks_embedded, 0);

  // Modified article content changes content_hash -> detected and re-queued!
  const changedArticles = [{ ...articles[0], summary: `${longBody} UPDATED_PARAGRAPH` }];
  const changed = runCodeNode(ingestWf, "Clean Chunk and Plan Ingestion", {}, {
    "Normalize Ingestion Options": opts,
    "Read Research Articles": changedArticles,
    "Read Existing Knowledge Chunks": existingReady,
  });
  assert.equal(changed[0].skip_all, false);
  assert.notEqual(changed[0].content_hash, planned[0].content_hash);
});

test("Week 9 failed embedding preserves previously valid embeddings and logs retryable failures for new chunks", () => {
  const priorVec = JSON.stringify(Array.from({ length: 1536 }, () => 0.01));
  const existingChunk = {
    chunk_id: "chunk-existing",
    article_url: "https://example.com/a",
    article_title: "Existing Article",
    source: "Blog",
    published_at: "2026-10-01",
    categories: "ai",
    chunk_index: 0,
    chunk_text: "Updated content text",
    content_hash: "new-hash",
    embedding_model: "openai/text-embedding-3-small",
    embedding_dimensions: 1536,
    existing_created_at: "2026-11-01T00:00:00.000Z",
    existing_embedding: priorVec,
    existing_embedding_model: "openai/text-embedding-3-small",
    existing_embedding_dimensions: 1536,
    existing_embedding_status: "ready",
    batch_meta: { articles_selected: 1, chunks_total: 1, chunks_skipped: 0 },
  };

  // Simulated OpenRouter HTTP 500 on re-ingestion -> MUST preserve prior valid embedding!
  const [preserved] = runCodeNode(
    ingestWf,
    "Validate Embedding and Prepare Row",
    { statusCode: 500, body: { error: { message: "Upstream provider error" } } },
    { "Loop Over Chunks": existingChunk },
  );
  assert.equal(preserved.outcome, "failed");
  assert.equal(preserved.preserved_prior_embedding, true);
  assert.equal(preserved.embedding_status, "ready");
  assert.equal(preserved.embedding, priorVec);
  assert.equal(preserved.created_at, "2026-11-01T00:00:00.000Z");
  assert.match(preserved.last_error, /Upstream provider error/);

  // Simulated OpenRouter failure on brand-new chunk -> persisted as failed for retry
  const newChunk = { ...existingChunk, chunk_id: "chunk-new", existing_embedding: "", existing_embedding_status: "", existing_created_at: "" };
  const [failedNew] = runCodeNode(
    ingestWf,
    "Validate Embedding and Prepare Row",
    { error: { message: "timeout of 30000ms exceeded" } },
    { "Loop Over Chunks": newChunk },
  );
  assert.equal(failedNew.embedding_status, "failed");
  assert.equal(failedNew.embedding, "");
  assert.match(failedNew.last_error, /timeout/);
});

test("Week 9 retrieval defaults to semantic, supports keyword fallback and experimental 0.4K + 0.6V hybrid, validates queries, and protects live fetches", () => {
  // Omitting mode defaults to semantic (best Recall@5 on the current summary-discovery corpus)
  const [defaulted] = runCodeNode(retrievalWf, "Validate Retrieval Query", { question: "AI security" });
  assert.equal(defaulted.valid, true);
  assert.equal(defaulted.mode, "semantic");

  // Query validation rejects empty or >1000 char queries and invalid modes
  const [tooLong] = runCodeNode(retrievalWf, "Validate Retrieval Query", { question: "x".repeat(1005), top_k: 5, mode: "hybrid" });
  assert.equal(tooLong.valid, false);
  const [badMode] = runCodeNode(retrievalWf, "Validate Retrieval Query", { question: "AI security", mode: "vector_magic" });
  assert.equal(badMode.valid, false);

  // Synthetic chunks comparing default semantic vs. keyword fallback vs. experimental 0.4K + 0.6V hybrid
  const pad = arr => [...arr, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const baseReq = {
    valid: true,
    question: "agent security",
    top_k: 5,
    investigation_id: "w8-999",
    embedding_model: "openai/text-embedding-3-small",
    embedding_dimensions: 12,
  };
  const chunks = [
    {
      chunk_id: "c1",
      article_url: "https://example.com/semantic-match",
      article_title: "Autonomous Defense Harness",
      source: "Cloudflare",
      published_at: "2026-10-07",
      categories: "defense",
      chunk_index: 0,
      chunk_text: "Protects operations with deterministic checks.",
      embedding_status: "ready",
      embedding: JSON.stringify(pad([1, 0, 0])), // cosine = 1.0, keyword = 0 -> semantic #1, hybrid S = 0.60
    },
    {
      chunk_id: "c2",
      article_url: "https://example.com/hybrid-winner",
      article_title: "AI Agent Security Practices",
      source: "AWS",
      published_at: "2026-10-13",
      categories: "security",
      chunk_index: 0,
      chunk_text: "Agent security controls and audit trails.",
      embedding_status: "ready",
      embedding: JSON.stringify(pad([0.8, 0.6, 0])), // cosine = 0.8, K = 1.0 -> hybrid S = 0.4*1 + 0.6*0.8 = 0.88
    },
    {
      chunk_id: "c3",
      article_url: "https://example.com/unrelated",
      article_title: "Database Backup Tuning",
      source: "DB Blog",
      published_at: "2026-10-01",
      categories: "data",
      chunk_index: 0,
      chunk_text: "Oracle storage tuning.",
      embedding_status: "ready",
      embedding: JSON.stringify(pad([0, 1, 0])), // cosine = 0, K = 0 -> filtered out
    },
  ];

  // Default semantic mode ranks the strongest semantic match (c1, cosine=1.0, zero keyword overlap) first
  const [semRanked] = runCodeNode(
    retrievalWf,
    "Score and Rank Hybrid Results",
    { statusCode: 200, body: { data: [{ embedding: pad([1, 0, 0]) }] } },
    { "Validate Retrieval Query": { ...baseReq, mode: "semantic" }, "Read Knowledge Chunks": chunks },
  );
  assert.equal(semRanked.mode, "semantic");
  assert.equal(semRanked.results.length, 2);
  assert.equal(semRanked.results[0].chunk_id, "c1");
  assert.equal(semRanked.results[0].combined_score, 1);

  // Keyword mode acts as fast lexical fallback (returns only lexical match c2)
  const [kwRanked] = runCodeNode(
    retrievalWf,
    "Score and Rank Hybrid Results",
    {},
    { "Validate Retrieval Query": { ...baseReq, mode: "keyword" }, "Read Knowledge Chunks": chunks },
  );
  assert.equal(kwRanked.mode, "keyword");
  assert.equal(kwRanked.results.length, 1);
  assert.equal(kwRanked.results[0].chunk_id, "c2");

  // Experimental hybrid mode computes exact 0.4K + 0.6V arithmetic
  const [ranked] = runCodeNode(
    retrievalWf,
    "Score and Rank Hybrid Results",
    { statusCode: 200, body: { data: [{ embedding: pad([1, 0, 0]) }] } },
    { "Validate Retrieval Query": { ...baseReq, mode: "hybrid" }, "Read Knowledge Chunks": chunks },
  );
  assert.equal(ranked.status, "results_found");
  assert.equal(ranked.results.length, 2);
  assert.equal(ranked.results[0].chunk_id, "c2");
  assert.equal(ranked.results[0].keyword_score, 1);
  assert.equal(ranked.results[0].semantic_score, 0.8);
  assert.equal(ranked.results[0].combined_score, 0.88);
  assert.equal(ranked.results[1].chunk_id, "c1");
  assert.equal(ranked.results[1].semantic_score, 1);
  assert.equal(ranked.results[1].combined_score, 0.6);

  // Evidence logger must NEVER overwrite an already-live-fetched ('ok') row
  const evRows = runCodeNode(
    retrievalWf,
    "Prepare Knowledge Evidence Rows",
    [{ investigation_id: "w8-999", url: "https://example.com/hybrid-winner", fetch_status: "ok" }],
    { "Score and Rank Hybrid Results": ranked },
  );
  assert.equal(evRows.length, 1);
  assert.equal(evRows[0].url, "https://example.com/semantic-match");
  assert.equal(evRows[0].fetch_status, "retrieved_knowledge");
});

test("create-w9-tables.mjs and push-week9.mjs provision table and deploy Week 9 without touching Weeks 5-7", async t => {
  const state = {
    tables: [
      { id: "tbl-art", name: "research_articles", projectId: "proj-1", columns: [{ name: "url", type: "string" }] },
      { id: "tbl-src", name: "w8_investigation_sources", projectId: "proj-1", columns: [{ name: "url", type: "string" }] },
    ],
    workflows: [
      { id: "wf-w7", name: "Research-to-Action Automation", active: false, nodes: [{ name: "Manual" }], connections: {}, settings: {} },
    ],
    nextId: 1,
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const json = (code, body) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers["x-n8n-api-key"] !== "test-key") return json(401, { message: "Unauthorized" });
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method === "GET" && url.pathname === "/api/v1/data-tables") return json(200, { data: state.tables, nextCursor: null });
      if (req.method === "POST" && url.pathname === "/api/v1/data-tables") {
        const created = { id: `tbl-${state.nextId++}`, ...body };
        state.tables.push(created);
        return json(200, created);
      }
      if (req.method === "GET" && url.pathname === "/api/v1/workflows") return json(200, { data: state.workflows, nextCursor: null });
      if (req.method === "POST" && url.pathname === "/api/v1/workflows") {
        const created = { id: `wf-${state.nextId++}`, active: false, ...body };
        state.workflows.push(created);
        return json(200, created);
      }
      const m = url.pathname.match(/^\/api\/v1\/workflows\/([^/]+)(\/publish)?$/);
      if (m) {
        const wf = state.workflows.find(w => w.id === m[1]);
        if (!wf) return json(404, { message: "Not found" });
        if (req.method === "GET" && !m[2]) return json(200, wf);
        if (req.method === "PUT" && !m[2]) { Object.assign(wf, body); return json(200, wf); }
        if (req.method === "POST" && m[2] === "/publish") { wf.active = true; return json(200, wf); }
      }
      return json(404, { message: `Unhandled ${req.method} ${url.pathname}` });
    });
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = { ...process.env, N8N_BASE_URL: `http://127.0.0.1:${server.address().port}`, N8N_API_KEY: "test-key" };

  await execFileAsync(process.execPath, [fileURLToPath(new URL("scripts/create-w9-tables.mjs", root))], { env });
  const kTbl = state.tables.find(tbl => tbl.name === "research_knowledge_chunks");
  assert.ok(kTbl);
  assert.equal(kTbl.columns.length, knowledgeChunksColumns.length);

  // Reject raw OpenRouter API key pasted as credential ID
  await assert.rejects(
    execFileAsync(process.execPath, [fileURLToPath(new URL("scripts/push-week9.mjs", root))], {
      env: { ...env, OPENROUTER_CREDENTIAL_ID: "sk-or-v1-raw-secret" },
    }),
    /must be an n8n credential ID/,
  );

  await execFileAsync(process.execPath, [fileURLToPath(new URL("scripts/push-week9.mjs", root))], {
    env: { ...env, OPENROUTER_CREDENTIAL_ID: "or-cred-1" },
  });
  const savedIngest = state.workflows.find(w => w.name === "Research Knowledge Ingestion - Week 9");
  const savedRet = state.workflows.find(w => w.name === "Research Knowledge Retrieval - Week 9");
  assert.equal(savedIngest.active, true);
  assert.equal(savedRet.active, true);
  assert.equal(savedIngest.nodes.find(n => n.name === "Generate Chunk Embedding").credentials.httpHeaderAuth.id, "or-cred-1");
  assert.equal(state.workflows.find(w => w.id === "wf-w7").active, false);
});
