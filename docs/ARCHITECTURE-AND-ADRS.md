# Platform Architecture, Failure-Mode Engineering & ADRs

> **Positioning:** This repository is an independent personal engineering prototype, separate from employer production systems. It serves as a working reference implementation of a **Governed Agentic Control Plane**—demonstrating how to wrap non-deterministic LLMs inside deterministic validation, human-in-the-loop approvals, idempotent side-effect recovery, and verifiable audit trails.

---

## 1. End-to-End Platform Architecture (5 Stages)

```mermaid
flowchart TD
    subgraph S1["Stage 1 · Curated Ingestion"]
        RSS["Enterprise Tech RSS Feeds"] --> Collect["Collector V2 (Dedupe & Normalize)"]
        Collect --> Articles[("research_articles")]
    end

    subgraph S2["Stage 2 · Enrichment, Retry & Reusable Scoring"]
        Articles --> Enrich["Enrichment Lab (Per-URL Loop, Never Error)"]
        Enrich --> Engine["Research Scoring Engine (Reusable Sub-Workflow)"]
        Engine --> Enrich
        Enrich --> Enriched[("research_enrichment")]
        Enriched --> Retry["Manual Retry (Transient 408/425/429/5xx Only)"]
        Retry --> Enrich
    end

    subgraph S3["Stage 3 · Human-Approved Weekly Briefing"]
        Articles --> Brief["Weekly Research Intelligence Briefing"]
        Enriched --> Brief
        Brief -->|"Allowlisted Evidence"| OpusB["Claude Opus (Structured Output)"]
        OpusB --> BriefVal["Schema + URL + XSS Validation"]
        BriefVal --> GmailB["Gmail Send & Wait Approval"]
        GmailB -->|"Approved"| SendB["Send Briefing + Verify"]
        SendB --> DigestLog[("digest_delivery_log")]
    end

    subgraph S4["Stage 4 · Human-Approved Research-to-Action (Jira)"]
        Articles --> R2A["Research-to-Action Automation (97 Nodes)"]
        Enriched --> R2A
        R2A -->|"Allowlisted Evidence"| OpusA["Claude Opus (Proposal Schema)"]
        OpusA --> Policy["Deterministic Policy (Owner, Priority, Stockholm Due Date, SHA-256 Key)"]
        Policy --> GmailA["Gmail Approval Preview"]
        GmailA -->|"Approved"| Fresh["Post-Approval Jira Freshness Gate (TOCTOU Guard)"]
        Fresh -->|"Fresh"| Jira["Jira Cloud (ADF-Preserving Update / Protected In Progress & Done)"]
        Jira --> ReadBack["Read-Back Verification + Exact-Key Reconciliation"]
        ReadBack --> ActionAudit[("research_action_log + research_action_audit")]
    end

    subgraph S5["Stage 5 · Bounded Autonomous Investigation Agent"]
        Client["API Caller (POST + Header Auth)"] --> ValidateReq["Deterministic Request Validation (HTTP 400)"]
        ValidateReq --> Agent["Tools Agent (Max 5 Iterations, Zero Write Tools)"]
        Haiku["Claude Haiku 4.5 (Lower-Cost Tier)"] -.-> Agent
        Agent <-->|"Read-Only"| Tool1["Tool 1: Search Research Corpus"]
        Agent <-->|"SSRF + Corpus Gate"| Tool2["Tool 2: Fetch Source Evidence (<= 4,000 chars)"]
        Tool1 --> Articles
        Tool2 --> Articles
        Tool2 --> W8Sources[("w8_investigation_sources")]
        Agent --> CiteVal["Deterministic Citation & Inline-URL Validator (HTTP 422)"]
        W8Sources --> CiteVal
        CiteVal --> InvAudit[("research_investigations")]
        InvAudit --> Resp["JSON + Markdown API Response (HTTP 200)"]
    end
```

---

## 2. Architecture Decision Records (ADRs)

