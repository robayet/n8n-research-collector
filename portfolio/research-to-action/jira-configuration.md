# Jira Cloud configuration

| Setting | Value |
|---|---|
| Site | `https://your-site.atlassian.net` (placeholder) |
| Project | `SCRUM`, **Research Intelligence Lab** |
| Issue type | `Task`, discovered by name from the project's create metadata |
| Status policy | To Do category (`new`): update matching actions. In Progress (`indeterminate`) or Done (`done`): do not write. Unknown category: stop. |
| Task fields | Summary, description, labels, assignee; expose priority and due date to apply those optional policies |
| Owner | Active Jira identity behind the integration credential, confirmed assignable in `SCRUM` |
| Priorities and deadlines | High: +3 calendar days; Medium: +7; Low: +14. Execution date is computed in Europe/Stockholm. |
| Automation label | `research-action` |
| Credentials and permissions | Jira Cloud API credential with project browse, create, edit, assign and schedule permissions; restrict it to the test project where possible |

The source marker is `Research-Key: <SHA-256 of trimmed source URL>`. The markers `--- n8n MANAGED SECTION START ---` and `--- n8n MANAGED SECTION END ---` delimit only the part that the automation may replace. Human-written Jira description content outside these markers is preserved in ADF. The owner is updated only when its mapping changed and the approval is still fresh.

Native create uses REST v2 with a text description. If needed, a narrowly scoped REST v3 update sets the new issue's missing due date after verifying the other fields and confirming To Do status. A final read verifies the due date. A failed date update retains the created key and does not trigger a second create. Multiple exact matches stop for manual reconciliation.

Jira issue IDs, type IDs, priorities and assignee IDs are discovered from the receiving instance, not imported from the samples. The `SCRUM-901` and `SCRUM-902` examples are offline fixtures; they are not links to real issues.
