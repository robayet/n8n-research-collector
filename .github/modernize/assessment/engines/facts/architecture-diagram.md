# Architecture Diagram

The workflow turns scored research into Jira work items. Claude proposes work; n8n validates it, enforces approval, and verifies Jira results.

## Application Architecture

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->
```mermaid
flowchart TD
    subgraph Intake["Input data"]
        Articles[("Research articles")]
        Enrichment[("Scored enrichment")]
    end
    subgraph Automation["n8n orchestration"]
        Evidence["Select and join research"]
        Policy["Validate and plan actions"]
        Execute["Execute and verify"]
    end
    subgraph Services["External services"]
        Claude["Claude Messages API"]
        Gmail["Gmail approval"]
        Jira["Jira Cloud"]
    end
    Audit[("n8n action and batch audit tables")]
    Articles --> Evidence
    Enrichment --> Evidence
    Evidence -->|"Bounded evidence"| Claude
    Claude -->|"Structured proposals"| Policy
    Jira -->|"Issue state and metadata"| Policy
    Policy -->|"Send preview"| Gmail
    Gmail -->|"Approval decision"| Execute
    Execute -->|"Create or update"| Jira
    Jira -->|"Read back issue"| Execute
    Policy -->|"Proposal state"| Audit
    Execute -->|"Execution outcome"| Audit
```

### Technology Stack Summary

| Layer | Technology | Version | Purpose |
|---|---|---|---|
| Orchestration | n8n and JavaScript Code nodes | n8n 2.42.3 lab baseline | Prepare evidence, apply rules, manage control flow |
| Generation | Anthropic Claude Messages API | `claude-opus-4-8` configured | Propose actionable follow-up work |
| Review | Gmail OAuth2 | n8n Send and Wait | Capture approval or rejection |
| Business records | Jira Software Cloud | REST v2 native create; REST v3 reads and edits | Own issues and final status |
| Storage | n8n Data Tables | Named table references | Research inputs and audit records |

### Data Storage & External Services

The downstream workflow reads the article and enrichment tables, and writes current per-source state and per-execution evidence to separate audit tables. Jira remains authoritative for issue ownership and status. No cache or message broker is required by this workflow.

### Key Architectural Decisions

- Claude supplies proposals, never identity or due dates. The workflow retains only validated, source-linked actions for human review.
- The trimmed source URL's SHA-256 links an action, the Jira managed section, and its latest audit row.
- A fresh Jira read gates mutations. An uncertain create is reconciled by exact key without a blind retry.

## Component Relationships

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->
```mermaid
flowchart LR
    subgraph CInput["Evidence and approval"]
        CSelect["Join and select evidence"]
        CPropose["Request structured proposals"]
        CValidate["Validate source and normalize"]
        CReview["Build preview and wait"]
    end
    subgraph CBusiness["Decision and execution"]
        CPlan["Resolve context and plan"]
        CFresh["Revalidate approved state"]
        CLoop["Switch per action"]
        CCreate["Native create"]
        CUpdate["ADF managed section update"]
        CSkip["Skip or stop"]
        CReconcile["Exact-key reconciliation"]
        CVerify["Read back and verify"]
        CDue["Set missing due date once"]
    end
    subgraph CData["Audit"]
        CAction[("Latest action by source key")]
        CBatch[("Batch history by execution")]
    end
    CSelect --> CPropose --> CValidate --> CPlan --> CReview
    CReview -->|"Approved"| CFresh
    CReview -->|"Rejected"| CAction
    CFresh -->|"Unchanged"| CLoop
    CFresh -->|"Stale"| CSkip
    CLoop --> CCreate
    CLoop --> CUpdate
    CLoop --> CSkip
    CCreate -->|"Receipt"| CVerify
    CCreate -->|"Uncertain"| CReconcile
    CReconcile -->|"One exact match"| CVerify
    CReconcile -->|"Missing or ambiguous"| CSkip
    CUpdate --> CVerify
    CVerify -->|"Missing due date on matching new issue"| CDue
    CDue -->|"Read again"| CVerify
    CVerify -->|"Final outcome"| CAction
    CSkip --> CAction
    CAction --> CBatch
```

### Component Inventory

| Component | Layer | Type | Responsibility |
|---|---|---|---|
| Evidence selection and proposal validation | Input | Data Table reads and Code | Select at most eight evidence articles; validate up to three proposals against those sources |
| Jira context and plan | Business | HTTP, native Jira and Code | Discover project metadata, map owner and dates, select create/update/skip |
| Approval and freshness gate | Control | Gmail, HTTP and Code | Wait for reviewer decision and block stale work |
| Per-action execution | Business | Loop, Switch, Jira and HTTP | Work serially; preserve human ADF on updates; leave active and done issues untouched |
| Verification and recovery | Control | HTTP and Code | Reconcile uncertain create, set missing due date if safe, and require read-back |
| Audit persistence | Data | n8n Data Tables | Upsert latest action state by hash and keep separate execution history |
