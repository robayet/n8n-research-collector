# Operations, Deployment & Verification Runbook

This runbook preserves the full setup, deployment, recovery, and testing procedures for all workflows in this repository (Weeks 1–8). Personal site/email values are replaced with public-safe placeholders (`approver@example.com`, `https://your-site.atlassian.net`).

---

## 1. Prerequisites & Security Hygiene

* **Runtime:** n8n (tested on 2.42.3 for Weeks 1–7 and **n8n 3.0.0** for Week 8) with Data Tables enabled, Node.js 18+ (tested on Node 26), `curl`, and `jq`.
* **Secrets management:** Never commit API keys, OAuth secrets, or `.env*.local` files. Export credentials in your terminal or load a Git-ignored local env file with `node --env-file=.env.week8.local ...`.
* **Single-writer operating constraint:** Run only one execution at a time per workflow family. Data Table upsert matching is not a distributed lock or database uniqueness constraint.
* **Development principles:**
  1. Preserve baseline workflows; test changes in separate inactive copies.
  2. Validate JSON before importing (`node --test tests/*.test.mjs`).
  3. Never blindly retry a failed external mutation (Gmail Send or Jira Create/Update) without reconciling the external system first.

---

## 2. Data Table Provisioning

All tables live in the same n8n project as `research_articles`:

| Table | Stage | Provisioning Command |
|---|---|---|
| `research_articles` | Collector (V1/V2) | Created manually in n8n (`url`, `title`, `source`, `summary`, `author`, `published_at`, `categories`) |
| `research_enrichment` | Week 5 Enrichment Lab | `node scripts/create-enrichment-table.mjs` |
| `digest_delivery_log` | Week 6 Weekly Briefing | `node scripts/create-digest-delivery-table.mjs` |
| `research_action_audit` | Week 7 Research-to-Action | `node scripts/create-action-audit-table.mjs` |
| `research_action_log` | Week 7 Research-to-Action | `node scripts/create-action-audit-table.mjs --action-log` |
| `w8_investigation_sources` & `research_investigations` | Week 8 Investigation Agent | `node scripts/create-w8-tables.mjs` |

Export `N8N_BASE_URL` and `N8N_API_KEY` before running any provisioning or deployment script.

---

## 3. Stage-by-Stage Deployment & Operations

### Stage 1–2: Collector, Enrichment Lab, Scoring Engine & Manual Retry (Weeks 1–5)

* **Workflows:**
  * [Enterprise Technology Research Collector - V2 Code.json](../workflows/Enterprise%20Technology%20Research%20Collector%20-%20V2%20Code.json)
  * [Research Scoring Engine.json](../workflows/Research%20Scoring%20Engine.json) (reusable sub-workflow, fixed ID `rsScoringEngine1`)
  * [Research Article Enrichment - Lab.json](../workflows/Research%20Article%20Enrichment%20-%20Lab.json)
  * [Research Enrichment - Manual Retry.json](../workflows/Research%20Enrichment%20-%20Manual%20Retry.json)
* **Deploy:**
  ```sh
  ./scripts/deploy-enrichment.sh
  ```
* **Two-Score Model:**
  * `baseline_score` (0–10, step 2): Fixed 5-signal regex breadth heuristic for diagnostics.
  * `relevance_score` (0–100): Configurable profile-driven priority score (`strongest-topic-v1`) computed by the reusable `Research Scoring Engine` (`phrase in title = 1.0`, `phrase in body/summary = 0.8`, `keyword in title = 0.5`, `keyword in body/summary = 0.25`).
* **HTTP Reliability & Retry Rules:**
  * `Fetch Article HTML` uses `Never Error: ON`, 10 s timeout, and per-article sequential loop (`batchSize: 1`).
  * Transport failures retry once (2 total attempts); HTTP 4xx/5xx return as data (`http_error`/`fetch_failed`) without scoring.
  * `Manual Retry` selectively retries only transient failures (transport errors, `408`/`425`/`429`/`5xx`, `< 5` attempts) and skips permanent errors (`400`/`401`/`403`/`404`/`405`/`410`/`451`).
  * `last_attempt_at` updates on every run; `last_enriched_at` advances only on `completed` runs.
* **Verification:**
  ```sh
  node --test tests/deploy-enrichment.test.mjs tests/relevance-scoring.test.mjs
  node tests/e2e/http-reliability.mjs
  node tests/e2e/live-lab-check.mjs
  node tests/e2e/verify-saved-results.mjs
  TEST_LOG=tests/production-scenarios-log.json node tests/e2e/production-scenarios.mjs
  ```

---

### Stage 3: Weekly Research Intelligence Briefing (Week 6)

* **Workflow & Architecture:** [Weekly Research Intelligence Briefing.json](../workflows/Weekly%20Research%20Intelligence%20Briefing.json), [WEEKLY-BRIEFING-ARCHITECTURE.md](../workflows/WEEKLY-BRIEFING-ARCHITECTURE.md).
* **Deploy (inactive/unpublished by default):**
  ```sh
  node scripts/create-digest-delivery-table.mjs
  node scripts/push-workflows.mjs --briefing-only
  ```
