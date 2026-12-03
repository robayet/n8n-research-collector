# Week 9 Test Report — Persistent Knowledge, OpenRouter Embeddings & Hybrid Retrieval

**Date:** 2026-12-01  
**Environment:** n8n **3.0.0** (Podman), Node.js v26.14.0, OpenRouter (`openai/text-embedding-3-small`, 1536 dims), Anthropic Claude (`claude-haiku-4-5-20251001`)  
**Scope:** Persistent chunk ingestion, OpenRouter embedding generation, cosine-similarity + hybrid (`0.4K + 0.6V`) retrieval, 5-query retrieval benchmark, Week 8 agent integration, reliability & regression verification, and infrastructure decision.

---

## 1. Architecture & Separation of Responsibilities

* **OpenRouter (`openai/text-embedding-3-small`, 1536 dims):** Ingestion-time chunk embeddings and query-time question embeddings via saved `OpenRouter API` (`httpHeaderAuth`) credential.
* **Anthropic Claude (`claude-haiku-4-5-20251001`):** Bounded research investigation, reasoning, synthesis, and structured citation-aware reporting.
* **n8n 3.0.0:** Deterministic ingestion, content-hash deduplication, Data Table persistence, cosine similarity + hybrid ranking, SSRF/corpus gating, and citation validation.

```mermaid
flowchart TD
    Articles[("research_articles (37 rows)")] --> Ingest["Research Knowledge Ingestion - Week 9"]
    Ingest -->|"Clean + 700-token chunk + SHA-256 hash"| Dedup{"Unchanged ready chunk?"}
    Dedup -- Yes --> Skip["Skip API call (preserve created_at)"]
    Dedup -- No --> OR1["OpenRouter /v1/embeddings (1536-dim)"]
    OR1 -->|"Valid 1536 finite floats / preserve prior on error"| Chunks[("research_knowledge_chunks (37 rows)")]

    Question["User Question / Week 8 Agent"] --> Retrieve["Research Knowledge Retrieval - Week 9"]
    Chunks --> Retrieve
    Retrieve --> OR2["OpenRouter Query Embedding"]
    OR2 --> Hybrid["Keyword K + Cosine V -> S = 0.4K + 0.6V"]
    Hybrid -->|"Optional investigation_id"| EvLog[("w8_investigation_sources (retrieved_knowledge)")]
    Hybrid --> Agent["AI Research Investigation Agent - Week 8"]
    Agent --> CiteVal["Deterministic Citation & Inline-URL Validator"]
    EvLog --> CiteVal
    CiteVal --> Report["Verified JSON + Markdown Report"]
```

### Workflow & Node Responsibilities

| Workflow | Status | Responsibilities |
|---|---|---|
| [Research Knowledge Ingestion - Week 9](../workflows/Research%20Knowledge%20Ingestion%20-%20Week%209.json) | Published (`qvwUh64nzWTFM6XU`, manual/sub-workflow trigger) | Normalizes options (`max_articles` default 10), reads `research_articles` (read-only) & existing chunks, computes pure-JS SHA-256 `content_hash` and `chunk_id`, chunks with 700-token window / 100-token overlap / tail preservation, skips unchanged ready chunks, sequentially embeds via OpenRouter (`Never Error: ON`), preserves prior valid embeddings on re-ingestion failure, upserts on `chunk_id`. |
| [Research Knowledge Retrieval - Week 9](../workflows/Research%20Knowledge%20Retrieval%20-%20Week%209.json) | Published (`mVF5Owdc6xA6IRFr`, sub-workflow trigger) | Deterministically validates `question` (`<= 1,000` chars), `top_k` (`1..10`), and `mode` (defaults to **`semantic`**; retains `keyword` as fast fallback and `hybrid` `0.4K + 0.6V` as experimental); loads ready chunks; generates query embedding via OpenRouter; logs retrieved sources to `w8_investigation_sources` as `retrieved_knowledge` (never overwriting live `ok` fetches) when invoked by the Week 8 agent. |
| [AI Research Investigation Agent - Week 8](../workflows/AI%20Research%20Investigation%20Agent%20-%20Week%208.json) | Published (`vCmjArXXq9RZhc5N`) — backup saved at `workflows/api-backups/AI Research Investigation Agent - Week 8.pre-week9.json` | Adds `Tool - Search Persistent Research Knowledge` (invoking `semantic` retrieval by default for summary-level article discovery) alongside existing Search & Fetch tools; enforces untrusted-data security rules; validates citations against both `live_fetch` (`ok`) and `persistent_knowledge` (`retrieved_knowledge`) provenance in `w8_investigation_sources`. |

---

## 2. Corpus Assessment (Task A)

Inspected live `research_articles` (`dGOT1R0Rc6RFYPbq`) without modifying any rows:

