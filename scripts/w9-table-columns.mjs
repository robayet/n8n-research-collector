// Column definitions for Week 9 persistent research knowledge chunks and embeddings.
export const knowledgeChunksColumns = [
  ["chunk_id", "string"],
  ["article_url", "string"],
  ["article_title", "string"],
  ["source", "string"],
  ["published_at", "string"],
  ["categories", "string"],
  ["chunk_index", "number"],
  ["chunk_text", "string"],
  ["content_hash", "string"],
  ["embedding", "string"],
  ["embedding_model", "string"],
  ["embedding_dimensions", "number"],
  ["embedding_status", "string"],
  ["last_error", "string"],
  ["created_at", "string"],
  ["updated_at", "string"],
].map(([name, type]) => ({ name, type }));