* **Schedule:** Configured for Mondays at `08:00` with explicit workflow timezone `Europe/Stockholm`; saved unpublished until explicitly activated.
* **Delivery & Recovery Contract:**
  * Delivery key: `weekly|<UTC Monday>|<profile_version>|<lowercase recipient>`.
  * `send_attempted_at` is persisted *before* Gmail Send. If Gmail sends but the post-send log update fails, inspect Gmail's Sent folder and reconcile the row manually rather than replaying the failed Gmail node.
  * Human review is mandatory: schema and URL allowlisting prove structural and source validity, not factual accuracy.
* **Verification:**
  ```sh
  node --test tests/briefing-selection.test.mjs tests/briefing-generation.test.mjs tests/briefing-preview.test.mjs tests/briefing-delivery.test.mjs
  node tests/e2e/briefing-delivery.mjs
  ```

---

### Stage 4: Research-to-Action Automation — Jira Cloud (Week 7)

* **Workflow & Portfolio Bundle:** [Research-to-Action Automation.json](../workflows/Research-to-Action%20Automation.json), [portfolio/research-to-action/README.md](../portfolio/research-to-action/README.md).
* **Deploy (inactive by default):**
  ```sh
  node scripts/create-action-audit-table.mjs
  node scripts/create-action-audit-table.mjs --action-log
  node scripts/push-workflows.mjs --research-to-action-only
  ```
  Export `JIRA_CREDENTIAL_ID` and `GMAIL_CREDENTIAL_ID` (n8n credential IDs, never raw API tokens) on first deployment.
* **Execution & Reconciliation Rules:**
  * Business key: `action_key = SHA-256(trimmed source_url)`, embedded as `Research-Key: <action_key>` inside `--- n8n MANAGED SECTION START ---` / `END` delimiters.
  * Operations: **No match → Create** (native create + verifying GET + single due-date REST v3 PUT + second verifying GET); **To Do → Update** (REST v3 ADF merge preserving human-authored blocks); **In Progress / Done → Skip**; **Duplicate / malformed markers / unknown status → Stop**.
  * **Stale approval guard:** Re-reads Jira after Gmail approval; any changed `updated` timestamp or changed planned operation marks the batch `stale` and aborts all mutations.
  * **Uncertain creates never auto-retry:** Searches Jira by exact `Research-Key`; 1 exact match proceeds to verification, while 0 or >1 matches persist `FAILED` and stop for manual reconciliation.
* **Verification:**
  ```sh
  node --test tests/research-to-action.test.mjs tests/deploy-enrichment.test.mjs
  # Staged live Jira harness (uses isolated tables & protects SCRUM-1 / SCRUM-2):
  node --env-file=.env.week7.local tests/e2e/research-action-preflight.mjs
  node --env-file=.env.week7.local tests/e2e/research-action-scenarios.mjs prepare <stage>
  node --env-file=.env.week7.local tests/e2e/research-action-scenarios.mjs collect
  node --env-file=.env.week7.local tests/e2e/research-action-audit.mjs
  ```

---

### Stage 5: AI Research Investigation Agent (Week 8)

* **Workflows & Portfolio Bundle:**
  * [W8 Tool - Search Research Corpus.json](../workflows/W8%20Tool%20-%20Search%20Research%20Corpus.json)
  * [W8 Tool - Fetch Source Evidence.json](../workflows/W8%20Tool%20-%20Fetch%20Source%20Evidence.json)
  * [AI Research Investigation Agent - Week 8.json](../workflows/AI%20Research%20Investigation%20Agent%20-%20Week%208.json)
  * [portfolio/week-08-ai-research-investigation/README.md](../portfolio/week-08-ai-research-investigation/README.md)
* **Deploy (dedicated script; leaves Weeks 5–7 untouched):**
  ```sh
  export N8N_BASE_URL="http://localhost:5678"
  export N8N_API_KEY="<your-n8n-api-key>"
  export W8_WEBHOOK_AUTH_CREDENTIAL_ID="<your-header-auth-credential-id>"
  # Optional: export W8_ANTHROPIC_MODEL="claude-sonnet-4-6" (default: claude-haiku-4-5-20251001)

  node scripts/create-w8-tables.mjs
  node scripts/push-week8.mjs --publish-agent
  ```
  `scripts/push-week8.mjs` resolves exact Data Table IDs (`research_articles`, `w8_investigation_sources`, `research_investigations`) so leftover test tables cannot shadow production tables in n8n 3.0.0.
* **Verification:**
  ```sh
  node --test tests/week8-investigation.test.mjs
  node --env-file=.env.week8.local tests/e2e/week8-investigation.mjs
  ```

---

## 4. Automated Workflow Backup & Portfolio Builders

* **API Backup:**
  ```sh
  N8N_BASE_URL="http://localhost:5678" N8N_API_KEY="<key>" WORKFLOW_ID="<id>" ./scripts/backup-workflow.sh
  ```
  Writes validated JSON to `workflows/api-backups/<WORKFLOW_ID>.json`.
* **Rebuild Sanitized Portfolio Packages:**
  ```sh
  npm run portfolio:week7   # rebuilds portfolio/research-to-action/
  npm run portfolio:week8   # rebuilds portfolio/week-08-ai-research-investigation/
  ```
