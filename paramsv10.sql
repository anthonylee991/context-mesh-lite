-- ===============================================================
-- CONTEXT MESH V9: SIMPLE CONFIGURATION SCRIPT
-- ===============================================================
-- Instructions: Replace the default values below and run any line
-- Each parameter can be updated independently
-- ===============================================================

-- ============================================================
-- INGESTION PARAMETERS
-- ============================================================

SELECT public.configure_system(p_chunk_size => 500);
-- What it does: Number of characters per document chunk
-- Suggestions: 
--   Higher (800-1000) = Better context, slower processing
--   Lower (300-400) = Faster processing, more precise retrieval
--   Default (500) = Balanced performance

SELECT public.configure_system(p_chunk_overlap => 100);
-- What it does: Character overlap between adjacent chunks
-- Suggestions:
--   Higher (150-200) = Better continuity, more redundancy
--   Lower (50-75) = Less redundancy, faster processing
--   Default (100) = Balanced overlap

SELECT public.configure_system(p_graph_sample_rate => 5);
-- What it does: Extract graph relationships from every Nth chunk
-- Suggestions:
--   Higher (10-15) = Faster ingestion, sparser graph
--   Lower (1-3) = Dense graph, slower ingestion
--   Default (5) = Balanced graph density

SELECT public.configure_system(p_worker_batch_size => 5);
-- What it does: Queue items processed per worker batch
-- Suggestions:
--   Higher (10-20) = Faster bulk ingestion, higher memory
--   Lower (1-3) = Slower ingestion, lower memory
--   Default (5) = Balanced throughput

-- ============================================================
-- MODEL SELECTION
-- ============================================================

SELECT public.configure_system(p_model_router => 'gemini-2.5-flash');
-- What it does: LLM for query routing and entity extraction
-- Suggestions:
--   'gemini-2.5-flash' = Fast, cost-effective (default)
--   'gemini-2.0-flash-exp' = Experimental, free tier
--   'gemini-2.5-pro' = Most accurate, expensive

SELECT public.configure_system(p_model_reranker => 'gemini-2.5-flash-lite');
-- What it does: LLM for reranking documents by relevance
-- Suggestions:
--   'gemini-2.5-flash-lite' = Ultra-fast, cheap (default)
--   'gemini-2.5-flash' = More accurate, slightly slower
--   'gemini-2.0-flash-exp' = Free tier option

SELECT public.configure_system(p_model_sql => 'gemini-2.5-flash');
-- What it does: LLM for generating SQL queries
-- Suggestions:
--   'gemini-2.5-flash' = Good balance (default)
--   'gemini-2.5-pro' = Complex queries, better accuracy
--   'gemini-2.0-flash-exp' = Free tier option

-- ============================================================
-- SEARCH WEIGHTS (RRF Fusion)
-- ============================================================
-- Higher weight = More influence in final ranking
-- ============================================================

SELECT public.configure_system(p_rrf_weight_enrichment => 15.0);
-- What it does: Weight for composite enrichment (SQL + FK relationships)
-- Suggestions:
--   Higher (20-30) = Prioritize structured data context
--   Lower (10-12) = Balance with documents
--   Default (15.0) = Highest priority (recommended)

SELECT public.configure_system(p_rrf_weight_sql => 10.0);
-- What it does: Weight for direct SQL query results
-- Suggestions:
--   Higher (15-20) = Prioritize exact matches
--   Lower (5-8) = More exploratory results
--   Default (10.0) = Strong influence

SELECT public.configure_system(p_rrf_weight_graph => 5.0);
-- What it does: Weight for knowledge graph relationships
-- Suggestions:
--   Higher (8-12) = More relationship context
--   Lower (2-4) = Focus on direct matches
--   Default (5.0) = Moderate context

SELECT public.configure_system(p_rrf_weight_fts => 3.0);
-- What it does: Weight for full-text keyword search
-- Suggestions:
--   Higher (5-7) = Better keyword matching
--   Lower (1-2) = Favor semantic search
--   Default (3.0) = Balanced keyword influence

SELECT public.configure_system(p_rrf_weight_vector => 1.0);
-- What it does: Weight for vector similarity search
-- Suggestions:
--   Higher (2-5) = More semantic similarity
--   Lower (0.5-0.8) = Favor exact matches
--   Default (1.0) = Lowest priority (as designed)

-- ============================================================
-- SEARCH THRESHOLDS
-- ============================================================

SELECT public.configure_system(p_rerank_depth => 15);
-- What it does: Number of documents sent to LLM reranker
-- Suggestions:
--   Higher (20-30) = Better accuracy, slower, more expensive
--   Lower (5-10) = Faster, cheaper, less accurate
--   Default (15) = Good balance

SELECT public.configure_system(p_search_limit => 10);
-- What it does: Maximum results returned to user
-- Suggestions:
--   Higher (20-30) = More comprehensive results
--   Lower (5-8) = Faster response, focused results
--   Default (10) = Standard result count

-- ============================================================
-- BATCH UPDATE (Update multiple at once)
-- ============================================================

-- Example: Update all weights at once
SELECT public.configure_system(
    p_rrf_weight_enrichment => 15.0,
    p_rrf_weight_sql => 10.0,
    p_rrf_weight_graph => 5.0,
    p_rrf_weight_fts => 3.0,
    p_rrf_weight_vector => 1.0
);

-- Example: Update all models at once
SELECT public.configure_system(
    p_model_router => 'gemini-2.5-flash',
    p_model_reranker => 'gemini-2.5-flash-lite',
    p_model_sql => 'gemini-2.5-flash',
    p_model_extraction => 'gemini-2.5-flash'
);

-- ============================================================
-- VIEW CURRENT SETTINGS
-- ============================================================

SELECT jsonb_pretty(settings) FROM public.app_config WHERE id = 1;

-- ============================================================
-- RESET TO DEFAULTS
-- ============================================================

UPDATE public.app_config 
SET settings = '{
    "chunk_size": 500,
    "chunk_overlap": 100,
    "graph_sample_rate": 5,
    "worker_batch_size": 5,
    "model_router": "gemini-2.5-flash",
    "model_reranker": "gemini-2.5-flash-lite",
    "model_sql": "gemini-2.5-flash",
    "model_extraction": "gemini-2.5-flash",
    "rrf_weight_enrichment": 15.0,
    "rrf_weight_sql": 10.0,
    "rrf_weight_graph": 5.0,
    "rrf_weight_fts": 3.0,
    "rrf_weight_vector": 1.0,
    "rerank_depth": 15,
    "min_vector_score": 0.01,
    "search_limit": 10
}'::jsonb
WHERE id = 1;