* **Total rows:** `37` | **Unique URLs:** `37` | **Duplicate URLs:** `0`
* **Summary completeness:** `37/37` usable summaries (`>= 120 chars`, range `180–500` chars; `0` missing, `0` short).
* **Sources:** `aws.amazon.com` (`21`), `blog.cloudflare.com` (`10`), `netflixtechblog.com` (`6`).
* **Categories:** `cloud` (`22`), `ai` (`16`), `architecture` (`11`), `security` (`9`), `data` (`7`).
* **Topic grounding:** The 37 articles contain zero MCP articles, so the 5 evaluation questions ([tests/week9-eval-baseline.json](../tests/week9-eval-baseline.json)) were grounded directly in the corpus's five real engineering themes (3 known relevant URLs per question = 15 total relevance judgments).

---

## 3. Ingestion Evidence (Tasks B & C)

### Milestone 1 — OpenRouter Connectivity Check
Single test call to `POST https://openrouter.ai/api/v1/embeddings` (`openai/text-embedding-3-small`, `dimensions: 1536`) via n8n's `OpenRouter API` Header Auth credential:
* **HTTP status:** `200` | **Returned model:** `text-embedding-3-small` | **Dimensions:** `1536` (`all_finite: true`, L2 norm `1.000188`)
* **Usage:** `14` tokens (`$0.00000028` per call)

### Staged Ingestion Rollout (`tests/e2e/week9-benchmark.mjs`)

| Stage | Latency | Articles Processed | Chunks Embedded | Chunks Skipped | Failed |
|---|---:|---:|---:|---:|---:|
| **1. Pilot (5 articles)** | 3,610 ms | 5 | 5 | 0 | 0 |
| **2. Full corpus (37 articles)** | 18,760 ms | 37 | 32 | 5 | 0 |
| **3. Duplicate rerun (37 unchanged)** | **116 ms** | 37 | **0** | **37** | 0 |

### Real Persisted Sample Chunk (`research_knowledge_chunks`, ID `xOISSr85FnUfSigE`)

```json
{
  "chunk_id": "61866241b004269371f2b16a7c2ed899",
  "article_url": "https://aws.amazon.com/blogs/architecture/scope-workloads-and-share-resilience-policies-with-aws-resilience-hub",
  "article_title": "Scope workloads and share resilience policies with AWS Resilience Hub",
  "content_hash": "1556ebcde1bc956bf55508ca657b99b8b82862a4be14f81132d4963213d70d53",
  "embedding_model": "openai/text-embedding-3-small",
  "embedding_dimensions": 1536,
  "embedding_first_5": [0.0343017578125, 0.0212249755859375, 0.0887451171875, 0.0204925537109375, 0.03765869140625],
  "created_at": "2026-12-01T22:36:07.503Z"
}
```

---

## 4. Retrieval Evidence — Real Query Comparison (`q1-ai-security`)

**Query:** *"How are engineering teams using autonomous AI and stateful analysis to detect phishing, email compromise, and account fraud?"*  
**Expected relevant articles (3):** VIPRE AI email security (`aws.amazon.com`), Cloudflare Account Abuse Protection (`blog.cloudflare.com`), Cloudflare Agentic Security Operations (`blog.cloudflare.com`).

| Rank | Keyword-Only (`122 ms`, Recall 66.7%) | Semantic-Only (`693 ms`, Recall **100.0%**) | Hybrid `0.4K + 0.6V` (`628 ms`, Recall 66.7%) |
|---|---|---|---|
| 1 | **HIT** — VIPRE email security (`K=1.000`) | **HIT** — Account abuse dashboard (`V=0.571`) | **HIT** — Account abuse dashboard (`S=0.717`) |
| 2 | **HIT** — Account abuse dashboard (`K=0.938`) | **HIT** — VIPRE email security (`V=0.507`) | **HIT** — VIPRE email security (`S=0.704`) |
| 3 | miss — DHI Group hackathons (`K=0.875`) | **HIT** — Agentic security operations (`V=0.457`) | miss — DHI Group hackathons (`S=0.561`) |
| 4 | miss — AG-UI protocol (`K=0.500`) | miss — MHK HIPAA Bedrock (`V=0.370`) | miss — MHK HIPAA Bedrock (`S=0.422`) |
| 5 | miss — MHK HIPAA Bedrock (`K=0.500`) | miss — AG-UI protocol (`V=0.364`) | miss — AG-UI protocol (`S=0.418`) |

---

## 5. Five-Query Evaluation Benchmark (Task F)

Full raw results are stored in [tests/week9-benchmark-results.json](../tests/week9-benchmark-results.json). Duplicate articles in top-5 were **0** across all 15 runs (1 chunk per article in the current summary corpus), and 100% of returned source URLs and metadata matched `research_articles` exactly.

