/**
 * @singularity/rag - PageIndex-style RAG for session supervision
 *
 * Hierarchical session tree (Phase > Topic > Action) built incrementally
 * with LLM-guided context retrieval. No vector embeddings needed.
 */

export { SessionIndexBuilder } from './builder';
export { ContextRetriever } from './retriever';
export type { IndexBuildResult, TurnBatch } from './types';
export type { IndexNode, SessionIndex, RetrievedContext } from './types';
