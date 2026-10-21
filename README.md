# n8n Research Agent

## Purpose

Collect technical articles from RSS sources and store
normalized records for research and analysis.

## Workflow

- workflows/research-collector.json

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