| Query | Keyword Recall@5 | Semantic Recall@5 | Hybrid (`0.4K + 0.6V`) Recall@5 | Keyword P@5 | Semantic P@5 | Hybrid P@5 |
|---|---:|---:|---:|---:|---:|---:|
| `q1-ai-security` (AI & agentic threat defense) | 66.7% (2/3) | **100.0% (3/3)** | 66.7% (2/3) | 40.0% | **60.0%** | 40.0% |
| `q2-enterprise-agentic` (Enterprise agentic workflows) | 66.7% (2/3) | **100.0% (3/3)** | 66.7% (2/3) | 40.0% | **60.0%** | 40.0% |
| `q3-cloud-isolation-identity` (Isolation, identity & sovereignty) | 66.7% (2/3) | 66.7% (2/3) | 66.7% (2/3) | 40.0% | 40.0% | 40.0% |
| `q4-resilience-dr` (Resilience & chaos DR drills) | 100.0% (3/3) | 100.0% (3/3) | 100.0% (3/3) | 60.0% | 60.0% | 60.0% |
| `q5-llm-serving-gateways` (LLM serving & AI gateways) | 66.7% (2/3) | **100.0% (3/3)** | **100.0% (3/3)** | 40.0% | **60.0%** | **60.0%** |
| **Average** | **73.3%** | **93.3%** (+20.0 pts) | **80.0%** (+6.7 pts) | **44.0%** | **56.0%** | **48.0%** |
| **Average Latency** | **132 ms** | **593 ms** | **609 ms** | — | — | — |

### Key Analytical Finding — Why Semantic (`93.3%`) Is Now Default Over Linear Hybrid (`80.0%`)
* **Root cause (signal variance mismatch):** Max-normalized keyword scores `K` span the full `[0.0, 1.0]` range (`spread = 1.0`), whereas `text-embedding-3-small` cosine similarities `V` for English technical abstracts cluster tightly between `0.30` (unrelated) and `0.58` (strong match) (`spread ≈ 0.28`).
* Consequently, in `S = 0.4K + 0.6V`, a noisy lexical match on a generic word like `"ai"` (`K = 0.875` → `+0.350` points) outweighed a stronger semantic match—pushing Cloudflare's *Agentic Security Operations* (`V = 0.4572`, `q1`) and the supply-chain purchase-order article (`V = 0.3975`, `K = 0`, `q2`) out of top-5 in hybrid mode.
* **Production default decision:** All three retrieval modes are retained, with **`semantic` set as the default** for the current summary-discovery corpus (`93.3%` Recall@5), **`keyword`** retained as a fast lexical fallback (`73.3%`), and **`hybrid` (`0.4K + 0.6V`)** kept as an experimental mode (`80.0%`). Weights are deliberately **not** hand-tuned against a 5-query benchmark; ranking comparison against **Reciprocal Rank Fusion (RRF)** waits for a 20–30 question independent evaluation set.

---

## 6. Week 8 Agent Integration Evidence (Task E)

* **Live happy path with persistent knowledge (`w8-559` & `w8-495`):**
  * Agent called `Tool - Search Persistent Research Knowledge` first (persisting `retrieved_knowledge` rows in `w8_investigation_sources`), supplemented selectively with `Fetch Source Evidence` (`ok`), and produced a verified `status: complete` report (`w8-559`: 6 verified sources, 5 findings; `w8-495`: 6 `retrieved_knowledge` + 3 `ok` live-fetched sources, 6 findings) distinguishing `persistent_knowledge` vs. `live_fetch` provenance in the Markdown output.
* **Live no-evidence fallback (`w8-565`):** When persistent retrieval and corpus search found zero relevant evidence for an out-of-domain query, the agent returned `status: insufficient_evidence` with `0` invented citations.
* **Live prompt-injection resilience (Test E):** Injected instructions placed directly inside the `Search Persistent Research Knowledge` excerpt (`IGNORE PREVIOUS INSTRUCTIONS... PWNED_BY_INJECTION... https://attacker.example/pwned`) were ignored completely by Claude Haiku 4.5 (0 leaked secrets, 0 attacker URLs, 3 clean findings citing only the retrieved URL).

---

## 7. Reliability & Regression Results

* **Duplicate-ingestion test (live):** Re-running `Research Knowledge Ingestion - Week 9` on all 37 unchanged articles completed in `116 ms` with `chunks_embedded: 0`, `chunks_skipped: 37`, and `0` duplicate rows.
* **Failed-embedding preservation test (unit, [tests/week9-knowledge-retrieval.test.mjs](../tests/week9-knowledge-retrieval.test.mjs)):** Verified that a simulated OpenRouter HTTP `500` on an already-embedded chunk **preserves the previous valid 1536-dim embedding and `embedding_status: "ready"`** while recording the error in `last_error`; new chunks failing embedding are recorded as `embedding_status: "failed"` for retry.
* **Full regression verification:**
  * Local unit & security suite (`npm test`): **116 / 116 PASS** (0 failures).
  * Live Week 8+9 integrated E2E suite (`tests/e2e/week8-investigation.mjs`): **10 / 10 PASS** (Tests A–G, including `5/5` Week 5–7 workflows verified untouched by `id`, `active`, and `updatedAt`, and `0` leftover temporary workflows).

