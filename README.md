# Governed AI Research Intelligence & Action Platform (`n8n` + Claude + Jira)

> **Personal Engineering Prototype:** An independent hands-on AI platform engineering project (separate from employer production systems) demonstrating how to build **reliable, auditable, human-governed AI workflows and bounded autonomous agents** across five progressive stages—from RSS ingestion to human-approved executive briefings, Jira work automation, and API-driven research investigations.

[![Local Unit & Security Tests](https://img.shields.io/badge/tests-116%20passing-0D9488)](#verification--testing)
[![Live Week 7 Jira & Gmail](https://img.shields.io/badge/Week%207%20Live-14%20PASS%20%7C%201%20PARTIAL-2563EB)](portfolio/research-to-action/test-results.md)
[![Live Week 8 Agent E2E](https://img.shields.io/badge/Week%208%20Live-10%2F10%20PASS-0D9488)](portfolio/week-08-ai-research-investigation/tests/functional-tests.md)
[![Week 9 Retrieval Benchmark](https://img.shields.io/badge/Week%209%20Recall%405-73.3%25%20%E2%86%92%2093.3%25%20semantic-2563EB)](docs/WEEK-09-TEST-REPORT.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate)](LICENSE)

---

## Core Architectural Thesis

**Models propose; deterministic workflows verify; humans own accountable external actions.**

Across this platform, Anthropic Claude handles semantic synthesis, action proposals, and bounded search-query selection—never identity assignment, deadline rules, arbitrary URL access, or unapproved external writes. Every stage pairs LLM calls with strict JSON Schemas, exact-source allowlisting, idempotent business keys, explicit failure reconciliation, and verifiable audit tables.

---

## Dual-Lens Overview

| Dimension | Platform Director Lens | Principal Engineer Lens |
|---|---|---|
| **Governance & Risk** | Explicit human-in-the-loop approval gates before every email or Jira write; read-only tool boundaries on the autonomous agent; honest coverage-gap and hallucination reporting. | Strict JSON Schema + exact URL & inline-URL prose scanning; `HTTP 403`/`400`/`422` API gates; pure-JS RFC-3986 SSRF + exact corpus-membership gating before every outbound GET. |
| **Reliability & Idempotency** | Zero blind retries on external side effects; non-destructive protection of active engineering work (`In Progress`/`Done` Jira tasks untouched). | SHA-256 `action_key`, post-approval Jira TOCTOU freshness revalidation (`stale` batch abort), ADF managed-section merging preserving human rich text, `send_attempted_at` pre-write markers, composite `allConditions` upserts. |
| **Economics & Reuse** | Reusable profile-driven scoring engine filters noise at zero token cost; model tiering (`claude-opus-4-8` for high-stakes synthesis vs. `claude-haiku-4-5-20251001` for bounded agent loops). | 4,000-char excerpt caps, 8-article evidence ceilings, 5-iteration hard agent cap, deterministic whole-word lexical scoring (`strongest-topic-v1`) decoupled as a versioned sub-workflow. |
| **Software Quality** | Low-code orchestration treated as versioned, reviewable, CI-tested infrastructure with a clear [Enterprise Scaling Blueprint](docs/ARCHITECTURE-AND-ADRS.md#adr-06-enterprise-scale-blueprint--from-single-operator-lab-to-federated-ai-platform). | **116 zero-dependency Node unit tests** executing exported workflow Code nodes, GitHub Actions CI, exact Data Table ID binding in deployment scripts, and isolated live E2E harnesses with protected issue fingerprints. |

---

## End-to-End Platform Pipeline (5 Stages)

```mermaid
flowchart LR
    S1["1. Collector V2\nRSS -> research_articles"] --> S2["2. Enrichment + Retry\n& Scoring Engine"]
    S2 --> S3["3. Weekly Briefing\nClaude Opus -> Gmail Approval"]
    S2 --> S4["4. Research-to-Action\nClaude Opus -> Approval -> Jira Cloud"]
    S1 --> S5["5. Investigation Agent\nWebhook -> Claude Haiku -> Tools -> Citation Gate"]
```

| Stage | Workflows | Key Capabilities | Verified Evidence |
|---|---|---|---|
| **1. Curated Ingestion** | [Collector V1](Enterprise%20Technology%20Research%20Collector%20-%20V1.json), [Collector V2](workflows/Enterprise%20Technology%20Research%20Collector%20-%20V2%20Code.json) | Scheduled RSS collection, URL deduplication, timestamp tracking into `research_articles` | Tested against live AWS, Cloudflare & Netflix feeds |
| **2. Enrichment, Retry & Scoring** | [Enrichment Lab](workflows/Research%20Article%20Enrichment%20-%20Lab.json), [Scoring Engine](workflows/Research%20Scoring%20Engine.json), [Manual Retry](workflows/Research%20Enrichment%20-%20Manual%20Retry.json) | Per-URL `Never Error` fetch loop, `last_attempt_at` vs. `last_enriched_at`, transient-only retry (`408`/`425`/`429`/`5xx`), reusable profile-based sub-workflow scorer | **PASS** across real-table scenarios `0–4` ([log](tests/production-scenarios-log.json)) |
| **3. Weekly Intelligence Briefing** | [Weekly Research Intelligence Briefing](workflows/Weekly%20Research%20Intelligence%20Briefing.json) | Top 3–8 evidence selection, Claude structured synthesis, XSS-safe HTML preview, Gmail `Send & Wait`, `Europe/Stockholm` Monday 08:00 schedule | 41 local tests + 7 isolated E2E delivery & DST scenarios ([arch](workflows/WEEKLY-BRIEFING-ARCHITECTURE.md)) |
| **4. Research-to-Action (Jira)** | [Research-to-Action Automation](workflows/Research-to-Action%20Automation.json) (97 nodes) | Claude action proposals, SHA-256 `Research-Key`, Gmail preview, post-approval Jira freshness revalidation, ADF-preserving updates, exact-key reconciliation | **54 local tests + 14 PASS / 1 PARTIAL live Jira & Gmail** ([portfolio](portfolio/research-to-action/README.md)) |
| **5. AI Investigation Agent (Week 8)** | [Investigation Agent](workflows/AI%20Research%20Investigation%20Agent%20-%20Week%208.json), [Search Tool](workflows/W8%20Tool%20-%20Search%20Research%20Corpus.json), [Fetch Tool](workflows/W8%20Tool%20-%20Fetch%20Source%20Evidence.json) | Header-Auth Webhook, deterministic input validation (`400`), bounded 5-iteration Tools Agent (Haiku 4.5), SSRF + exact corpus gate, citation & inline-URL validator (`422`), JSON + Markdown API | **8 local groups + 10/10 live E2E PASS on n8n 3.0.0** ([portfolio](portfolio/week-08-ai-research-investigation/README.md)) |
| **6. Persistent Knowledge & Semantic Discovery (Week 9)** | [Knowledge Ingestion](workflows/Research%20Knowledge%20Ingestion%20-%20Week%209.json), [Knowledge Retrieval](workflows/Research%20Knowledge%20Retrieval%20-%20Week%209.json) | Deterministic 700-token chunking, SHA-256 content-hash dedup, OpenRouter `text-embedding-3-small` (1536-dim), **semantic-default** article discovery (`keyword` fallback, experimental `0.4K + 0.6V` hybrid), integrated into Week 8 agent | **4 local test groups + 5-query benchmark (`73.3%` keyword → `93.3%` semantic Recall@5; `80.0%` linear hybrid)** ([report](docs/WEEK-09-TEST-REPORT.md)) |

---

## Featured Portfolio Deliverables & Architecture Docs

* **[Architecture, Failure-Mode Engineering & 6 ADRs](docs/ARCHITECTURE-AND-ADRS.md)** — Full 5-stage diagram, deterministic control-plane ADRs, and the **Enterprise Scale Blueprint** (mapping this single-operator lab to Temporal, Postgres/pgvector, LLM Gateway/FinOps, MLflow continuous evals, and zero-trust egress).
* **[Week 7 Portfolio Package — Research-to-Action (Jira)](portfolio/research-to-action/README.md)** — Credential-free 97-node workflow export, prompt & schema, Jira configuration, offline replay fixtures, rendered walkthrough slides & demo MP4, and consolidated live results (`14 PASS, 1 PARTIAL, 0 FAIL`).
* **[Week 9 Test Report — Persistent Knowledge & Hybrid Retrieval](docs/WEEK-09-TEST-REPORT.md)** — 37-article corpus assessment, staged OpenRouter embedding ingestion, 5-query Keyword vs. Semantic vs. Hybrid (`Recall@5` / `Precision@5`) benchmark, Week 8 agent integration evidence, and Data Tables vs. Vector DB infrastructure decision.
* **[Week 8 Portfolio Package — AI Research Investigation Agent](portfolio/week-08-ai-research-investigation/README.md)** — Credential-free agent + 2 tool workflows, Mermaid architecture, offline-replayed sample request/report, and functional/security test reports (`10/10 live E2E PASS`, Tests A–G).
* **[Operations, Deployment & Recovery Runbook](docs/OPERATIONS-RUNBOOK.md)** — Complete setup, Data Table provisioning, deployment commands, recovery procedures, and backup scripts.
* **[Test Log](tests/TEST-LOG.md)** — Chronological record of unit, fixture, and live verification runs, including known limitations and coverage gaps.

---

## Quick Verification (No Credentials Required)

Run all **116 local unit, contract, and security tests** (zero npm dependencies, Node.js 18+):

```sh
npm test
```

Rebuild both sanitized, credential-free portfolio packages from the live workflow exports:

```sh
npm run portfolio:week7
npm run portfolio:week8
```

For live provisioning, deployment (`scripts/deploy-enrichment.sh`, `scripts/push-workflows.mjs`, `scripts/push-week8.mjs`), and live E2E test runners (`tests/e2e/`), see the [Operations Runbook](docs/OPERATIONS-RUNBOOK.md).

---

## Known Boundaries (Explicit by Design)

* **Single-writer operating model:** n8n Data Table upserts are not distributed locks; concurrent runs per workflow family are unsupported.
* **Structural validation ≠ factual truth:** Strict JSON Schemas, exact-URL checks, and inline-URL scans block fabricated citations and malformed outputs, but semantic faithfulness still requires human approval (Weeks 6–7) or automated LLM-as-a-judge evaluation pipelines at enterprise scale.
* **Scoped live coverage notes:** In Week 7, Gmail rejection was verified live while other approval callbacks were simulated, and Scenario 14 (`API timeout handling`) used injected post-commit response loss rather than a socket-level timeout (`PARTIAL`). All gaps are documented transparently in [tests/TEST-LOG.md](tests/TEST-LOG.md).
* **Summary-level discovery scope (Week 9):** The current 37-chunk knowledge store indexes one summary-sized chunk per article (proving semantic article discovery, with Week 8's `Fetch Source Evidence` pulling full article text on demand). Full-article chunking, an expanded 20–30 question eval set, and Reciprocal Rank Fusion (RRF) vs. semantic/hybrid benchmarking are tracked in [docs/WEEK-09-TEST-REPORT.md](docs/WEEK-09-TEST-REPORT.md#9-week-9-closure-sign-off-scope-boundaries--carry-forward-priorities).
* **Author sandbox note:** References to `robayet.cse@gmail.com` and `robayetcse.atlassian.net` in the personal development workflows and tests belong to the same author (`Robayet Nasim`, portfolio contact `robayet.nasim@gmail.com`), using a separate personal sandbox account for tool integrations. Sanitized importable templates in `portfolio/` use `approver@example.com` and `https://your-site.atlassian.net`.
