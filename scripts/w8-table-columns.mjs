// Column definitions for Week 8 AI Research Investigation Agent Data Tables,
// shared by the setup script, tests, and portfolio generator.

export const investigationSourcesColumns = [
  ["investigation_id", "string"],
  ["url", "string"],
  ["title", "string"],
  ["publisher", "string"],
  ["published_at", "string"],
  ["evidence_excerpt", "string"],
  ["fetch_status", "string"],
  ["fetched_at", "string"],
].map(([name, type]) => ({ name, type }));

export const researchInvestigationsColumns = [
  ["investigation_id", "string"],
  ["question", "string"],
  ["status", "string"],
  ["report_json", "string"],
  ["source_count", "number"],
  ["finding_count", "number"],
  ["created_at", "string"],
  ["completed_at", "string"],
].map(([name, type]) => ({ name, type }));