### ADR-01: Deterministic Control Plane Around Probabilistic LLMs
* **Context:** Enterprise teams often let LLMs directly construct API payloads, assign ticket owners, pick due dates, or execute side effects. Even with strict JSON schemas, models can hallucinate facts, fabricate URLs, or drift across runs—as directly observed during Week 6 testing, where Claude inferred an unsupported business use case despite grounding instructions.
* **Decision:** Enforce a strict division of labor across every AI workflow:
  * **LLM owns:** Semantic synthesis, clustering, candidate action proposals, and read-only search query selection.
  * **Deterministic code owns:** Input validation, evidence allowlisting, exact-URL and inline-URL citation verification, SHA-256 business keys, owner mapping, priority-to-deadline calculation (`Europe/Stockholm`), protected state checks, and audit persistence.
  * **Humans own:** Final approval before any external communication (Weekly Briefing) or ticket mutation (Jira Actions).
* **Trade-Offs:** Adds workflow complexity (e.g., 97 nodes in Research-to-Action) and human review latency in exchange for deterministic accountability, auditability, and zero silent hallucinations reaching systems of record.

---

### ADR-02: Non-Retry Discipline, TOCTOU Freshness Gates & Side-Effect Reconciliation
* **Context:** External APIs (Jira Cloud, Gmail) cannot participate in atomic database transactions with workflow state stores. Blindly retrying a timed-out `POST /issue` or Gmail `send` creates duplicate tickets or duplicate executive emails; executing a mutation hours after human approval risks overwriting concurrent human edits.
* **Decision:**
  1. **Zero automatic retries on external mutations** (Jira Create/Update, Gmail Send/SendAndWait).
  2. **Pre-write uncertainty markers:** Record `send_attempted_at` *before* calling Gmail Send, and retain known `jira_issue_key` on partial due-date failures.
  3. **Post-approval TOCTOU freshness gate:** Re-read Jira immediately after approval; if `updated` timestamp or planned operation changed since preview, mark approval `stale` and abort the entire batch without writes.
  4. **Exact-key reconciliation:** Uncertain Jira creates trigger an exact `Research-Key: <sha256>` search (one match → verify; zero or multiple matches → stop for manual reconciliation, acknowledging Jira index lag).
  5. **Human-content preservation:** Updates merge only between `--- n8n MANAGED SECTION START ---` / `END` delimiters in Atlassian Document Format (ADF), preserving human-authored rich text outside the delimiters, and skip `In Progress` / `Done` issues unconditionally.
* **Trade-Offs:** Prioritizes zero duplicate or destructive writes over hands-off self-healing; uncertain failures explicitly stop for operator reconciliation.

---

### ADR-03: Tiered Model Strategy & Stage-1 Deterministic Filtering for Cost Governance
* **Context:** Calling frontier reasoning models on every raw RSS item or inside multi-iteration agent loops inflates token cost and latency without improving signal quality.
* **Decision:**
  1. **Stage-1 lexical scoring (`Research Scoring Engine`):** Versioned, profile-driven deterministic scoring (`strongest-topic-v1`) filters and ranks the corpus at zero token cost before any LLM sees an article, bounding downstream evidence payloads to at most 8 articles (2,000-char RSS summaries / 4,000-char investigation excerpts).
  2. **Model tiering by task risk:** Use higher-reasoning models (`claude-opus-4-8`) for single-shot executive synthesis and action proposals (Weeks 6–7), and a faster, lower-cost tier (`claude-haiku-4-5-20251001`, configurable via `W8_ANTHROPIC_MODEL`) with `temperature: 0.1` and `maxIterations: 5` for the multi-step Week 8 investigation agent.
* **Trade-Offs:** Lexical Stage-1 scoring can miss semantic synonyms (addressed in future enterprise stages via hybrid dense+lexical retrieval); however, it keeps scoring 100% explainable, reproducible, and free.

---

