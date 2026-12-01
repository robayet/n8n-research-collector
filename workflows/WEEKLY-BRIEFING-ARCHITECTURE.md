# Weekly Research Intelligence Briefing — Architecture

This document describes the structure, data contracts, state model and guarantees of the [Weekly Research Intelligence Briefing](Weekly%20Research%20Intelligence%20Briefing.json) n8n workflow. Setup and operator procedures are in the [Operations Runbook](../docs/OPERATIONS-RUNBOOK.md#stage-3-weekly-research-intelligence-briefing-week-6).

## 1. Purpose and scope

The workflow turns already-enriched research articles into one human-approved weekly email briefing.

| Aspect | Decision |
|---|---|
| Trigger | `Weekly Briefing Schedule`: every Monday at 08:00, with workflow timezone explicitly set to `Europe/Stockholm`. |
| Publication | Saved inactive/unpublished after passing manual checks. Scheduled execution requires publication; retain Manual Trigger during development. |
| Operator model | Single operator, single writer. Do not run executions in parallel. |
| AI provider | Anthropic Claude Messages API, model `claude-opus-4-8`. Using Claude is an intentional choice. |
| Human control | Nothing reaches the final recipient without an explicit **Approve** click. |
| Source data | `research_articles` and `research_enrichment` are read only. |
| Owned state | `digest_delivery_log` (one row per weekly delivery). |
| Size | 35 nodes in one workflow; no sub-workflows. |

## 2. High-level flow

```mermaid
flowchart TD
  T[Weekly Briefing Schedule] --> RE[Read Enrichment Records]
  RE --> RS[Read Source Articles]
  RS --> J[Join and Select Candidates]
  J --> CC{Check Candidate Count >= 3}
  CC -- no --> STOP0([Stop: no_candidates])
  CC -- yes --> BE[Build Research Evidence]
  BE --> AI[Generate Structured Briefing — Claude]
  AI --> EX[Extract Structured Response]
  EX --> VA[Validate Briefing]
  VA --> RH[Render HTML Briefing]
  RH --> PD[Prepare Delivery]
  PD --> LK[Lookup Delivery Key]
  LK --> CK{Check Delivery Key}
  CK -- already sent --> STOP1([Stop: no email])
  CK -- other existing row --> ERR1([Error: reconcile first])
  CK -- no row --> SD[Save Draft Ready + Verify]
  SD --> GA[Gmail: Send and Wait for Approval]
  GA --> IA[Interpret Approval]
  IA --> OW[Recheck + Verify Approval Ownership]
  OW --> SA[Save Approval Decision + Verify]
  SA --> AP{Was Briefing Approved}
  AP -- rejected --> STOP2([Stop: rejected recorded])
  AP -- approved --> RC[Recheck + Authorize Final Send]
  RC --> AT[Save Final Send Attempt + Verify]
  AT --> GS[Gmail: Send Approved Briefing]
  GS --> SR[Prepare Sent Receipt]
  SR --> SS[Save Sent Delivery + Verify]
  GA -. error .-> FE[Capture Delivery Error]
  IA -. error .-> FE
  GS -. error .-> FE
  SR -. error .-> FE
  FE --> FL[Lookup / Prepare / Save Failed Delivery]
  FL --> STOP3([Error: failed recorded])
```

The workflow has five logical stages:

| Stage | Nodes | Output |
|---|---|---|
| 1. Selection | Trigger → Check Candidate Count | 3–8 ranked candidate articles |
| 2. Evidence | Build Research Evidence | Compact, allowlisted evidence payload |
| 3. Generation | Generate Structured Briefing — Claude | Raw Anthropic response |
| 4. Validation and rendering | Extract → Validate → Render | Validated briefing + escaped HTML preview |
| 5. Approval and delivery | Prepare Delivery → Verify Sent Delivery, plus failure branch | Approved email + delivery log row |

## 3. Node catalogue

**Legend:** `execOnce` means the node runs once even if it receives several items. `alwaysOutput` means it emits an empty item when it finds nothing, so the next step still runs. `errorOutput` means errors go to a second output instead of stopping the run.

### Selection, evidence, generation and rendering

| # | Node | Type | Responsibility | Notable settings |
|---|---|---|---|---|
| 1 | Weekly Briefing Schedule | Schedule Trigger | Starts a weekly run after publication | Monday 08:00, `Europe/Stockholm` |
| 2 | Read Enrichment Records | Data Table `get` | Read all `research_enrichment` rows | `returnAll`, `execOnce`, `alwaysOutput` |
| 3 | Read Source Articles | Data Table `get` | Read all `research_articles` rows | `returnAll`, `execOnce`, `alwaysOutput` |
| 4 | Join and Select Candidates | Code | Join on URL, filter, rank, keep top 8 | — |
| 5 | Check Candidate Count | IF | `candidate_count >= 3` (number, strict) | False output not connected |
| 6 | Build Research Evidence | Code | Build allowlisted evidence and UTC week | — |
| 7 | Generate Structured Briefing — Claude | HTTP Request | `POST /v1/messages` with structured output | Anthropic credential, 180 s timeout |
| 8 | Extract Structured Response | Code | Check completion, find text blocks, parse JSON | — |
| 9 | Validate Briefing | Code | Check schema, content, confidence and URL membership | — |
| 10 | Render HTML Briefing | Code | Build escaped HTML email and subject | — |

### Approval and delivery

| # | Node | Type | Responsibility |
|---|---|---|---|
| 11 | Prepare Delivery | Code | Build delivery key, metadata and both email bodies |
| 12 | Lookup Delivery Key | Data Table `get` | Read log rows for this key (`execOnce`, `alwaysOutput`) |
| 13 | Check Delivery Key | Code | Duplicate guard: stop on `sent`, fail on other existing rows |
| 14 | Save Draft Ready | Data Table `upsert` | Write `draft_ready` |
| 15 | Verify Draft Ready | Code | Confirm the row was saved and belongs to this execution |
| 16 | Request Gmail Approval | Gmail `sendAndWait` | Send the review email and wait for Approve or Disapprove (`errorOutput`, no retry) |
| 17 | Interpret Approval | Code | Accept only a real true/false answer with a valid `respondedAt` (`errorOutput`) |
| 18 | Recheck Approval Ownership | Data Table `get` | Read the row again after the wait |
| 19 | Verify Approval Ownership | Code | Confirm the row is unchanged, still `draft_ready` and owned by this execution |
| 20 | Save Approval Decision | Data Table `upsert` | Write `approved` (with `approved_at`) or `rejected` |
| 21 | Verify Approval Decision | Code | Confirm the decision was saved |
| 22 | Was Briefing Approved | IF | `delivery_status == "approved"`; false output not connected (rejection stops here) |
| 23 | Recheck Before Final Send | Data Table `get` | Read the row again just before sending |
| 24 | Authorize Final Send | Code | Allow sending only from an unchanged `approved` row with no earlier attempt |
| 25 | Save Final Send Attempt | Data Table `upsert` | Write `send_attempted_at` and an "outcome may be uncertain" note in `last_error` |
| 26 | Verify Final Send Attempt | Code | Confirm the attempt marker was saved |
| 27 | Send Approved Briefing | Gmail `send` | Send the final HTML email (`errorOutput`, no retry) |
| 28 | Prepare Sent Receipt | Code | Require a Gmail message `id` (`errorOutput`) |
| 29 | Save Sent Delivery | Data Table `upsert` | Write `sent`, `sent_at` and `gmail_message_id`; clear `last_error` |
| 30 | Verify Sent Delivery | Code | Confirm `sent` was saved; final node of the success path |

### Failure branch

| # | Node | Type | Responsibility |
|---|---|---|---|
| 31 | Capture Delivery Error | Code | Build a reconciliation message (error text cut to 1,500 characters) |
| 32 | Lookup Failed Delivery | Data Table `get` | Read the current row |
| 33 | Prepare Failed Delivery | Code | Only a `draft_ready` or `approved` row from this execution may become `failed` |
| 34 | Save Failed Delivery | Data Table `upsert` | Write `failed` and `last_error` |
| 35 | Stop Failed Delivery | Code | Raise an error so the run is saved as failed |

The draft, decision, send-attempt and sent writes are followed by checks of the row returned by the upsert. The failure write instead leads directly to an error. These checks are not independent transactional reads or locks.

## 4. Data contracts between stages

### 4.1 Inputs (read only)

| Table | Fields used |
|---|---|
| `research_articles` | `url`, `title`, `summary`, `published_at`, `source` |
| `research_enrichment` | `url`, `enrichment_status`, `relevance_score`, `baseline_score`, `score_reasons`, `relevance_reasons`, `content_extracted`, `relevance_source`, `relevance_algorithm`, `profile_version` |

### 4.2 Selection output (`Join and Select Candidates`)

```json
{ "outcome": "ready | no_candidates", "candidate_count": 0, "articles": [
  { "url": "", "title": "", "summary": "", "published_at": null, "source": "", "relevance_score": 0 } ] }
```

Rules:
- URLs are joined after trimming only; paths and query strings are not otherwise changed. A URL must match `^https?://…`.
- An enrichment row qualifies only if `enrichment_status == "completed"`, `relevance_score` is a finite number (numeric strings are excluded), and a matching source row exists.
- If a URL appears twice in the enrichment data, the highest score wins. If it appears twice in the source data, the first row wins.
- Sorted by `relevance_score` (highest first), with URL as tie-breaker, and limited to **8**. Batch-local `relevance_rank` is never used.
- At least **3** articles are needed to continue. There is no publication-date filter.

### 4.3 Evidence payload (`Build Research Evidence`) — the only data sent to Claude

```json
{
  "briefing_period": { "start": "YYYY-MM-DD", "end_exclusive": "YYYY-MM-DD", "timezone": "UTC" },
  "profile_version": "<common version> | unknown | mixed",
  "articles": [{
    "url": "", "title": "≤500", "source_domain": "", "rss_summary": "≤2000",
    "published_at": "string|null", "relevance_score": 0, "baseline_score": "number|null",
    "score_reasons": ["≤20 × ≤500 chars"],
    "relevance_reasons": [{ "topic_id": "", "score": null, "evidence": [{ "field": "", "term": "", "rule_type": "", "strength": null }] }],
    "content_provenance": { "content_extracted": true, "relevance_source": "", "relevance_algorithm": "" },
    "profile_version": ""
  }]
}
```

- `briefing_period` is the current UTC week, Monday (included) to the next Monday (excluded). It stays the same for every run within that week.
- Every selected article must still match a `completed` enrichment record with the same score; otherwise the run fails.
- Titles are limited to 500 characters and RSS summaries to 2,000. Reason lists contain at most 20 entries, and each relevance reason contains at most 20 evidence entries; malformed lists become empty arrays.
- Missing baseline scores and provenance are `null`. The top-level profile is the shared version, `unknown` if all selected records lack a version, or `mixed` if versions differ.
- Only the fields above are copied (allowlisted). Full article text, credentials and execution objects are never included.
- Source domains and scoring metadata are context, not proof of authorship or claims about an article.

### 4.4 Claude request (`Generate Structured Briefing — Claude`)

| Attribute | Value |
|---|---|
| Endpoint | `POST https://api.anthropic.com/v1/messages` |
| Auth | n8n predefined credential `anthropicApi` ("Anthropic account"); no key in the JSON |
| Header | `anthropic-version: 2026-10-21` |
| Model / `max_tokens` | `claude-opus-4-8` / `8192` |
| Timeout | 180,000 ms |
| System prompt | Enterprise technology research analyst; use only supplied evidence; cite original URLs; plus extra grounding instructions |
| Output format | `output_config.format.type = "json_schema"` (Structured Outputs) |
| Prompt version label | `enterprise-research-briefing-v1` (set by hand in Prepare Delivery) |

**Briefing schema.** All fields are required and no extra properties are allowed.

| Field | Type |
|---|---|
| `weekly_title` | string |
| `executive_summary` | string |
| `themes[]` | `{ name, insight, implications: string, article_urls: string[], confidence }` |
| `articles[]` | `{ url, title, why_it_matters: string, key_points: string[], confidence }` |
| `watchlist` | string[] |
| `limitations` | string |
| `confidence` | `"high" \| "medium" \| "low"` |

### 4.5 Extraction and validation rules

**Extract Structured Response**
- Requires exactly one input item.
- Rejects API errors (`type: "error"`) and refusal blocks.
- Requires `type: "message"`, role `assistant`, `stop_reason: "end_turn"` and a non-empty `model`.
- Joins all text blocks, skipping thinking and other block types, then parses the result as strict JSON. Malformed JSON is not repaired and Markdown code fences are not stripped.

**Validate Briefing**
- Exact schema keys and types, and confidence values from the allowed set.
- `weekly_title` and `executive_summary` must not be empty.
- At least one theme **or** one article.
- Every article URL must be **exactly** one of the URLs in `Build Research Evidence.articles`, not merely somewhere in the source table. Duplicate article entries are rejected.
- Every theme must cite at least one of those candidate URLs.
- Every text field is scanned for links (`scheme://` or `www.`). Any link that isn't a candidate URL is rejected; trailing punctuation is ignored for this check.
- Unsafe candidate URLs are rejected: embedded credentials, whitespace or control characters, backslashes, `<`, `>` or `"`.

### 4.6 Rendered preview (`Render HTML Briefing`)

```json
{ "briefing": {}, "briefing_period": {}, "response_metadata": { "model": "", "message_id": null, "stop_reason": "" },
  "validated": true, "subject": "", "html": "", "approval_status": "pending", "send_allowed": false }
```

- All model text and link attributes are escaped (`& < > " '`).
- Styles are inline, and long URLs wrap so they fit narrow screens.
- A banner marks the email as "Preview only - approval required".
- The subject has line breaks removed.

### 4.7 Delivery item (`Prepare Delivery`)

Prepare Delivery passes on all 16 log columns (section 5), plus:
- `subject`
- `html`: the preview plus a footer showing the delivery key
- `approval_html`: `html` escaped one extra time. n8n 2.42.3's send-and-wait helper decodes HTML entities once, so without this layer model text could turn back into live markup. Recheck after upgrading n8n.

## 5. `digest_delivery_log` table

One row per logical delivery. All columns are strings except `candidate_count`. Timestamps are ISO-8601 UTC.

| Column | Type | Set by | Meaning |
|---|---|---|---|
| `delivery_key` | string | Prepare Delivery | Stable logical key (see 5.1); used to match rows on every upsert |
| `briefing_period` | string | Prepare Delivery | JSON string `{start,end_exclusive,timezone}` |
| `profile_version` | string | Prepare Delivery | Research profile version from the evidence |
| `candidate_count` | number | Prepare Delivery | Number of evidence articles sent to Claude |
| `model` | string | Prepare Delivery | Model ID actually returned by Anthropic |
| `prompt_version` | string | Prepare Delivery | Prompt label, currently `enterprise-research-briefing-v1` |
| `recipient` | string | Prepare Delivery | Reviewer and final recipient (`robayet.cse@gmail.com`) |
| `delivery_status` | string | each save | `draft_ready`, `approved`, `rejected`, `sent` or `failed` |
| `created_at` | string | Prepare Delivery | When the draft was created |
| `approved_at` | string | Interpret Approval | The reviewer's `respondedAt`; only for approvals |
| `sent_at` | string | Prepare Sent Receipt | When Gmail confirmed the send |
| `last_error` | string | attempt / failure saves | Uncertainty note or error text; cleared once `sent` |
| `execution_id` | string | Prepare Delivery | n8n execution that owns the row |
| `workflow_id` | string | Prepare Delivery | n8n workflow ID |
| `send_attempted_at` | string | Authorize Final Send | Set **before** calling Gmail; flags a send that may have happened |
| `gmail_message_id` | string | Prepare Sent Receipt | Gmail message ID of the final email |

The table schema lives in [digest-delivery-columns.mjs](../scripts/digest-delivery-columns.mjs) and is created by [create-digest-delivery-table.mjs](../scripts/create-digest-delivery-table.mjs). It must be in the same n8n project as `research_articles`.

### 5.1 Delivery key

```
encodeURIComponent each of: "weekly" | <UTC Monday YYYY-MM-DD> | <profile_version> | <lowercase recipient>
example: weekly|2026-11-09|enterprise-technology%401|robayet.cse%40gmail.com
```

- It is the same for every run within one reporting week, whatever the execution ID, generated wording or article order.
- A changed profile version or recipient produces a different key, which means a new delivery.
- Data Table matching is **not** a uniqueness constraint or lock. The checks detect some duplicate or mismatched results, but concurrent runs can still race or overwrite one another.

### 5.2 Status state machine

```mermaid
stateDiagram-v2
  [*] --> draft_ready: Save Draft Ready (no existing row)
  draft_ready --> approved: Approve (approved_at)
  draft_ready --> rejected: Disapprove
  draft_ready --> failed: approval email error / invalid response
  approved --> approved: Save Final Send Attempt (send_attempted_at)
  approved --> sent: Gmail receipt confirmed
  approved --> failed: Gmail send error / missing receipt
  rejected --> [*]
  sent --> [*]
  failed --> [*]
```

When a new run finds an existing row for its key:

| Existing status | Behaviour of a new run |
|---|---|
| none | Create `draft_ready` and request approval |
| `sent` | Stop with no output: no approval request, no email |
| `draft_ready`, `approved`, `rejected`, `failed`, unknown, or more than one row | **Fail**: "reconcile mailbox, waiting executions and log before retry" |

## 6. External systems and credentials

| System | n8n credential | Used by | Data sent |
|---|---|---|---|
| Anthropic Messages API | `anthropicApi` ("Anthropic account") | Generate Structured Briefing — Claude | Evidence payload only |
| Gmail | `gmailOAuth2` ("Gmail account") | Request Gmail Approval, Send Approved Briefing | Rendered briefing to `recipient` |
| n8n Data Tables | (internal) | Read and log nodes | — |

The workflow JSON stores only credential IDs and names, never secrets. After importing into another n8n instance, select that instance's credentials again.

### Email contracts

| Email | Gmail operation | Subject | Body |
|---|---|---|---|
| Review | Message → **Send and Wait for Response**, type Approval, *Approve* / *Disapprove* | `Review: Weekly Research Intelligence Briefing` | `approval_html` (preview + delivery key) |
| Final | Message → **Send**, HTML | Briefing `subject` | `html`, with the banner text changed to "Human-approved research briefing." |

n8n attribution is turned off on both emails.

## 7. Error handling and execution settings

| Setting / behaviour | Value |
|---|---|
| `executionOrder` | `v1` |
| Workflow `timezone` | `Europe/Stockholm`, independent of the Podman host or instance timezone |
| Schedule publication | Unpublished; saving alone does not enable automatic execution |
| `saveDataErrorExecution` / `saveDataSuccessExecution` / `saveManualExecutions` | `all` / `all` / `true` (still subject to n8n's execution pruning) |
| Automatic retries | Off on both Gmail nodes; none on any other node |
| Errors outside the dedicated error outputs (for example selection, Claude, validation, table writes or verification checks) | Raise an error and stop; the delivery row is not necessarily marked `failed` |
| Errors in Gmail approval, approval interpretation, final send or receipt | Error output → failure branch → attempt to save `failed` → run ends as failed |
| Clean stops (no error) | Fewer than 3 candidates, already `sent`, rejected |

## 8. Guarantees and non-guarantees

**Intended checks for a single writer running the whole workflow**
- The final digest is sent only after an explicit approval and ownership checks on the log row.
- A previously `sent` delivery key stops a sequential rerun before another approval request or digest.
- Structured article and theme URLs must match supplied candidates; URL-like prose is also checked, and model text is escaped before rendering.
- The normal-path writes check the rows returned by their upserts before continuing.

**Not guaranteed**
- **Exactly-once email delivery.** Sending an email and writing a Data Table row can't be combined into one atomic step. If Gmail sends but n8n fails before recording `sent`, the row stays `approved` with `send_attempted_at` set, or becomes `failed`, and the outcome is uncertain.
- **Factual accuracy.** Structured Outputs and validation check format and sources, not truth. An earlier test run inferred an unsupported "recruiting workloads" use case. The reviewer has to read the briefing before approving.
- **Concurrency safety.** Overlapping runs are not prevented and races are not guaranteed to be detected.
- **Timeout.** The approval wait has no time limit. A run left unanswered keeps the row at `draft_ready` and blocks later runs that week.

## 9. Operation and recovery

See the [Operations Runbook](../docs/OPERATIONS-RUNBOOK.md#stage-3-weekly-research-intelligence-briefing-week-6) for setup, manual execution, delivery, and recovery procedures.

## 10. Change checklist

| If you change… | Also update / recheck |
|---|---|
| Prompt or schema | `prompt_version`; Validate Briefing's schema checks; [briefing-generation.test.mjs](../tests/briefing-generation.test.mjs) |
| Preview banner text | The `.replace()` in Send Approved Briefing (otherwise the final email still says "Preview only") |
| n8n version | The double-escaping behind `approval_html`; [tests/e2e/briefing-delivery.mjs](../tests/e2e/briefing-delivery.mjs) |
| Log columns | [digest-delivery-columns.mjs](../scripts/digest-delivery-columns.mjs) and the column mapping in all five upsert nodes |
| Selection limits (3 / 8) | Check Candidate Count, Build Research Evidence and [briefing-selection.test.mjs](../tests/briefing-selection.test.mjs) |
| Node names | Every `$("Node Name")` reference in the Code nodes |

## 11. Acceptance criteria

| # | Criterion | Verification |
|---|---|---|
| 1 | Select only completed, numerically scored enrichments with matching source articles; rank by score and keep at most eight | Inspect the selection output |
| 2 | Stop before Claude or email when fewer than three candidates are available | Exercise the minimum-count gate |
| 3 | Send only the allowlisted candidate evidence to Claude | Inspect the request body |
| 4 | Require the briefing schema and `high`, `medium` or `low` confidence values | Validate valid and invalid responses |
| 5 | Require a nonempty title and executive summary and at least one theme or article | Exercise empty-content cases |
| 6 | Require exact candidate URLs for articles and theme citations, and reject unknown URL-like references in prose | Exercise valid and fabricated URLs |
| 7 | Stop before email on API errors, refusals, incomplete responses or invalid JSON | Inspect failed executions |
| 8 | Escape model text in the HTML and retain clickable original source links | Render text containing markup |
| 9 | Send the review email with subject `Review: Weekly Research Intelligence Briefing` and Approve and Disapprove options | Inspect the review email |
| 10 | On approval, send the final briefing and record `sent`, approval and send times, message ID and execution ID | Inspect the email and delivery row |
| 11 | On disapproval, record `rejected` and do not send the final email | Inspect the delivery row and mailbox |
| 12 | On a sequential whole-workflow rerun, an existing `sent` key prevents another review or final email | Exercise the already-sent guard |
| 13 | Email, approval or receipt errors enter the failure path; if the log write succeeds, record `failed` and the error | Inspect the failed execution and delivery row |
| 14 | Do not write to the article or enrichment tables | Compare source tables before and after a run |
| 15 | After manual tests pass, schedule Mondays at 08:00 using explicit `Europe/Stockholm`; remain unpublished until ready | Inspect workflow settings and native scheduler results across both daylight-saving changes |

These checks do not identify every fabricated named source or bare domain, and do not prove factual accuracy. One approved delivery was exercised live; rejection, already-sent and failure paths have only been exercised with fixtures. Source-table immutability follows from the workflow's read-only nodes and has not been separately established by a before-and-after test.

The verification commands and their scope are in the [Operations Runbook](../docs/OPERATIONS-RUNBOOK.md#stage-3-weekly-research-intelligence-briefing-week-6).
