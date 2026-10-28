# n8n Research Agent

## Purpose

Collect technical articles from RSS sources and store
normalized records for research and analysis.

## Workflow

- [Enterprise Technology Research Collector - V1.json](Enterprise%20Technology%20Research%20Collector%20-%20V1.json)
- [Enterprise Technology Research Collector - V2 Code.json](workflows/Enterprise%20Technology%20Research%20Collector%20-%20V2%20Code.json)

## Workflow Editing Process

1. **Export a valid scaffold.** In n8n, create and save a minimal workflow with a Manual Trigger connected to a Code node, then use **Download** to export it as JSON. Keep the unmodified export as the baseline, as in [labs/json-lab-v1.json](labs/json-lab-v1.json).
2. **Modify the JSON programmatically.** Parse the exported file, update the desired node parameters, and write a separate output file so the baseline stays intact. For example, the lab's Code node was changed to return `message: "version 2"` and `marker: "edited-in-json"` in [labs/json-lab-v2.json](labs/json-lab-v2.json).
3. **Validate the JSON.** Parse the generated file before importing it:

   ```sh
   node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); console.log("Valid JSON")' "labs/json-lab-v2.json"
   ```

   This checks JSON syntax; n8n still needs to validate node settings and connections during import.
4. **Compare versions.** Review the baseline-to-edited change as a unified diff:

   ```sh
   diff -u "labs/json-lab-v1.json" "labs/json-lab-v2.json"
   ```

   Confirm the intended node changes and that unrelated workflow structure remains unchanged.
5. **Import and execute.** In n8n, choose **Import from File**, select `labs/json-lab-v2.json`, and run **Execute workflow**. Confirm that the Code node outputs `message: "version 2"` and `marker: "edited-in-json"`. For a collector change, execute the imported V2 workflow independently and inspect its execution result before activating it.

## Automated Workflow Backup

The `scripts/backup-workflow.sh` script retrieves a workflow from a running n8n instance through its public API and saves a validated JSON backup.

### Prerequisites

- A running n8n instance with API access enabled
- An n8n API key
- `curl` and `jq`

### Configuration

Set these environment variables before running the script:

- `N8N_BASE_URL`: the base URL of the n8n instance
- `N8N_API_KEY`: an API key with permission to read the workflow
- `WORKFLOW_ID`: the ID of the workflow to back up

Keep the API key out of source control.

### Execution

Run the script from the repository root:

```sh
./scripts/backup-workflow.sh
```

The script requests `/api/v1/workflows/{WORKFLOW_ID}`, validates that the response is an object containing a string `name`, an array `nodes`, and an object `connections`, then writes formatted JSON to `workflows/api-backups/{WORKFLOW_ID}.json`.

## Data fields

- url
- title
- source
- published_at
- summary
- categories
- collected_at
- last_seen_at
- author

## Development principles

- Preserve the original workflow.
- Make experimental changes in separate copies.
- Validate JSON before importing.
- Review every change before committing.
- Test modified workflows independently.
- Never commit secrets.

## Current status

RSS collection, URL-based deduplication and timestamp
handling have been tested.
