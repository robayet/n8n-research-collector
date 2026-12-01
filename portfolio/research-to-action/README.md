# AI-Powered Research-to-Action Automation with n8n, Claude and Jira

Designed and implemented an automation that turns technology research into proposed Jira work. Claude extracts actionable recommendations from supplied evidence. n8n validates the proposals, applies ownership, priority and due-date rules, and asks a human to approve the plan in Gmail. Approved actions are checked against fresh Jira state before any write, then verified and recorded in an audit trail.

**Watch:** [short offline demonstration](media/demo.mp4) · [Jira fixture screenshot](media/issue.png) · [test evidence screenshot](media/tests.png)

The demo MP4 and screenshots are deterministic offline replays of the exported 97-node workflow's Code nodes with synthetic inputs and mocked Jira responses. Live Jira Cloud and live Gmail rejection validation (**14 PASS, 1 PARTIAL, 0 FAIL** + **54 local focused tests**) is documented separately in [test-results.md](test-results.md).

| Deliverable | Files |
|---|---|
| Credential-free n8n export | [workflow.json](workflow.json) |
| Application and component diagrams | [architecture.md](architecture.md) |
| Claude prompt and structured output | [claude-prompt.md](claude-prompt.md), [claude-output-schema.json](claude-output-schema.json) |
| Jira configuration | [jira-configuration.md](jira-configuration.md) |
| Example issues generated from workflow code | [examples/jira-issues.json](examples/jira-issues.json) |
| Audit schema and generated example rows | [schema.json](examples/research_action_log.schema.json), [rows.csv](examples/research_action_log.csv) |
| Test results and media | [test-results.md](test-results.md), [issue screenshot](media/issue.png), [test screenshot](media/tests.png), [demo MP4](media/demo.mp4) |

## Setup and deployment

1. Use n8n with Data Tables and the Gmail and Jira nodes. Import `workflow.json` into a test n8n project. Leave it inactive and run it manually only when ready.
2. Provide the four named input and audit tables in that same n8n project. Create them from [data-tables.json](examples/data-tables.json); column types are n8n Data Table types. From the source repository, you can instead use the existing `scripts/create-enrichment-table.mjs`, then `scripts/create-action-audit-table.mjs` with and without `--action-log` after creating `research_articles`. These scripts use your own `N8N_BASE_URL` and `N8N_API_KEY`; do not commit them.
3. Configure the [Jira project](jira-configuration.md). Before importing, replace every `https://your-site.atlassian.net` occurrence in the JSON with your Jira origin. Replace `approver@example.com` with your test approver. Keep the `SCRUM` key and `Research Intelligence Lab` name unless you also update the workflow's project, JQL and guard logic.
4. Bind an Anthropic API credential to **Generate Action Proposals - Claude**, a Gmail OAuth2 credential to **Request Jira Action Approval**, and the same **Jira Software Cloud API** credential to every Jira and Jira-authenticated HTTP node. Use an Anthropic model with structured outputs available to your account; the export requests `claude-opus-4-8`.
5. Seed at least one article and a matching completed enrichment row using [research-inputs.json](examples/research-inputs.json). The records join on the trimmed URL. Use only material you are allowed to send to Claude, Gmail and Jira.
6. In the test project, execute once, review the email, approve, and inspect Jira and both audit tables. A `CREATED` or `UPDATED` row should exist only after read-back. Rerun sequentially with the same source and confirm that it does not create another Task. Also test rejection and protected Jira states before using real research.

Run only one execution at a time. The key is based on the trimmed URL, not a canonicalized URL, and an upsert is not a distributed lock. A timeout is not permission to retry; reconcile the key first. Never retry a failed mutation node directly.

### Reproduce the offline example from the source repository

Run `node scripts/build-research-portfolio.mjs`. It rebuilds the sanitized data, extracts the actual prompt and schema, runs the focused tests, and replays the portfolio fixtures against the exported workflow's Code nodes. No API credentials, Jira writes, email sends, or model calls are needed for that replay. The MP4 and screenshots are presentation captures of that offline replay.
