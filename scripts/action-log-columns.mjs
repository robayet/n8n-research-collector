export const actionLogColumns = [
  "action_key", "source_url", "action_title", "operation", "action_status",
  "jira_issue_key", "jira_issue_url", "owner_account_id", "owner_mapping_account_id",
  "priority", "due_date", "approval_status", "execution_id", "created_at",
  "updated_at", "last_error",
].map(name => ({ name, type: "string" }));
