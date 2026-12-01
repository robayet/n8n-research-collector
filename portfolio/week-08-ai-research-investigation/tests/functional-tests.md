# Week 8 Functional Test Results

## Automated Local Contract & Replay Tests

Executed against the actual JavaScript Code nodes and schemas exported in the Week 8 workflows, plus isolated mock n8n API runs of `scripts/create-w8-tables.mjs` and `scripts/push-week8.mjs`:

```sh
node --test --test-reporter=spec tests/week8-investigation.test.mjs
```

- **Local Week 8 suite:** 8 test groups passed, 0 failed, exit 0.
- **Full repository regression suite (`node --test tests/*.test.mjs`):** 112 passed, 0 failed (Weeks 5–7 workflows verified untouched).

## Live n8n 3.0.0 End-to-End Verification

Executed via `node --env-file=.env.week8.local tests/e2e/week8-investigation.mjs` against live n8n 3.0.0, live `research_articles` corpus (37 rows), real Anthropic API (`claude-haiku-4-5-20251001`), and real `w8_investigation_sources` / `research_investigations` Data Tables: **6 PASS, 0 FAIL, 0 SKIPPED**.

| Test Area | Verification Scope | Local Result | Live n8n 3.0.0 Result |
|---|---|---|---|
| Valid research question & structured report | Execution `w8-378`: autonomous 3 searches + 3 fetches (`blog.cloudflare.com`, 2× `aws.amazon.com`, excerpts 3,999–4,000 chars), 6 verified findings, 5 recommendations, 6 gaps, JSON + Markdown returned and persisted | PASS | **PASS** (`status: complete`) |
| Tool 1 deterministic corpus search | Title (+3) / Categories (+2) / Summary (+1) whole-word scoring, `published_after` cutoff, HTTPS filter, max-5 cap | PASS | **PASS** (execs `#379–381`) |
| Tool 2 extraction & 4,000-char cap | `article` → `main` → `body` extraction, whitespace cleanup, 4,000-char cap, failure classification | PASS | **PASS** (execs `#382–384`, 3,999–4,000 chars) |
| Repeated fetch deduplication | Composite `allConditions` upsert key `(investigation_id, url)` verified in workflow contract | PASS | Verified in contract |
| No-evidence corpus handling | Execution `w8-385`: bounded searches returned 0 matches → `status: insufficient_evidence`, 0 sources, 0 findings, 0 recommendations, 4 gaps, zero invented citations | PASS | **PASS** (`w8-385`) |
| Failed fetch exclusion | HTTP 403 / timeout recorded as `fetch_status: "failed"`; citing a failed URL is rejected | PASS | Verified locally |
| Provisioning & dedicated deploy | `create-w8-tables.mjs` + `push-week8.mjs --publish-agent` (binds exact table IDs to avoid substring table collisions) | PASS | **PASS** |
| Week 5–7 regression | All 5 Week 5–7 workflows verified unchanged (`id`, `active`, `updatedAt`) | PASS | **PASS** (5/5 unchanged) |
