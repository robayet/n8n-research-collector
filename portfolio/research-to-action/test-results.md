# Test results

**Local focused suites:** 54 tests passed, zero failed, exit 0. See the [captured test summary](media/tests.png).

```sh
node --test tests/research-to-action.test.mjs tests/deploy-enrichment.test.mjs
```

The offline replay exercises the exported 97-node workflow's evidence selection, prompt-response parsing, source validation, planning, preview, result verification and audit row formatting. An unknown source was rejected, both synthetic issues passed final verification, and planning the same sources again selected updates instead of creates. Service responses in the offline demo are fixtures; no data was written outside the repo.

**Consolidated live Jira & Gmail validation (2026-11-20):** **14 PASS, 1 PARTIAL, 0 FAIL, 0 BLOCKED, 0 NOT RUN** across isolated live SCRUM fixtures and real n8n Data Tables.
- Live Jira creation, owner assignment, priority, due-date PUT + read-back, idempotent rerun, To Do ADF-preserving update, In Progress/Done protection, invalid-source rejection, duplicate conflict stop, stale post-preview approval blocking, and independent audit read-back all passed.
- **Real Gmail rejection** passed live (execution `360`: `approved=false`, zero Jira mutations, `REJECTED` persisted).
- **Scoped coverage gaps (explicit):** Approval decisions other than Gmail rejection used simulated approval callbacks; Scenario 14 (`API timeout handling`) used injected post-commit response loss rather than a socket-level timeout and remains `PARTIAL`.

| # | Scenario | Consolidated live result | Verification scope |
|---|---|---|---|
| 1 | Project connectivity | **PASS** | live Jira REST |
| 2 | Issue retrieval | **PASS** | live Jira GET only |
| 3 | New issue creation | **PASS** | live Jira and n8n audit, simulated approval |
| 4 | Owner assignment | **PASS** | live Jira read-back |
| 5 | Due date and priority | **PASS** | live Jira due-date PUT and read-back |
| 6 | Idempotent rerun | **PASS** | live Jira, same approved synthetic source |
| 7 | Existing To Do issue | **PASS** | live Jira, before-and-after ADF comparison |
| 8 | In Progress protection | **PASS** | live Jira and action log |
| 9 | Done protection | **PASS** | live Jira and action log |
| 10 | Gmail rejection | **PASS** | live Gmail Send and Wait, real rejection callback, live Jira and n8n audit |
| 11 | Invalid research source | **PASS** | live workflow validation and Jira exact-key search |
| 12 | Duplicate conflict | **PASS** | live Jira exact-key conflict and read-back |
| 13 | Stale approval | **PASS** | live Jira and n8n audit tables; simulated approval |
| 14 | API timeout handling | **PARTIAL** | live Jira with injected post-commit response loss; not a socket timeout |
| 15 | Audit verification | **PASS** | independent live n8n Data Table, execution, and Jira read-back across both validation scopes |