### ADR-04: Defense-in-Depth Security Boundaries for Autonomous Tool Use (Week 8)
* **Context:** Introducing an autonomous tool-calling agent creates three new attack surfaces: prompt injection embedded in fetched web pages, SSRF against internal/cloud-metadata endpoints, and fabricated citations presented as verified research.
* **Decision:**
  1. **Zero write tools:** The investigation agent has no Jira, Gmail, or arbitrary HTTP tools—only two tightly scoped sub-workflows.
  2. **Model cannot tamper with security parameters:** `published_after` and `investigation_id` are bound deterministically from the validated webhook request rather than `$fromAI()`.
  3. **Pre-request SSRF + Corpus allowlist:** Tool 2 validates HTTPS-only, rejects embedded credentials, non-443 ports, `localhost`, internal suffixes (`.local`, `.internal`, single-label hosts), and raw IPv4/IPv6/numeric literals via a pure-JS RFC-3986 parser (safe inside n8n 3.0.0's isolated Code sandbox), then verifies **exact URL membership** in `research_articles` *before* any outbound HTTP GET.
  4. **Post-generation citation gate:** Every finding, contradiction, and recommendation must reference exact `fetch_status === "ok"` URLs from `w8_investigation_sources`, and all prose fields are scanned for unretrieved inline URLs (returning `HTTP 422` on violation).
* **Trade-Offs:** The agent cannot explore arbitrary external web links outside the curated corpus, trading open-web breadth for strict enterprise egress safety and verifiable provenance.

---

### ADR-05: Treating Low-Code Orchestration Like Production Software
* **Context:** Low-code workflows often degrade into untestable, UI-edited artifacts that break silently on platform upgrades (for example, n8n's editor corrupting expression-valued custom fields in Week 7, or n8n 3.0.0's `mode: "name"` substring-matching older test tables in Week 8).
* **Decision:**
  1. Store all workflows as version-controlled JSON with deterministic API deployment scripts (`scripts/push-workflows.mjs`, `scripts/push-week8.mjs`) that enforce inactive-by-default safety, credential-ID validation (blocking raw secrets), exact table-ID resolution, and post-push verification.
  2. Run **112 zero-dependency automated unit tests** (`node --test tests/*.test.mjs`) executing the actual JavaScript Code nodes embedded in exported workflows, enforced via GitHub Actions CI.
  3. Pair unit tests with isolated live E2E harnesses (`tests/e2e/`) using throwaway Data Tables, protected Jira issue fingerprints (`SCRUM-1`, `SCRUM-2`), and explicit coverage-gap reporting.
* **Trade-Offs:** Higher upfront discipline than clicking in a UI, but enables repeatable regression testing across n8n upgrades (e.g., 2.42.3 → 3.0.0) and clean portfolio reproducibility.

---

### ADR-06: Enterprise Scale Blueprint — From Single-Operator Lab to Federated AI Platform
* **Context:** This prototype intentionally operates as a single-operator, single-writer system using n8n Data Tables (`upsert` matching is not a distributed lock, and `research_articles` reads are bounded at 500 rows).
* **Decision / Target Production Evolution:** When graduating this control-plane pattern to a multi-team enterprise AI platform (e.g., 10+ autonomous product teams in a regulated environment), preserve the exact **control-plane contracts** while replacing single-node components:

| Prototype Component (This Repo) | Known Lab Boundary | Enterprise Platform Target |
|---|---|---|
| **n8n single-writer orchestration** | No distributed lock; concurrent runs unsupported | **Temporal / Durable Execution** or event-driven queues with PostgreSQL/Redis idempotency keys & advisory locks |
| **n8n Data Tables (`upsert`)** | Latest-state store, 500-row scan limit, not append-only | **PostgreSQL + pgvector / Azure AI Search** (hybrid lexical + semantic retrieval) + immutable append-only event/audit log |
| **Direct Anthropic API calls** | Per-workflow credentials, no central token accounting | **Centralized LLM Gateway** (model routing, PII redaction, regional data residency, per-team FinOps token burn-rate & chargeback) |
| **Manual grounding review + unit fixtures** | Structural/citation checks don't prove semantic faithfulness | **Continuous LLM Evaluation Pipeline** (MLflow prompt/run tracing, golden datasets, LLM-as-a-judge faithfulness/entailment gates, regression CI) |
| **Gmail Send & Wait** | Single reviewer, no RBAC or approval SLA timeout | **Enterprise Approval Service** (Entra ID RBAC, Slack/Teams/ITSM webhooks, escalation SLAs, 4-eyes segregation of duties) |
| **Container-level HTTP egress** | Relies on app-level URL validation + host SSRF flag | **Zero-Trust Egress Proxy** (private endpoints, allowlisted DNS firewall, OpenTelemetry distributed tracing & SIEM log forwarding) |
