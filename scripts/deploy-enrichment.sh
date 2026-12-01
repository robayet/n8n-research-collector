#!/usr/bin/env bash

set +x
set -euo pipefail

if (( $# != 0 )); then
  printf 'Usage: %s\n' "$0" >&2
  exit 2
fi

if ! command -v node >/dev/null 2>&1; then
  printf 'Node.js is required to deploy the enrichment workflows.\n' >&2
  exit 1
fi

if [[ ${SOURCE_TABLE-research_articles} != research_articles || ${ENRICHMENT_TABLE-research_enrichment} != research_enrichment ]]; then
  printf 'The exported workflows require SOURCE_TABLE=research_articles and ENRICHMENT_TABLE=research_enrichment.\n' >&2
  exit 1
fi

N8N_BASE_URL="${N8N_BASE_URL:-http://localhost:5678}"
export N8N_BASE_URL

if [[ -z "${N8N_API_KEY:-}" ]]; then
  if [[ ! -t 0 ]]; then
    printf 'Set N8N_API_KEY or run this script in a terminal to enter it securely.\n' >&2
    exit 1
  fi

  printf 'n8n API key: ' >&2
  if ! IFS= read -r -s N8N_API_KEY; then
    printf '\nCould not read the n8n API key.\n' >&2
    exit 1
  fi
  printf '\n' >&2

  if [[ -z "$N8N_API_KEY" ]]; then
    printf 'The n8n API key cannot be empty.\n' >&2
    exit 1
  fi
fi
export N8N_API_KEY

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

printf 'Creating or verifying the enrichment table...\n'
node "$script_dir/create-enrichment-table.mjs" || {
  status=$?
  printf 'Table setup failed; workflows were not deployed.\n' >&2
  exit "$status"
}

printf 'Deploying the enrichment workflows...\n'
node "$script_dir/push-workflows.mjs" || {
  status=$?
  printf 'Workflow deployment failed; earlier changes may already have been applied.\n' >&2
  exit "$status"
}

printf 'Enrichment deployment completed.\n'
