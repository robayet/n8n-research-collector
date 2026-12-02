#!/usr/bin/env bash

set -euo pipefail

# --------------------------------------------------
# 1. Validate required configuration
# --------------------------------------------------

: "${N8N_BASE_URL:?Set N8N_BASE_URL first}"
: "${N8N_API_KEY:?Set N8N_API_KEY first}"
: "${WORKFLOW_ID:?Set WORKFLOW_ID first}"

if [[ ! "$WORKFLOW_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
  printf 'Invalid WORKFLOW_ID: must be 1-64 alphanumeric, underscore, or hyphen characters.\n' >&2
  exit 1
fi

if [[ "$N8N_BASE_URL" =~ ^http:// ]] && [[ ! "$N8N_BASE_URL" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
  printf 'Refusing to send N8N_API_KEY over plain HTTP to a non-localhost host: %s\n' "$N8N_BASE_URL" >&2
  exit 1
fi

# --------------------------------------------------
# 2. Prepare the destination
# --------------------------------------------------

OUT_DIR="workflows/api-backups"

mkdir -p "$OUT_DIR"

OUT_FILE="${OUT_DIR}/${WORKFLOW_ID}.json"

# Temporary file prevents a failed request from
# replacing an existing valid backup.
TMP_FILE="$(mktemp)"

trap 'rm -f "$TMP_FILE"' EXIT

# --------------------------------------------------
# 3. Retrieve the workflow
# --------------------------------------------------

curl \
  --fail \
  --silent \
  --show-error \
  -H "Accept: application/json" \
  -H "X-N8N-API-KEY: ${N8N_API_KEY}" \
  "${N8N_BASE_URL%/}/api/v1/workflows/${WORKFLOW_ID}" \
  > "$TMP_FILE"

# --------------------------------------------------
# 4. Validate the response structure
# --------------------------------------------------

jq -e '
  type == "object"
  and (.name | type == "string")
  and (.nodes | type == "array")
  and (.connections | type == "object")
' "$TMP_FILE" > /dev/null

# --------------------------------------------------
# 5. Write the validated backup
# --------------------------------------------------

jq . "$TMP_FILE" > "$OUT_FILE"

# --------------------------------------------------
# 6. Report the result
# --------------------------------------------------

NAME="$(jq -r '.name' "$OUT_FILE")"
NODE_COUNT="$(jq '.nodes | length' "$OUT_FILE")"

printf 'Backup successful\n'
printf 'Workflow: %s\n' "$NAME"
printf 'ID: %s\n' "$WORKFLOW_ID"
printf 'Nodes: %s\n' "$NODE_COUNT"
printf 'File: %s\n' "$OUT_FILE"