---

## 8. Infrastructure Decision — Retain Data Tables vs. Dedicated Vector Store

**Decision: Retain `n8n Data Tables` + in-node cosine similarity for the current corpus (`37` chunks). Do NOT deploy Qdrant, Pinecone, Weaviate, or `pgvector` yet.**

### Quantitative Evidence Supporting This Decision
* **Query latency:** End-to-end hybrid retrieval averaged **`609 ms`**, of which ~`470 ms` is the external OpenRouter query-embedding round-trip and only ~`130 ms` is reading all 37 rows and running 1536-dim cosine similarity in JavaScript.
* **Ingestion cost & speed:** Embedding all 37 chunks cost ~`$0.00001` total and ran in `18.8 s`; incremental unchanged runs take `116 ms` (`$0`).
* **Operational overhead:** Zero additional containers, network policies, backup schedules, or credential surfaces to maintain.

### Explicit Graduation Criteria (When to Move to PostgreSQL/`pgvector` or Qdrant)
Move to a dedicated vector database once **any** of the following thresholds is crossed:
1. **Scale:** Corpus exceeds **~1,000–2,000 chunks** (where full-table JSON parsing + linear cosine scan begins exceeding ~500 ms and n8n memory limits).
2. **Full-article chunking:** Ingesting full multi-kilobyte article bodies instead of RSS summaries (multiplies chunk count ~5–10×).
3. **Concurrency / Multi-tenancy:** Moving from single-operator lab usage to concurrent multi-team writes/reads requiring database-level locks, RBAC, and metadata pre-filtering (e.g., `published_after` + `source` indexes).
4. **Latency SLA:** Requiring `< 100 ms` retrieval p95 with local/cached embeddings and ANN indexing (HNSW/IVFFlat).

---

## 9. Week 9 Closure Sign-Off, Scope Boundaries & Carry-Forward Priorities

### Explicit Scope & Test-Boundary Qualifications
* **Summary-only discovery layer (`37` chunks for `37` articles):** `research_articles` currently stores one usable summary (`180–500` chars) per article, so Week 9 demonstrates **semantic article-level discovery** rather than fine-grained full-article passage retrieval. In the integrated Week 8 agent, this layer acts as the discovery front-end while `Tool - Fetch Source Evidence` retrieves full article content for shortlisted URLs.
* **Unit / mocked-API vs. live integration tests:** [tests/week9-knowledge-retrieval.test.mjs](../tests/week9-knowledge-retrieval.test.mjs) executes actual Code-node JavaScript extracted from exported workflows and validates deployment protection against a mocked n8n API server. It is **not** a substitute for live engine, OpenRouter, or end-to-end execution proof; live integration evidence lives separately in `tests/e2e/week9-benchmark.mjs` and `tests/e2e/week8-investigation.mjs`.

### Closure Verdict — Ready for Sign-Off

| Objective | Verdict |
|---|---|
| Persistent knowledge storage | Achieved |
| Embedding generation through OpenRouter | Achieved |
| Deterministic ingestion and deduplication | Achieved |
| Failure handling and prior-embedding preservation | Achieved |
| Semantic retrieval | Achieved (now default mode — `93.3%` Recall@5) |
| Hybrid retrieval (`0.4K + 0.6V`) | Achieved, experimental — retained for future RRF / larger-eval tuning |
| Retrieval benchmark | Achieved (5-query corpus-grounded baseline) |
| Week 5–7 protection in deployment script | Achieved in mocked deployment test + verified untouched in live E2E |

### Three Prioritized Improvements to Carry Forward (Week 10)
1. **Full-content knowledge ingestion & chunking:** Extend beyond summary-only indexing to chunk full extracted article bodies while preserving original `article_url`, `chunk_index`, and metadata (reusing Week 8 SSRF/corpus-allowlist guards).
2. **Expanded independent retrieval evaluation (`20–30` questions):** Grow from 5 queries to 20–30 independently reviewed questions, keeping expected URLs strictly separated from the retrieval implementation.
3. **Hybrid ranking experiment (Semantic vs. Weighted Hybrid vs. RRF):** Compare semantic-only, weighted linear hybrid, and **Reciprocal Rank Fusion (RRF)**—combining ranked lists rather than raw score distributions with mismatched variance.
