# AI Research Investigation Agent — n8n (Week 8)

Bounded AI research investigation agent built with **n8n**, **Anthropic Claude (lower-cost model tier)**, and **n8n Data Tables**. Given an authenticated API question, the agent decides which search queries to run against the curated `research_articles` corpus, retrieves selected full-article excerpts through an SSRF- and corpus-gated fetch tool, and produces a structured JSON + Markdown report whose citations are deterministically verified against retrieved evidence before any response is returned.

> **Core design principle:** The model proposes what to investigate; deterministic n8n workflow rules control what it can access and verify what it returns.

## Package Contents

| Artifact | Path |
|---|---|
| Main agent workflow (credential-free) | [workflows/research-investigation-agent.json](workflows/research-investigation-agent.json) |
| Tool 1 — Search Research Corpus | [workflows/search-research-corpus.json](workflows/search-research-corpus.json) |
| Tool 2 — Fetch Source Evidence | [workflows/fetch-source-evidence.json](workflows/fetch-source-evidence.json) |
| Mermaid architecture diagram | [architecture/architecture.mmd](architecture/architecture.mmd) |
| Sample API request | [examples/sample-request.json](examples/sample-request.json) |
| Sample validated report (offline replay) | [examples/sample-report.json](examples/sample-report.json) |
| Functional test evidence | [tests/functional-tests.md](tests/functional-tests.md) |
| Security test evidence | [tests/security-tests.md](tests/security-tests.md) |

## Architectural Controls

1. **Authenticated API entry & deterministic request validation:** Webhook enforces `Header Auth` (HTTP 401 on invalid credentials). A Code node validates `question` (20–1,000 chars), `max_sources` (2–5), and optional `published_after` ISO dates before the agent runs (HTTP 400 on invalid input).
2. **Read-only corpus search tool:** Reads `research_articles` (limit 500), applies deterministic whole-word weighted scoring (Title +3, Categories +2, Summary +1), enforces the caller's `published_after` cutoff (mapped from the validated request, never model-overridable), and returns at most 5 ranked HTTPS matches.
3. **SSRF- & corpus-gated fetch tool:** Rejects non-HTTPS schemes, embedded credentials, non-443 ports, `localhost`/internal domains, raw IPv4/IPv6 literals, and any URL not present as an exact match in `research_articles` *before* making an HTTP GET (10 s timeout, max 3 redirects). Extracts and cleans article text capped at 4,000 characters and upserts to `w8_investigation_sources` on composite key `(investigation_id, url)` (`allConditions`).
4. **Bounded agent loop:** Single Tools Agent configured with `maxIterations: 5`, low temperature (`0.1`), lower-cost Claude tier (`claude-haiku-4-5-20251001`, configurable), zero write tools, and strict JSON Schema Structured Output Parser.
5. **Deterministic citation verification & auditability:** Rejects any report containing missing `source_urls`, fabricated URLs, failed-fetch URLs, unexpected properties, or unretrieved inline URLs inside prose (HTTP 422). Populates final source metadata strictly from `w8_investigation_sources` and persists the validated report to `research_investigations`.

## Deployment (from repository root)

```sh
export N8N_BASE_URL="http://localhost:5678"
export N8N_API_KEY="<your-n8n-api-key>"
export W8_WEBHOOK_AUTH_CREDENTIAL_ID="<your-header-auth-credential-id>"

node scripts/create-w8-tables.mjs
node scripts/push-week8.mjs                 # publishes both tools; keeps main agent inactive
node scripts/push-week8.mjs --publish-agent # publishes main webhook when ready for API calls
```

Weeks 5, 6, and 7 workflows are never modified by Week 8 scripts.
