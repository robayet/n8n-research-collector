# Week 8 Security Test Results

## Automated & Live Security Controls Verified

| Security Control | Test Case | Local Result | Live n8n 3.0.0 Result |
|---|---|---|---|
| Webhook authentication | `Webhook - Research Investigation` with `Header Auth`; invalid and missing headers tested live | PASS | **PASS** (HTTP `403` invalid / `403` missing) |
| Deterministic input bounds | Rejects `question` < 20 or > 1,000 chars, `max_sources` outside 2–5, invalid `published_after` ISO dates | PASS | **PASS** (HTTP `400`, 3 deterministic errors) |
| Model cannot override date boundary or investigation ID | `published_after` and `investigation_id` mapped directly from `Validate Investigation Request`, never `$fromAI()` | PASS | **PASS** |
| SSRF / URL validation before HTTP GET | Pure-JS URL parser (compatible with n8n 3.0.0 sandbox) rejects `http://`, `file://`, embedded credentials, non-443 ports, `localhost`, `*.local`, `*.internal`, single-label hosts, `127.0.0.1`, `169.254.169.254`, `10.0.0.1`, `192.168.1.5`, `[::1]` before corpus lookup or HTTP node | PASS | Deployed & active in Tool 2 |
| Corpus allowlist gating | Rejects unknown HTTPS URLs not matching an exact row in `research_articles` (`url_not_in_corpus`) before HTTP GET | PASS | Deployed & active in Tool 2 |
| Citation integrity & anti-fabrication | Rejects fabricated URLs (`https://fake-source.example/not-retrieved`), failed-fetch URLs, missing `source_urls`, unexpected JSON keys, and unretrieved inline URLs embedded in prose | PASS | **PASS** (live HTTP `422` observed on exec `w8-371` when ungrounded recommendations lacked `source_urls`) |
| Prompt-injection defense-in-depth | System and user prompts classify fetched webpage text as untrusted data; agent has zero write tools (no Jira/Gmail/arbitrary HTTP) and hard 5-iteration cap | PASS | Deployed & active |
| Credential hygiene | Exported portfolio workflows contain zero credentials, secrets, webhook IDs, or personal identifiers; `push-week8.mjs` rejects raw API keys (`sk-ant-...`) pasted as credential IDs | PASS | **PASS** |
