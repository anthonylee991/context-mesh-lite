import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type"
};
// --- CONFIG LOADER ---
async function getConfig(supabase) {
  const { data } = await supabase.from('app_config').select('settings').single();
  return {
    model_router: "gemini-2.5-flash",
    model_reranker: "gemini-2.5-flash-lite",
    model_sql: "gemini-2.5-flash",
    rrf_weight_enrichment: 15.0,
    rrf_weight_sql: 10.0,
    rrf_weight_graph: 2.0,
    rrf_weight_fts: 4.0,
    rrf_weight_vector: 2.5,
    rerank_depth: 15,
    min_vector_score: 0.01,
    ...data && data.settings || {}
  };
}
// --- V8: DYNAMIC SCHEMA LOADER ---
async function getAvailableSchemas(supabase) {
  const { data, error } = await supabase.from('structured_table').select('table_name, description, schema_def, column_semantics').gt('row_count', 0);
  if (error || !data || data.length === 0) {
    return "No structured data available.";
  }
  return data.map((t)=>{
    const cols = Object.keys(t.schema_def || {}).join(', ');
    const desc = t.description || 'No description';
    return `- ${t.table_name}: ${desc}\n  Columns: ${cols}`;
  }).join('\n');
}
// --- V9: COMPOSITE ENRICHMENT ---
async function enrichQueryContext(query, supabase, log) {
  console.log("[V9] Detecting entities in query...");
  const { data: detected, error: detectError } = await supabase.rpc('detect_query_entities', {
    p_query: query
  });
  if (detectError || !detected || detected.length === 0) {
    log("ENTITY_DETECTION", {
      found: false
    });
    return [];
  }
  log("ENTITY_DETECTION", {
    found: true,
    entities: detected
  });
  const enrichments = [];
  for (const entity of detected){
    console.log(`[V9] Enriching ${entity.entity_type}: ${entity.key_value}`);
    const { data: enriched, error: enrichError } = await supabase.rpc('enrich_query_context', {
      p_primary_table: entity.table_name,
      p_primary_key: entity.key_column,
      p_primary_value: entity.key_value
    });
    if (enrichError) {
      log("ENRICHMENT_ERROR", {
        entity,
        error: enrichError
      });
      continue;
    }
    if (enriched && enriched.length > 0) {
      enrichments.push(...enriched.map((e)=>({
          ...e,
          _source: `enrichment (${e.enrichment_type})`,
          content: `[${e.enrichment_type.toUpperCase()}] ${e.table_name}: ${JSON.stringify(e.row_data)}`
        })));
    }
  }
  log("ENRICHMENT_RESULTS", {
    count: enrichments.length
  });
  return enrichments;
}
// --- GEMINI LLM RERANKER (FROM OLD SYSTEM) ---
async function rerankWithGemini(query, docs, apiKey, model, depth) {
  if (!docs || docs.length === 0) return [];
  const candidates = docs.slice(0, depth);
  const docList = candidates.map((d)=>({
      id: d.chunk_id,
      text: (d.content || "").substring(0, 350)
    }));
  const prompt = `Role: Relevance Filter.
  Task: Evaluate if chunks are RELEVANT to the User Query.

  User Query: "${query}"

  KEEP RULES:
  ✅ KEEP if chunk directly answers the query
  ✅ KEEP if chunk provides important context (definitions, procedures, policies)
  ✅ KEEP if chunk mentions key entities from the query (names, IDs, locations)
  ✅ KEEP if unsure - err on the side of inclusion

  DISCARD RULES:
  ❌ ONLY discard if completely unrelated (different topic entirely)
  ❌ Discard "Table of Contents", "Index", or navigation elements
  ❌ Discard if chunk is just metadata without substance

  EXAMPLES:
  - Query: "return policy" → KEEP: "Customer Support: returns processing", "30-day return window", "refund procedures"
  - Query: "Order O00062" → KEEP: order details, customer info, warehouse data, shipping info
  - Query: "Who founded company?" → KEEP: company history, founder bio, origin story

  Return JSON: { "kept_ids": [list of chunk IDs to keep] }

  Docs: ${JSON.stringify(docList)}`;
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: prompt
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: "application/json"
        }
      })
    });
    const data = await response.json();
    const text = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text || "{}";
    const result = JSON.parse(text);
    if (result.kept_ids && Array.isArray(result.kept_ids)) {
      const keptDocs = [];
      result.kept_ids.forEach((id)=>{
        const doc = docs.find((d)=>d.chunk_id === id);
        if (doc) keptDocs.push(doc);
      });
      // Safety net: If LLM discards everything, return top 1
      if (keptDocs.length === 0 && docs.length > 0) {
        return [
          docs[0]
        ];
      }
      const MIN_KEPT = 10;
      if (keptDocs.length < MIN_KEPT && docs.length >= MIN_KEPT) {
        console.log(`[Rerank] Only kept ${keptDocs.length}, adding top ${MIN_KEPT - keptDocs.length} from original set`);
        const keptIds = new Set(keptDocs.map((d)=>d.chunk_id));
        const remaining = docs.filter((d)=>!keptIds.has(d.chunk_id));
        const toAdd = remaining.slice(0, MIN_KEPT - keptDocs.length);
        return [
          ...keptDocs,
          ...toAdd
        ];
      }
      return keptDocs;
    }
    return candidates;
  } catch (e) {
    console.error("[Rerank] Error:", e);
    return candidates;
  }
}
// --- V10: GRAPH RELEVANCE FILTER ---
function filterGraphByRelevance(graphEdges, query) {
  if (!graphEdges || graphEdges.length === 0) return [];
  const queryLower = query.toLowerCase();
  const queryWords = queryLower.split(/\s+/).filter((w)=>w.length > 2);
  const priorityRelations = [
    'REPORTS_TO',
    'MANAGES',
    'PLACED_BY',
    'FULFILLED_FROM',
    'SHIPPED_BY',
    'ASSIGNED_TO',
    'WORKS_WITH'
  ];
  const relevantEdges = [];
  for (const edge of graphEdges){
    const edgeText = `${edge.subject || ''} ${edge.action || ''} ${edge.object || ''}`.toLowerCase();
    // Calculate keyword overlap
    const matchedWords = queryWords.filter((w)=>edgeText.includes(w));
    const overlapRatio = matchedWords.length / queryWords.length;
    // Check for exact phrase matches (e.g., "customer onboarding" as a phrase)
    const hasPhraseMatch = queryWords.some((word, idx)=>{
      if (idx < queryWords.length - 1) {
        const phrase = `${word} ${queryWords[idx + 1]}`;
        return edgeText.includes(phrase);
      }
      return false;
    });
    // Keep if:
    // 1. High keyword overlap (>40% of query words present in edge)
    // 2. OR at least 2 keywords match
    // 3. OR exact phrase match found
    // 4. OR it's a high-priority relationship type
    if (overlapRatio > 0.4 || matchedWords.length >= 2 || hasPhraseMatch || priorityRelations.includes(edge.action)) {
      relevantEdges.push(edge);
    }
  }
  console.log(`[Graph Filter] ${graphEdges.length} → ${relevantEdges.length} relevant edges`);
  return relevantEdges;
}
// --- RRF FUSION (SIMPLIFIED) ---
async function performRRFFusion(rerankedDocs, graphResults, sqlResults, config) {
  const K = 60;
  const scores = {};
  const addScore = (item, rank, weight, type)=>{
    let key = item.chunk_id ? `chunk_${item.chunk_id}` : `sql_${JSON.stringify(item.row_data)}`;
    if (!scores[key]) {
      scores[key] = {
        item: {
          ...item,
          _source: type
        },
        score: 0
      };
    }
    scores[key].score += 1.0 / (K + rank) * weight;
    if (!scores[key].item._source.includes(type)) {
      scores[key].item._source += `, ${type}`;
    }
  };
  // Apply weights
  rerankedDocs.forEach((item, idx)=>addScore(item, idx, config.rrf_weight_vector, 'vector/fts'));
  if (graphResults) graphResults.forEach((item, idx)=>addScore(item, idx, config.rrf_weight_graph, 'graph'));
  if (sqlResults) sqlResults.forEach((item, idx)=>addScore(item, idx, config.rrf_weight_sql, 'structured'));
  // Convert to array & sort
  let results = Object.values(scores).sort((a, b)=>b.score - a.score);
  // ✅ NO CUTOFF - Let ranking + limit handle quality
  // Reranking already filtered noise, cutoff was too aggressive
  console.log(`[RRF_FUSION] Total results: ${results.length}`);
  return results.map((s)=>s.item);
}
// --- V10: STRICTER ROUTER PROMPT (LINE ~238) ---
function buildRouterPrompt(schemas, query) {
  return `You are the Context Mesh Router.
User Query: "${query}"

Available Tables:
${schemas}

DECISION PROTOCOL:

1. **ENTITY EXTRACTION** - Extract ONLY specific identifiers and proper names:

   âœ… ALWAYS EXTRACT (ID Patterns):
   - Order IDs: O00001, O00062, O\\d{5}
   - Customer IDs: CU006, CU008, CU\\d{3}
   - Employee IDs: E001, E002, E\\d{3}
   - Warehouse IDs: WH001, WH002, WH\\d{3}
   - Carrier IDs: CR001, CR005, CR\\d{3}
   
   âœ… ALWAYS EXTRACT (Proper Names):
   - Full person names: "Nicholas Cooper", "Sarah Brooks", "Emily Chen"
   - Company names: "CommerceFlow Solutions", "Brand 06"
   - Specific location names: "California", "Texas", "New Jersey"
   
   âŒ NEVER EXTRACT:
   - Action verbs: list, show, get, find, tell, display, give, provide
   - Question words: what, who, where, when, how, why, which
   - Generic nouns: employees, customers, orders, warehouses, people, items
   - Plural table names: customers, orders, employees (these trigger SQL, not graph)
   - Departments: Operations, Sales, Marketing (these are WHERE clauses, not entities)
   - Roles/titles: manager, CEO, analyst (these are WHERE clauses, not entities)
   - Determiners: the, a, an, this, that, these, those
   - Prepositions: in, at, from, to, with, by
   - Status words: active, inactive, pending, shipped
   
   âš ï¸ CRITICAL VALIDATION:
   - If word appears in common English dictionary → NOT an entity
   - If word is lowercase in query → NOT an entity (unless it's an ID)
   - If word describes a category/group → NOT an entity
   - If word is a verb in any tense → NOT an entity

   EXAMPLES:
   Query: "List orders placed this year"
   ❌ BAD: entities: ["list", "orders", "placed", "year"]
   âœ… GOOD: entities: []
   Reason: All are generic terms, no specific identifiers
   
   Query: "Show me order O00062"
   ❌ BAD: entities: ["show", "me", "order", "O00062"]
   âœ… GOOD: entities: ["O00062"]
   Reason: Only O00062 is a specific identifier
   
   Query: "Who does Sarah Brooks report to?"
   ❌ BAD: entities: ["who", "Sarah", "Brooks", "report", "to"]
   âœ… GOOD: entities: ["Sarah Brooks"]
   Reason: Full name is proper noun, rest are grammar/verbs
   
   Query: "List employees in Operations department"
   ❌ BAD: entities: ["employees", "Operations", "department"]
   âœ… GOOD: entities: []
   Reason: All are generic category terms, no specific names
   
   Query: "Show orders for Brand 06"
   ❌ BAD: entities: ["show", "orders", "Brand", "06"]
   âœ… GOOD: entities: ["Brand 06"]
   Reason: "Brand 06" is a specific customer name
   
   Query: "Which carrier shipped order O00123?"
   ❌ BAD: entities: ["which", "carrier", "shipped", "order", "O00123"]
   âœ… GOOD: entities: ["O00123"]
   Reason: Only O00123 is a specific identifier

2. **SQL TABLE DETECTION**:
   - Use sql_tables for: counts, sums, averages, lists, filters
   - Keywords: "how many", "total", "average", "list", "show all"
   
3. **KEYWORD EXTRACTION** (for FTS):
   - Extract nouns ONLY (no verbs, no determiners)
   - Max 3-5 keywords
   - Focus on domain-specific terms

VALIDATION CHECKLIST (before returning entities):
1. Is it an ID pattern (letters + numbers)? → YES = keep, NO = next check
2. Is it a capitalized proper name (2+ words)? → YES = keep, NO = next check  
3. Is it a common English word? → YES = REMOVE, NO = keep
4. Is it a verb (ends in -ing, -ed, -s)? → YES = REMOVE, NO = keep
5. Is it a plural noun (employees, orders)? → YES = REMOVE, NO = keep

DEFAULT BEHAVIOR:
- When in doubt → DO NOT extract as entity
- Empty entities array is CORRECT for most queries
- Entities should be rare (only 20-30% of queries have them)

Output JSON: { "sql_tables": [], "entities": [], "keywords": [] }`;
}
// --- V10: ENTITY VALIDATION FILTER (ADD AFTER buildRouterPrompt) ---
function validateRouterEntities(entities, query) {
  if (!entities || entities.length === 0) return [];
  const validated = [];
  const queryLower = query.toLowerCase();
  // Common English verbs and nouns to reject
  const REJECT_PATTERNS = {
    // Action verbs
    verbs: new Set([
      'list',
      'show',
      'get',
      'find',
      'tell',
      'display',
      'give',
      'provide',
      'placed',
      'hired',
      'shipped',
      'ordered',
      'delivered',
      'returned',
      'create',
      'update',
      'delete',
      'search',
      'filter',
      'sort'
    ]),
    // Question words
    questions: new Set([
      'what',
      'who',
      'where',
      'when',
      'why',
      'how',
      'which',
      'whose'
    ]),
    // Generic nouns (plural forms)
    plurals: new Set([
      'employees',
      'customers',
      'orders',
      'warehouses',
      'carriers',
      'products',
      'items',
      'people',
      'users',
      'companies',
      'brands'
    ]),
    // Generic nouns (singular forms)
    singulars: new Set([
      'employee',
      'customer',
      'order',
      'warehouse',
      'carrier',
      'product',
      'item',
      'person',
      'user',
      'company',
      'brand',
      'manager',
      'analyst',
      'director',
      'supervisor',
      'coordinator'
    ]),
    // Departments and categories
    departments: new Set([
      'operations',
      'sales',
      'marketing',
      'finance',
      'logistics',
      'hr',
      'it',
      'support',
      'management',
      'administration'
    ]),
    // Status and descriptors
    descriptors: new Set([
      'active',
      'inactive',
      'pending',
      'shipped',
      'delivered',
      'returned',
      'new',
      'old',
      'current',
      'previous',
      'next',
      'last',
      'first'
    ])
  };
  for (const entity of entities){
    const entityLower = entity.toLowerCase().trim();
    // Rule 1: Reject if empty or too short
    if (!entityLower || entityLower.length < 2) {
      console.log(`[Router Validation] REJECTED (too short): "${entity}"`);
      continue;
    }
    // Rule 2: Keep if matches ID pattern (letters + numbers)
    // O00062, CU006, E001, WH003, CR005
    if (entity.match(/^[A-Z]{1,3}\d{3,5}$/)) {
      console.log(`[Router Validation] ACCEPTED (ID pattern): "${entity}"`);
      validated.push(entity);
      continue;
    }
    // Rule 3: Keep if proper name (2+ capitalized words)
    // "Nicholas Cooper", "Sarah Brooks", "Brand 06"
    if (entity.match(/^[A-Z][a-z]+(\s+[A-Z0-9][a-z0-9]*)+$/)) {
      console.log(`[Router Validation] ACCEPTED (proper name): "${entity}"`);
      validated.push(entity);
      continue;
    }
    // Rule 4: Keep if single capitalized word (potential company/location name)
    // "CommerceFlow", "California", "Texas"
    if (entity.match(/^[A-Z][a-z]{2,}$/) && entityLower.length > 4) {
      // But reject if it's a known category word
      if (REJECT_PATTERNS.departments.has(entityLower) || REJECT_PATTERNS.singulars.has(entityLower) || REJECT_PATTERNS.descriptors.has(entityLower)) {
        console.log(`[Router Validation] REJECTED (category word): "${entity}"`);
        continue;
      }
      console.log(`[Router Validation] ACCEPTED (capitalized term): "${entity}"`);
      validated.push(entity);
      continue;
    }
    // Rule 5: Reject if it's a known verb
    if (REJECT_PATTERNS.verbs.has(entityLower)) {
      console.log(`[Router Validation] REJECTED (verb): "${entity}"`);
      continue;
    }
    // Rule 6: Reject if it's a question word
    if (REJECT_PATTERNS.questions.has(entityLower)) {
      console.log(`[Router Validation] REJECTED (question word): "${entity}"`);
      continue;
    }
    // Rule 7: Reject if it's a plural generic noun
    if (REJECT_PATTERNS.plurals.has(entityLower)) {
      console.log(`[Router Validation] REJECTED (plural noun): "${entity}"`);
      continue;
    }
    // Rule 8: Reject if it's a singular generic noun
    if (REJECT_PATTERNS.singulars.has(entityLower)) {
      console.log(`[Router Validation] REJECTED (singular noun): "${entity}"`);
      continue;
    }
    // Rule 9: Reject if it's a department/category
    if (REJECT_PATTERNS.departments.has(entityLower)) {
      console.log(`[Router Validation] REJECTED (department): "${entity}"`);
      continue;
    }
    // Rule 10: Reject if it's a status/descriptor
    if (REJECT_PATTERNS.descriptors.has(entityLower)) {
      console.log(`[Router Validation] REJECTED (descriptor): "${entity}"`);
      continue;
    }
    // Rule 11: Reject if word appears as-is in query (likely a query word)
    // Exception: proper nouns (capitalized in both)
    if (queryLower.includes(entityLower) && entity === entityLower) {
      console.log(`[Router Validation] REJECTED (uncapitalized query word): "${entity}"`);
      continue;
    }
    // If we got here, it passed all checks - keep it with warning
    console.log(`[Router Validation] ACCEPTED (passed all checks): "${entity}"`);
    validated.push(entity);
  }
  console.log(`[Router Validation] Final: ${entities.length} → ${validated.length}`);
  return validated;
}
// --- HELPERS ---
async function callGemini(prompt, apiKey, model = "gemini-2.5-flash") {
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: prompt
              }
            ]
          }
        ]
      })
    });
    const data = await response.json();
    if (!data.candidates) return {};
    const txt = data.candidates[0].content.parts[0].text;
    return JSON.parse(txt.replace(/```json/g, "").replace(/```/g, "").trim());
  } catch (e) {
    console.error("Gemini error:", e);
    return {};
  }
}
async function getEmbedding(text, apiKey) {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${apiKey}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: "models/gemini-embedding-001",
      content: {
        parts: [
          {
            text
          }
        ]
      },
      outputDimensionality: 768
    })
  });
  const data = await response.json();
  return data.embedding && data.embedding.values || [];
}
function extractFastKeywords(query) {
  const stopWords = new Set([
    'the',
    'and',
    'for',
    'with',
    'that',
    'this',
    'what',
    'where',
    'when',
    'who',
    'how',
    'show',
    'list',
    'tell'
  ]);
  return query.replace(/[^\w\s]/g, '').split(/\s+/).filter((w)=>w.length > 3 && !stopWords.has(w.toLowerCase()));
}
// --- MAIN HANDLER ---
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: CORS
    });
  }
  // NEW: toggle debug output from request body
  let debugEnabled = false;
  let debugInfo = {
    logs: []
  };
  const log = (msg, data)=>{
    if (!debugEnabled) return; // no-op when debug is off
    debugInfo.logs.push({
      msg,
      data
    });
  };
  let resultLimit = 20;
  try {
    const body = await req.json();
    const query = body.query;
    // You can make this stricter/looser if you want
    debugEnabled = body.debug === true;
    if (body.limit) resultLimit = body.limit;
    const env = Deno.env.toObject();
    const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    const config = await getConfig(supabase);
    // V8: DYNAMIC SCHEMA LOADING
    console.log("[V8] Loading available schemas...");
    const schemas = await getAvailableSchemas(supabase);
    log("AVAILABLE_SCHEMAS", schemas);
    // V9: COMPOSITE ENRICHMENT
    const enrichmentPromise = enrichQueryContext(query, supabase, log);
    // ROUTER
    const routerPrompt = buildRouterPrompt(schemas, query);
    const embeddingPromise = getEmbedding(query, env.GOOGLE_API_KEY);
    const routerPromise = callGemini(routerPrompt, env.GOOGLE_API_KEY, config.model_router);
    const fastKeywords = extractFastKeywords(query);
    const [embedding, routerRes, enrichedData] = await Promise.all([
      embeddingPromise,
      routerPromise,
      enrichmentPromise
    ]);
    // ✅ V10: VALIDATE ROUTER ENTITIES
    const originalEntities = routerRes.entities || [];
    const validatedEntities = validateRouterEntities(originalEntities, query);
    // Update router response with validated entities
    routerRes.entities = validatedEntities;
    debugInfo.router = {
      ...routerRes,
      entity_validation: {
        before: originalEntities,
        after: validatedEntities,
        rejected: originalEntities.filter((e)=>!validatedEntities.includes(e))
      }
    };
    log("ROUTER_DECISION", debugInfo.router);
    // ✅ MERGE: Combine entity detection + router entities
    const allEntities = [];
    // Add entities from detection (O00062, CU006, etc.)
    if (enrichedData && enrichedData.length > 0) {
      // Entity detection already found these
      const detectedIds = enrichedData.filter((e)=>e.enrichment_type === 'primary').map((e)=>e.row_data.order_id || e.row_data.customer_id || e.row_data.employee_id).filter(Boolean);
      allEntities.push(...detectedIds);
    }
    // Add entities from router (person names, roles, etc.)
    if (routerRes.entities && routerRes.entities.length > 0) {
      allEntities.push(...routerRes.entities);
    }
    // Add keywords as fallback (for queries like "employees in warehouse")
    if (allEntities.length === 0 && routerRes.keywords && routerRes.keywords.length > 0) {
      allEntities.push(...routerRes.keywords.slice(0, 3)); // Top 3 keywords
    }
    log("MERGED_ENTITIES", {
      count: allEntities.length,
      entities: allEntities
    });
    // ✅ ENTITY VALIDATION: Filter out generic terms
    const specificEntities = allEntities.filter((entity)=>{
      const entityLower = entity.toLowerCase().trim();
      // 1. Keep if matches ID pattern (O00062, CU006, E001, WH001, CR001)
      if (entity.match(/^[A-Z]{1,3}\d{3,5}$/)) {
        return true;
      }
      // 2. Keep if proper name (has space + capitalized words)
      // "Sarah Brooks", "Nicholas Cooper", "Brand 06"
      if (entity.match(/^[A-Z][a-z]+(\s+[A-Z][a-z0-9]+)+$/)) {
        return true;
      }
      // 3. Reject if generic table name
      const genericTableNames = [
        'employee',
        'employees',
        'customer',
        'customers',
        'order',
        'orders',
        'warehouse',
        'warehouses',
        'carrier',
        'carriers',
        'product',
        'products',
        'item',
        'items',
        'user',
        'users'
      ];
      if (genericTableNames.includes(entityLower)) {
        return false;
      }
      // 4. Reject if generic concept
      const genericConcepts = [
        'process',
        'procedure',
        'system',
        'policy',
        'onboarding',
        'training',
        'support',
        'service',
        'department',
        'role',
        'location',
        'region',
        'manager',
        'staff',
        'team',
        'people'
      ];
      if (genericConcepts.includes(entityLower)) {
        return false;
      }
      // 5. Keep if single capitalized word (might be company name)
      // "CommerceFlow", "California", "Texas"
      if (entity.match(/^[A-Z][a-z]+$/) && entity.length > 3) {
        return true;
      }
      // 6. Default: reject
      return false;
    });
    log("ENTITY_VALIDATION", {
      before: allEntities,
      after: specificEntities,
      filtered_out: allEntities.filter((e)=>!specificEntities.includes(e)),
      count_before: allEntities.length,
      count_after: specificEntities.length
    });
    const searchTasks = [];
    // TASK A: VECTOR
    if (embedding && embedding.length > 0) {
      searchTasks.push(supabase.rpc('search_vector', {
        p_embedding: embedding,
        p_limit: 20,
        p_threshold: config.min_vector_score
      }));
    } else {
      searchTasks.push(Promise.resolve([]));
    }
    // TASK B: FTS
    const ftsQuery = routerRes.keywords && routerRes.keywords.length > 0 ? routerRes.keywords.join(' ') : query;
    console.log(`[V8] FTS search for: "${ftsQuery}"`);
    searchTasks.push(supabase.rpc('search_fulltext', {
      p_query: ftsQuery,
      p_limit: 20
    }));
    // TASK C: GRAPH (Entity Neighborhood)
    if (specificEntities.length > 0) {
      searchTasks.push((async ()=>{
        console.log(`[V8] Searching graph for entities:`, allEntities);
        const { data, error } = await supabase.rpc('get_graph_neighborhood', {
          p_entity_names: specificEntities
        });
        log("GRAPH_RAW", {
          count: data && data.length || 0,
          sample: data && data[0],
          error: error && error.message
        });
        if (error) {
          log("GRAPH_ERROR", error);
          return [];
        }
        // ✅ FILTER OUT GARBAGE EDGES
        const cleanEdges = (data || []).filter((r)=>{
          // Remove self-referential edges (subject == object)
          if (r.subject && r.object && r.subject === r.object) {
            console.log(`[GRAPH_FILTER] Removed self-referential: ${r.subject} ${r.action} ${r.object}`);
            return false;
          }
          // Remove edges with "Inferred from carrier_id" context (low quality)
          if (r.context && r.context.context && r.context.context.includes('Inferred from carrier_id')) {
            console.log(`[GRAPH_FILTER] Removed low-quality inferred edge: ${r.subject} ${r.action} ${r.object}`);
            return false;
          }
          return true;
        });
        log("GRAPH_FILTERED", {
          before: data && data.length || 0,
          after: cleanEdges.length,
          removed: (data && data.length || 0) - cleanEdges.length
        });
        return cleanEdges.map((r)=>({
            ...r,
            _source: `graph (${r.action})`,
            content: `[GRAPH] ${r.subject} ${r.action} ${r.object || ''}. Context: ${r.context && r.context.context || ''}`
          }));
      })());
    } else {
      searchTasks.push(Promise.resolve([]));
    }
    // TASK D: SQL
    let sqlEntityNames = []; // Track entity names for graph (generic)
    let sqlEntityType = ''; // Track what type of entities
    if (routerRes.sql_tables && routerRes.sql_tables.length > 0) {
      searchTasks.push((async ()=>{
        const targetTable = routerRes.sql_tables[0];
        console.log(`[V8] Peeking at table: ${targetTable}`);
        const allTableNames = [
          targetTable,
          ...routerRes.sql_tables.filter((t)=>t !== targetTable)
        ];
        const allContexts = await Promise.all(allTableNames.map((tableName)=>supabase.rpc('get_table_context', {
            p_table_name: tableName
          })));
        const context = allContexts[0].data; // Primary table
        const relatedSchemas = allContexts.slice(1).map((c)=>c.data).filter(Boolean);
        if (!context || context.error) {
          log("PEEK_ERROR", context?.error || "Failed to fetch table context");
          return [];
        }
        log("TABLE_CONTEXT", context);
        const sqlPrompt = `PostgreSQL Query Generator

        Query: "${query}"

        PRIMARY TABLE: ${context.table}
        Schema: ${context.schema}
        ${context.description ? `Purpose: ${context.description}` : ''}

        ${relatedSchemas.length > 0 ? `
        RELATED TABLES:
        ${relatedSchemas.map((s)=>`${s.table}: ${s.schema}`).join('\n')}
        ` : ''}

        ${context.related_tables && context.related_tables.length > 0 ? `
        JOINS (copy exact syntax):
        ${context.related_tables.map((rt)=>`${rt.join_on}`).join('\n')}
        ` : ''}

        🚨 MANDATORY RULES:

        1. DATE CONVERSION (start_date, order_date are Excel serials):
          ✅ CORRECT: WHERE EXTRACT(YEAR FROM (DATE '1899-12-30' + start_date::int)) = 2022
          ❌ WRONG: WHERE LEFT(start_date::text, 4) = '2022'
          ❌ WRONG: WHERE TO_TIMESTAMP(order_date) >= '2024-01-01'
          ❌ WRONG: WHERE start_date < 2015

        2. TYPE CASTING (all aggregates):
          - SUM(col::numeric)::double precision
          - AVG(col::numeric)::double precision  
          - COUNT(*)::double precision
          - MIN/MAX(col::numeric)::double precision

        3. EXACT COLUMN NAMES (from schemas above):
          - order_status, warehouse_id, order_value_usd
          - NOT: status, id, value

        4. LIST QUERIES (contains "list", "show", "find", "display"):
          ✅ CORRECT: SELECT name, role, department, location, email, employee_id FROM...
          ❌ WRONG: SELECT name FROM...
          - Return ALL identifying + descriptive columns
          - For employees: name, role, department, location, email, employee_id
          - For customers: customer_id, customer_name, status, industry, location
          - For orders: order_id, customer_name, order_status, order_value_usd, order_date

        5. INCLUDE FILTER COLUMNS (CRITICAL):
          If query filters by a column, you MUST include it (or computed version) in SELECT.
          
          ✅ CORRECT Examples:
          Query: "employees who started before 2015"
          SELECT name, role, department, location, email, employee_id,
                 EXTRACT(YEAR FROM (DATE '1899-12-30' + start_date::int)) as start_year
          FROM tbl_employees
          WHERE EXTRACT(YEAR FROM (DATE '1899-12-30' + start_date::int)) < 2015
          
          Query: "orders over $1000"
          SELECT order_id, customer_name, order_status, order_value_usd
          FROM tbl_orders
          WHERE order_value_usd > 1000
          
          Query: "customers in California"
          SELECT customer_id, customer_name, status, location
          FROM tbl_customers
          WHERE location ILIKE '%California%'
          
          WHY: Users need to verify results match the filter criteria.
          RULE: WHERE clause column → must appear in SELECT

        Output: {"sql": "..."}`;
        const sqlGen = await callGemini(sqlPrompt, env.GOOGLE_API_KEY, config.model_sql);
        log("SQL_GENERATED", sqlGen);
        log("SQL_PROMPT_LENGTH", {
          chars: sqlPrompt.length,
          lines: sqlPrompt.split('\n').length
        });
        if (!sqlGen || !sqlGen.sql) {
          log("SQL_GENERATION_FAILED", {
            reason: "Gemini returned empty or invalid response",
            response: sqlGen
          });
        }
        if (sqlGen.sql) {
          const cleanSql = sqlGen.sql.replace(/```sql/g, "").replace(/```/g, "").trim();
          const { data, error } = await supabase.rpc('search_structured', {
            p_query_sql: cleanSql,
            p_limit: 20
          });
          if (error || data && data[0] && data[0].table_name === 'ERROR') {
            log("SQL_ERROR", error || data && data[0]);
            return [
              {
                _source: "structured_error",
                error: error || data && data[0]
              }
            ];
          }
          // ✅ V10: Validate SQL results have expected fields
          if (data && data.length > 0 && data[0].row_data) {
            const firstRow = data[0].row_data;
            const columns = Object.keys(firstRow);
            const queryLower = query.toLowerCase();
            // Check for date fields in temporal queries
            if (queryLower.match(/\b(hired|year|month|date|when|2022|2023|2024)\b/)) {
              const hasDateField = columns.some((col)=>col.includes('date') || col.includes('hire') || col.includes('start'));
              if (!hasDateField) {
                log("SQL_VALIDATION_WARNING", {
                  issue: "temporal_query_missing_date",
                  query: query,
                  columns: columns,
                  suggestion: "SQL should include converted date field"
                });
              }
            }
            // Check for name fields in employee queries
            if (targetTable.includes('employee') && !columns.includes('name')) {
              log("SQL_VALIDATION_WARNING", {
                issue: "employee_query_missing_name",
                query: query,
                columns: columns
              });
            }
            // Check for status/value fields in order queries
            if (targetTable.includes('order') && queryLower.match(/\b(status|value|price|amount)\b/)) {
              const hasStatusOrValue = columns.some((col)=>col.includes('status') || col.includes('value') || col.includes('amount'));
              if (!hasStatusOrValue) {
                log("SQL_VALIDATION_WARNING", {
                  issue: "order_query_missing_status_or_value",
                  query: query,
                  columns: columns
                });
              }
            }
            log("SQL_VALIDATION_PASSED", {
              columns: columns,
              row_count: data.length
            });
          }
          // ✅ GENERIC ENTITY EXTRACTION (works for ANY table/columns)
          if (data && data.length > 0) {
            const firstRow = data[0].row_data || {};
            const columns = Object.keys(firstRow);
            // Try common identifier columns in priority order
            const identifierColumns = [
              'name',
              'customer_name',
              'brand_name',
              'order_id',
              'customer_id',
              'employee_id',
              'product_id',
              'warehouse_id',
              'title',
              'project_name' // Generic identifiers
            ];
            // Find first column that exists
            const identifierColumn = identifierColumns.find((col)=>columns.includes(col));
            if (identifierColumn) {
              sqlEntityNames = data.map((row)=>row.row_data && row.row_data[identifierColumn]).filter(Boolean);
              sqlEntityType = identifierColumn.replace(/_id$/, '').replace(/_name$/, '');
              log("SQL_ENTITY_NAMES", {
                column: identifierColumn,
                type: sqlEntityType,
                count: sqlEntityNames.length,
                sample: sqlEntityNames.slice(0, 3)
              });
            }
          }
          return data || [];
        }
        return [];
      })());
    } else {
      searchTasks.push(Promise.resolve([]));
    }
    // WAIT FOR ALL SEARCHES
    const [vectorRes, ftsRes, graphRes, sqlResults] = await Promise.all(searchTasks);
    // ✅ SECOND GRAPH PASS: Use SQL-derived entity names
    let entityGraphRes = [];
    if (sqlEntityNames.length > 0) {
      // Validate these are real names, not generic terms
      const validSqlNames = sqlEntityNames.filter((name)=>{
        return name && name.length > 2 && ![
          'employee',
          'customer',
          'order',
          'warehouse'
        ].includes(name.toLowerCase());
      });
      if (validSqlNames.length > 0) {
        console.log(`[V8] Second graph pass with SQL ${sqlEntityType}:`, validSqlNames);
        const { data: entityGraphData, error: entityGraphError } = await supabase.rpc('get_graph_neighborhood', {
          p_entity_names: validSqlNames
        });
        if (!entityGraphError && entityGraphData && entityGraphData.length > 0) {
          // Filter out garbage edges
          const cleanEntityEdges = entityGraphData.filter((r)=>{
            if (r.subject && r.object && r.subject === r.object) return false;
            if (r.context && r.context.context && r.context.context.includes('Inferred from carrier_id')) return false;
            return true;
          });
          entityGraphRes = cleanEntityEdges.map((r)=>({
              ...r,
              _source: `graph (${r.action})`,
              content: `[GRAPH] ${r.subject} ${r.action} ${r.object || ''}. Context: ${r.context && r.context.context || ''}`
            }));
          log("ENTITY_GRAPH", {
            type: sqlEntityType,
            count: entityGraphRes.length,
            sample: entityGraphRes[0]
          });
        }
      } else {
        log("ENTITY_GRAPH_SKIPPED", {
          reason: "no_valid_sql_names",
          filtered_out: sqlEntityNames
        });
      }
    }
    // Log all search results
    log("VECTOR_RAW", {
      count: Array.isArray(vectorRes) ? vectorRes.length : vectorRes && vectorRes.data && vectorRes.data.length || 0
    });
    log("FTS_RAW", {
      count: Array.isArray(ftsRes) ? ftsRes.length : ftsRes && ftsRes.data && ftsRes.data.length || 0
    });
    log("GRAPH_EDGES", {
      count: Array.isArray(graphRes) ? graphRes.length : graphRes && graphRes.data && graphRes.data.length || 0,
      sample: Array.isArray(graphRes) ? graphRes[0] : graphRes && graphRes.data && graphRes.data[0]
    });
    log("SQL_RAW", {
      count: Array.isArray(sqlResults) ? sqlResults.length : 0
    });
    // ✅ COMBINE VECTOR + FTS & DEDUPLICATE
    const vectorItems = Array.isArray(vectorRes) ? vectorRes : vectorRes && vectorRes.data || [];
    const ftsItems = Array.isArray(ftsRes) ? ftsRes : ftsRes && ftsRes.data || [];
    const combinedDocs = [
      ...vectorItems,
      ...ftsItems
    ];
    const uniqueDocsMap = new Map();
    combinedDocs.forEach((doc)=>{
      if (doc.chunk_id && !uniqueDocsMap.has(doc.chunk_id)) {
        uniqueDocsMap.set(doc.chunk_id, doc);
      }
    });
    log("BEFORE_RERANK", {
      count: uniqueDocsMap.size
    });
    log("BEFORE_RERANK_IDS", {
      chunk_ids: Array.from(uniqueDocsMap.keys())
    });
    // ✅ V10: SELECTIVE RERANKING - Only rerank for policy/document queries
    // Skip reranking when we have structured results (SQL/entities/enrichment)
    const hasStructuredResults = routerRes.sql_tables && routerRes.sql_tables.length > 0 || enrichedData.length > 0 || Array.isArray(sqlResults) && sqlResults.length > 0;
    let rerankedDocs;
    if (hasStructuredResults) {
      // Structured query: Keep top 15 docs without reranking (reranker often removes critical context)
      rerankedDocs = Array.from(uniqueDocsMap.values()).slice(0, 15);
      log("RERANK_SKIPPED", {
        reason: "structured_query_detected",
        keeping: rerankedDocs.length
      });
    } else {
      // Policy/document query: Use reranker with safety net
      // SAFETY NET: Always preserve top 5 by original score
      const allDocs = Array.from(uniqueDocsMap.values());
      const topByScore = allDocs.slice(0, 5);
      // Send up to 30 docs to reranker
      const rerankerResults = await rerankWithGemini(query, allDocs, env.GOOGLE_API_KEY, config.model_reranker, Math.min(uniqueDocsMap.size, 30));
      // Merge: reranker results + top 5 safety net (deduplicated)
      const merged = [
        ...rerankerResults
      ];
      let safetyNetAdded = 0;
      topByScore.forEach((doc)=>{
        if (!merged.find((d)=>d.chunk_id === doc.chunk_id)) {
          merged.push(doc);
          safetyNetAdded++;
        }
      });
      // Keep top 15 from merged results
      rerankedDocs = merged.slice(0, 15);
      log("RERANK_EXECUTED", {
        reason: "policy_query_detected",
        reranker_kept: rerankerResults.length,
        safety_net_added: safetyNetAdded,
        final_count: rerankedDocs.length,
        fallback_used: rerankerResults.length === 0
      });
    }
    log("AFTER_RERANK", {
      count: rerankedDocs.length
    });
    // ✅ CONDITIONAL GRAPH: Use entity-specific OR generic, NOT both
    const graphItems = Array.isArray(graphRes) ? graphRes : graphRes && graphRes.data || [];
    // If we have entity-specific edges, DROP generic graph entirely
    const allGraphItems = entityGraphRes.length > 0 ? entityGraphRes // ✅ Use ONLY entity-specific edges (high quality)
     : graphItems; // Fallback to generic (if no entities)
    log("GRAPH_STRATEGY", {
      strategy: entityGraphRes.length > 0 ? "entity-specific" : "generic",
      entity_type: sqlEntityType || 'none',
      entity_count: entityGraphRes.length,
      generic_count: graphItems.length,
      using: allGraphItems.length
    });
    // ✅ V10: Filter graph edges for relevance BEFORE fusion
    const filteredGraphItems = allGraphItems;
    log("GRAPH_RELEVANCE_FILTER", {
      before: allGraphItems.length,
      after: filteredGraphItems.length,
      removed: allGraphItems.length - filteredGraphItems.length
    });
    const fusedResults = await performRRFFusion(rerankedDocs, filteredGraphItems, sqlResults, config);
    log("AFTER_FUSION", {
      count: fusedResults.length
    });
    // ✅ FILTER & DIVERSIFY GRAPH EDGES
    // 1. Filter redundant attributes (don't repeat what SQL already shows)
    // 2. Deduplicate by entity (show diverse entities, not 4 facts about 1 person)
    const RELATIONSHIP_ACTIONS = [
      'REPORTS_TO',
      'MANAGES',
      'ASSIGNED_TO',
      'WORKS_WITH',
      'PLACED_BY',
      'FULFILLED_FROM',
      'SHIPPED_BY'
    ];
    const ATTRIBUTE_ACTIONS = [
      'HAS_ROLE',
      'BELONGS_TO',
      'WORKS_AT',
      'HAS_STATUS'
    ];
    // Check what SQL already has
    const sqlHasRole = sqlResults.some((r)=>r.row_data && r.row_data.role);
    const sqlHasDepartment = sqlResults.some((r)=>r.row_data && (r.row_data.department || r.row_data.dept));
    const sqlHasLocation = sqlResults.some((r)=>r.row_data && r.row_data.location);
    // Filter redundant edges
    const valuableEdges = filteredGraphItems.filter((edge)=>{
      // Keep all relationship edges (these ADD new info)
      if (RELATIONSHIP_ACTIONS.includes(edge.action)) return true;
      // Filter redundant attributes
      if (edge.action === 'HAS_ROLE' && sqlHasRole) return false;
      if (edge.action === 'BELONGS_TO' && sqlHasDepartment) return false;
      if (edge.action === 'WORKS_AT' && sqlHasLocation) return false;
      // Keep everything else
      return true;
    });
    log("FILTERED_REDUNDANT", {
      before: filteredGraphItems.length,
      after: valuableEdges.length,
      removed: filteredGraphItems.length - valuableEdges.length,
      sql_has: {
        role: sqlHasRole,
        department: sqlHasDepartment,
        location: sqlHasLocation
      }
    });
    // Group by entity (subject)
    const edgesByEntity = new Map();
    valuableEdges.forEach((edge)=>{
      const subject = edge.subject || 'unknown';
      if (!edgesByEntity.has(subject)) {
        edgesByEntity.set(subject, []);
      }
      edgesByEntity.get(subject).push(edge);
    });
    // Take 1 edge per entity (prioritize relationships)
    const diverseGraphEdges = [];
    for (const [subject, edges] of edgesByEntity){
      // Prioritize relationship edges over attributes
      const sorted = edges.sort((a, b)=>{
        const relPriority = {
          'REPORTS_TO': 10,
          'MANAGES': 9,
          'ASSIGNED_TO': 8,
          'PLACED_BY': 7,
          'FULFILLED_FROM': 6,
          'SHIPPED_BY': 5,
          'BELONGS_TO': 3,
          'WORKS_AT': 2,
          'HAS_ROLE': 1
        };
        return (relPriority[b.action] || 0) - (relPriority[a.action] || 0);
      });
      diverseGraphEdges.push(sorted[0]); // Take best edge for this entity
      if (diverseGraphEdges.length >= 10) break; // Max 10 diverse entities
    }
    // Score them for proper ranking
    const scoredGraphEdges = diverseGraphEdges.map((e, idx)=>({
        ...e,
        score: config.rrf_weight_graph + (10 - idx) * 0.05
      }));
    log("DIVERSIFIED_GRAPH", {
      total_edges: filteredGraphItems.length,
      after_filter: valuableEdges.length,
      unique_entities: edgesByEntity.size,
      selected: scoredGraphEdges.length,
      sample: scoredGraphEdges[0]
    });
    // ✅ ADD ENRICHED DATA AT TOP
    const finalResults = [
      ...enrichedData.map((e)=>({
          ...e,
          score: config.rrf_weight_enrichment
        })),
      ...scoredGraphEdges,
      ...fusedResults
    ];
    // ✅ DEDUPLICATE by content (avoid showing same edge/doc twice)
    const seenKeys = new Set();
    const dedupedResults = finalResults.filter((item)=>{
      // Generate unique key
      const key = item.chunk_id ? `chunk_${item.chunk_id}` : item.subject && item.action && item.object ? `graph_${item.subject}_${item.action}_${item.object}` : JSON.stringify(item.row_data || item);
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });
    dedupedResults.sort((a, b)=>b.score - a.score);
    const payload = {
      success: true,
      results: dedupedResults.slice(0, resultLimit),
      enrichment_count: enrichedData.length
    };
    // Only include diagnostics when explicitly requested
    if (debugEnabled) {
      payload.debug = debugInfo;
    }
    return new Response(JSON.stringify(payload), {
      headers: {
        ...CORS,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error("[V9] Search error:", error);
    const errorPayload = {
      error: error?.message || "Unknown error"
    };
    if (debugEnabled) {
      errorPayload.debug = debugInfo;
    }
    return new Response(JSON.stringify(errorPayload), {
      status: 500,
      headers: CORS
    });
  }
});
