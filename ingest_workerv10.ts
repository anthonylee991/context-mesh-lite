import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
// --- CONFIG LOADER ---
async function getConfig(supabase) {
  const { data } = await supabase.from('app_config').select('settings').single();
  const defaults = {
    graph_sample_rate: 5,
    worker_batch_size: 5,
    model_extraction: "gemini-2.5-flash"
  };
  return {
    ...defaults,
    ...data?.settings || {}
  };
}
// --- GEMINI CALLER ---
async function callGemini(prompt, apiKey, model) {
  console.log(`[Gemini] Calling ${model}...`);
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
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      })
    });
    if (!response.ok) {
      console.error(`[Gemini] HTTP ${response.status}: ${response.statusText}`);
      return {
        description: "Analysis unavailable",
        semantics: {},
        graph_hints: []
      };
    }
    const data = await response.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    console.log(`[Gemini] Response received: ${text.substring(0, 100)}...`);
    return JSON.parse(text);
  } catch (e) {
    console.error("[Gemini] Error:", e);
    return {
      description: "Analysis failed",
      semantics: {},
      graph_hints: []
    };
  }
}
// --- EMBEDDING HELPER ---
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
  return data.embedding?.values || [];
}
// --- HELPER: SMART GRAPH BUILDER (LEGACY - FALLBACK) ---
async function buildGraphGeneric(rows, tableName, apiKey) {
  console.log(`[Graph] Building graph for ${tableName} (${rows.length} rows)`);
  // Step 1: Try AI Analysis
  const hints = await analyzeRelationships(rows, tableName, apiKey);
  if (hints && hints.length > 0) {
    console.log(`[Graph] Using AI hints (${hints.length} relationships found)`);
    return buildFromHints(rows, hints);
  }
  // Step 2: Generic Heuristic Fallback
  console.log(`[Graph] No AI hints, using generic heuristics`);
  return buildFromHeuristics(rows, tableName);
}
// --- AI Analysis (Enhanced Prompt) ---
async function analyzeRelationships(rows, tableName, apiKey) {
  const sample = rows.slice(0, 5); // More samples = better analysis
  const headers = Object.keys(sample[0] || {});
  const prompt = `You are a data relationship analyzer.

  Table: ${tableName}
  Columns: ${headers.join(', ')}
  Sample Data: ${JSON.stringify(sample, null, 2)}

  TASK: Identify HIGH-VALUE relationships ONLY.

  ✅ PRIORITIZE (High-Value Relationships):
  1. **Person-to-Person**: Manager-employee, mentor-mentee, colleague relationships
    - employee_id → manager_id = "REPORTS_TO"
    - manager_id → employee_id = "MANAGES"
    
  2. **Business Process**: Order-customer, shipment-warehouse, payment-account
    - order_id → customer_id = "PLACED_BY"
    - order_id → warehouse_id = "FULFILLED_FROM"
    - shipment_id → carrier_id = "SHIPPED_BY"
    
  3. **Ownership/Assignment**: Asset-owner, project-lead, task-assignee
    - warehouse_id → manager_name = "MANAGED_BY"
    - project_id → owner_id = "OWNED_BY"

  ❌ IGNORE (Low-Value Relationships):
  1. **Generic Attributes**: HAS_STATUS, HAS_TYPE, HAS_CATEGORY
    - order_id → order_status (this is an attribute, not a relationship)
    - item_id → item_type (this is classification, not a relationship)
    
  2. **Carrier/Infrastructure**: Unless directly person-related
    - order_id → carrier_id (weak relationship, often just logistics)
    
  3. **Self-References**: Same entity on both sides
    - employee_id → employee_id (invalid)

  RELATIONSHIP QUALITY CRITERIA:
  - **High**: Connects two different entities with meaningful business relationship
  - **Medium**: Connects entities but relationship is transactional
  - **Low**: Just describes an attribute or status

  OUTPUT RULES:
  - Only return relationships with confidence "high" or "medium"
  - Skip any relationship that just describes an attribute
  - Focus on relationships between ENTITIES, not entity-to-attribute

  Output ONLY valid JSON array:
  [
    {
      "from_col": "source_column",
      "to_col": "target_column", 
      "relationship": "VERB_DESCRIBING_RELATIONSHIP",
      "confidence": "high",
      "explanation": "Why this relationship is valuable"
    }
  ]

  If no HIGH-VALUE relationships exist, return empty array [].`;
  try {
    const result = await callGemini(prompt, apiKey, "gemini-2.5-flash");
    // Handle both array and object responses
    if (Array.isArray(result)) return result;
    if (result.relationships) return result.relationships;
    return [];
  } catch (e) {
    console.error("[Graph] AI analysis failed:", e);
    return [];
  }
}
// --- V10: GRAPH EDGE QUALITY VALIDATOR ---
function validateGraphEdge(srcNode, dstNode, edgeType, context) {
  const validation = {
    valid: true,
    reason: null,
    priority: 'normal'
  };
  // Get clean names for comparison
  const srcName = srcNode.props?.name || srcNode.key || '';
  const dstName = dstNode.props?.name || dstNode.key || '';
  // Rule 1: Reject self-referential edges
  if (srcName === dstName) {
    validation.valid = false;
    validation.reason = `Self-referential: ${srcName} → ${srcName}`;
    return validation;
  }
  // Rule 2: Reject if both nodes have same key prefix (duplicates)
  const srcPrefix = srcNode.key?.split(':')[0];
  const dstPrefix = dstNode.key?.split(':')[0];
  if (srcPrefix === dstPrefix && srcName === dstName) {
    validation.valid = false;
    validation.reason = `Duplicate nodes: ${srcNode.key} → ${dstNode.key}`;
    return validation;
  }
  // Rule 3: Define relationship priorities
  const VALUABLE_RELATIONSHIPS = new Set([
    'REPORTS_TO',
    'MANAGES',
    'WORKS_WITH',
    'ASSIGNED_TO',
    'PLACED_BY',
    'FULFILLED_FROM',
    'SHIPPED_BY'
  ]);
  const LOW_VALUE_RELATIONSHIPS = new Set([
    'HAS_CARRIER',
    'HAS_STATUS',
    'HAS_TYPE',
    'HAS_CATEGORY'
  ]);
  // Rule 4: Reject generic "HAS_*" relationships unless high priority
  if (edgeType.startsWith('HAS_') && !VALUABLE_RELATIONSHIPS.has(edgeType)) {
    if (LOW_VALUE_RELATIONSHIPS.has(edgeType)) {
      validation.valid = false;
      validation.reason = `Low-value relationship: ${edgeType}`;
      return validation;
    }
  }
  // Rule 5: Reject if context suggests it's inferred from ID column only
  const contextStr = context?.context || context?.explanation || '';
  if (contextStr.includes('Inferred from carrier_id') || contextStr.includes('Inferred from status') || contextStr.includes('Inferred from type')) {
    validation.valid = false;
    validation.reason = `Low-confidence inference: ${contextStr}`;
    return validation;
  }
  // Rule 6: Boost person-to-person relationships
  const isPersonToPerson = (srcNode.labels?.includes('Person') || srcNode.labels?.includes('Employee')) && (dstNode.labels?.includes('Person') || dstNode.labels?.includes('Employee'));
  if (isPersonToPerson && VALUABLE_RELATIONSHIPS.has(edgeType)) {
    validation.priority = 'high';
  }
  // Rule 7: Reject edges with missing names
  if (!srcName || !dstName || srcName === 'undefined' || dstName === 'undefined') {
    validation.valid = false;
    validation.reason = `Missing names: src="${srcName}", dst="${dstName}"`;
    return validation;
  }
  return validation;
}
// --- BUILD FROM HINTS (DEDUPLICATED) ---
function buildFromHints(rows, hints) {
  const nodeMap = new Map();
  const edgeMap = new Map();
  const clean = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]/g, "_");
  // Build ID maps
  const idMaps = {};
  for (const hint of hints) {
    if (hint.from_col.includes('_id') || hint.to_col.includes('_id')) {
      const idCol = hint.from_col.includes('_id') ? hint.from_col : hint.to_col;
      const nameCol = findNameColumn(rows[0], idCol);
      if (nameCol) {
        idMaps[idCol] = {};
        rows.forEach((r) => {
          if (r[idCol] && r[nameCol]) {
            idMaps[idCol][r[idCol]] = r[nameCol];
          }
        });
      }
    }
  }
  // Process each row
  for (const row of rows) {
    for (const hint of hints) {
      const fromVal = row[hint.from_col];
      const toVal = row[hint.to_col];
      if (!fromVal || !toVal) continue;
      // ✅ FIXED: Removed optional chaining
      const fromIdMap = idMaps[hint.from_col];
      const toIdMap = idMaps[hint.to_col];
      const resolvedFrom = fromIdMap && fromIdMap[fromVal] || fromVal;
      const resolvedTo = toIdMap && toIdMap[toVal] || toVal;
      const fromKey = `entity:${clean(String(resolvedFrom))}`;
      const toKey = `entity:${clean(String(resolvedTo))}`;
      if (!nodeMap.has(fromKey)) {
        nodeMap.set(fromKey, {
          key: fromKey,
          labels: [
            inferEntityType(hint.from_col)
          ],
          props: {
            name: String(resolvedFrom)
          }
        });
      }
      if (!nodeMap.has(toKey)) {
        nodeMap.set(toKey, {
          key: toKey,
          labels: [
            inferEntityType(hint.to_col)
          ],
          props: {
            name: String(resolvedTo)
          }
        });
      }
      // ✅ V10: VALIDATE EDGE BEFORE ADDING
      const srcNode = nodeMap.get(fromKey);
      const dstNode = nodeMap.get(toKey);
      const edgeType = hint.relationship || 'RELATES_TO';
      const edgeContext = {
        context: hint.explanation || `${hint.from_col} → ${hint.to_col}`,
        confidence: hint.confidence || 'medium'
      };
      const validation = validateGraphEdge(srcNode, dstNode, edgeType, edgeContext);
      if (validation.valid) {
        const edgeKey = `${fromKey}-${edgeType}-${toKey}`;
        if (!edgeMap.has(edgeKey)) {
          edgeMap.set(edgeKey, {
            src_key: fromKey,
            dst_key: toKey,
            type: edgeType,
            props: edgeContext
          });
        }
      } else {
        console.log(`[Graph Quality] REJECTED edge: ${validation.reason}`);
      }
    }
  }
  const nodes = Array.from(nodeMap.values());
  const edges = Array.from(edgeMap.values());
  console.log(`[Graph] Deduplicated: ${nodes.length} unique nodes, ${edges.length} unique edges`);
  return {
    nodes,
    edges
  };
}
// --- V10: NODE KEY NORMALIZER (PREVENTS DUPLICATES) ---
function normalizeNodeKey(tableName, entityName) {
  const clean = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]/g, "_");
  // Always use tbl_ prefix for consistency
  let normalizedTable = tableName;
  if (!normalizedTable.startsWith('tbl_')) {
    normalizedTable = `tbl_${tableName}`;
  }
  return `${normalizedTable}:${clean(String(entityName))}`;
}
// --- BUILD FROM HEURISTICS (DEDUPLICATED) ---
function buildFromHeuristics(rows, tableName) {
  const nodeMap = new Map();
  const edgeMap = new Map();
  const entityRegistry = new Map();
  const clean = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]/g, "_");
  const firstRow = rows[0] || {};
  const columns = Object.keys(firstRow);
  const idColumns = columns.filter((c) => {
    return c.endsWith('_id') || c === 'id' || c.includes('identifier');
  });
  const nameColumns = columns.filter((c) => {
    return c.includes('name') || c === 'title' || c === 'label';
  });
  if (nameColumns.length > 0) {
    const primaryName = nameColumns[0];
    rows.forEach((row) => {
      const entityName = row[primaryName];
      if (entityName) {
        // ✅ V10: Use normalized key and check entity registry
        const normalizedName = clean(String(entityName));
        const key = normalizeNodeKey(tableName, entityName);
        if (!entityRegistry.has(normalizedName)) {
          entityRegistry.set(normalizedName, key); // Track this entity
          nodeMap.set(key, {
            key,
            labels: [
              tableName
            ],
            props: {
              name: String(entityName),
              source: tableName
            }
          });
          console.log(`[Graph Dedup] Created primary node: ${key}`);
        } else {
          console.log(`[Graph Dedup] Skipped duplicate primary: ${entityName} (already exists as ${entityRegistry.get(normalizedName)})`);
        }
      }
    });
  }
  for (const col of idColumns) {
    if (col === 'id') continue;
    const referencedTable = col.replace(/_id$/, '');
    const correspondingName = findNameColumn(firstRow, col);
    if (correspondingName) {
      rows.forEach((row) => {
        const fkValue = row[col];
        const fkName = row[correspondingName];
        if (fkValue && fkName) {
          // ✅ V10: Check if entity already exists before creating node
          const normalizedFkName = clean(String(fkName));
          let fkKey;
          if (entityRegistry.has(normalizedFkName)) {
            // Entity already exists, use existing key
            fkKey = entityRegistry.get(normalizedFkName);
            console.log(`[Graph Dedup] Reusing existing node: ${fkKey} for FK ${fkName}`);
          } else {
            // Create new node with normalized key
            fkKey = normalizeNodeKey(referencedTable, fkName);
            entityRegistry.set(normalizedFkName, fkKey);
            nodeMap.set(fkKey, {
              key: fkKey,
              labels: [
                referencedTable
              ],
              props: {
                name: String(fkName)
              }
            });
            console.log(`[Graph Dedup] Created FK node: ${fkKey}`);
          }
          if (nameColumns.length > 0) {
            const primaryName = row[nameColumns[0]];
            if (primaryName) {
              const primaryKey = `${tableName}:${clean(String(primaryName))}`;
              // ✅ V10: VALIDATE HEURISTIC EDGE
              const edgeType = `HAS_${referencedTable.toUpperCase()}`;
              const srcNode = nodeMap.get(primaryKey);
              const dstNode = nodeMap.get(fkKey);
              const edgeContext = {
                context: `Inferred from ${col}`
              };
              const validation = validateGraphEdge(srcNode, dstNode, edgeType, edgeContext);
              if (validation.valid) {
                const edgeKey = `${primaryKey}-${edgeType}-${fkKey}`;
                if (!edgeMap.has(edgeKey)) {
                  edgeMap.set(edgeKey, {
                    src_key: primaryKey,
                    dst_key: fkKey,
                    type: edgeType,
                    props: edgeContext
                  });
                }
              } else {
                console.log(`[Graph Quality] REJECTED heuristic edge: ${validation.reason}`);
              }
            }
          }
        }
      });
    }
  }
  const nodes = Array.from(nodeMap.values());
  const edges = Array.from(edgeMap.values());
  console.log(`[Graph] Heuristic mode: ${nodes.length} unique nodes, ${edges.length} unique edges`);
  return {
    nodes,
    edges
  };
}
// --- Helper Functions ---
function findNameColumn(row, idColumn) {
  const keys = Object.keys(row);
  // Try exact match: employee_id → employee_name
  const baseName = idColumn.replace(/_id$/, '');
  const candidates = [
    `${baseName}_name`,
    `${baseName}_title`,
    `${baseName}`,
    'name',
    'title',
    'label'
  ];
  for (const candidate of candidates) {
    if (keys.includes(candidate)) return candidate;
  }
  return null;
}
function inferEntityType(columnName) {
  // Infer entity type from column name
  if (columnName.includes('employee') || columnName.includes('person')) return 'Person';
  if (columnName.includes('customer') || columnName.includes('client')) return 'Customer';
  if (columnName.includes('warehouse') || columnName.includes('location')) return 'Location';
  if (columnName.includes('product') || columnName.includes('item')) return 'Product';
  if (columnName.includes('order')) return 'Order';
  if (columnName.includes('company') || columnName.includes('organization')) return 'Organization';
  return 'Entity'; // Generic fallback
}
async function analyzeTableSchema(tableName, rows, apiKey) {
  console.log(`[V8] Starting schema analysis for: ${tableName}`);
  const sample = rows.slice(0, 3);
  const headers = Object.keys(sample[0] || {});
  const prompt = `You are a data schema analyst. Analyze this table:

Table Name: ${tableName}
Columns: ${headers.join(', ')}
Sample Data: ${JSON.stringify(sample, null, 2)}

Provide:
1. description: One sentence explaining what this data represents
2. semantics: For each column, identify its semantic type. Options:
   - person_name, company_name, location_name
   - currency_amount, percentage, count
   - date, datetime, duration
   - identifier, category, description, status
3. graph_hints: Relationships that could form knowledge graph edges. Format:
   [{"from_col": "manager_id", "to_col": "employee_id", "edge_type": "MANAGES", "confidence": "high"}]

Output ONLY valid JSON:
{
  "description": "...",
  "semantics": {"col1": "type", ...},
  "graph_hints": [...]
}`;
  try {
    const result = await callGemini(prompt, apiKey, "gemini-2.5-flash");
    console.log(`[V8] Analysis complete for ${tableName}`);
    return {
      description: result.description || `Data table: ${tableName}`,
      semantics: result.semantics || {},
      graphHints: result.graph_hints || []
    };
  } catch (e) {
    console.error("[V8] Schema analysis failed:", e);
    return {
      description: `Data table: ${tableName}`,
      semantics: {},
      graphHints: []
    };
  }
}
// --- SPREADSHEET PROCESSOR ---
async function processSpreadsheetCore(uri, title, rows, env) {
  console.log(`[Spreadsheet] Starting processing: ${rows.length} rows for ${title}`);
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  // 1. Clean Keys
  console.log(`[Spreadsheet] Cleaning row keys...`);
  const cleanRows = rows.map((row) => {
    const newRow = {};
    Object.keys(row).forEach((k) => {
      const cleanKey = k.toLowerCase().trim().replace(/[^a-z0-9]/g, '_');
      newRow[cleanKey] = row[k];
    });
    return newRow;
  });
  // 2. Infer Schema
  const firstRow = cleanRows[0] || {};
  const schema = {};
  Object.keys(firstRow).forEach((k) => schema[k] = typeof firstRow[k]);
  console.log(`[Spreadsheet] Schema inferred: ${Object.keys(schema).length} columns`);
  // *** V8: Generate table name early ***
  const safeName = title.toLowerCase().replace(/[^a-z0-9]/g, '_');
  const tableName = `tbl_${safeName}`;
  console.log(`[Spreadsheet] Table name: ${tableName}`);
  // 3. PRE-SCAN FOR ID MAP
  const idMap = {};
  cleanRows.forEach((r) => {
    if (r.employee_id && r.name) {
      idMap[r.employee_id] = r.name;
    }
  });
  console.log(`[Spreadsheet] ID map built: ${Object.keys(idMap).length} entries`);
  // *** V8: ANALYZE SCHEMA ***
  console.log(`[V8] Analyzing schema for: ${title}`);
  const schemaAnalysis = await analyzeTableSchema(title, cleanRows, env.GOOGLE_API_KEY);
  console.log(`[V8] Analysis complete:`, schemaAnalysis);
  // 4. GENERATE GRAPH (V8: Use Generic Builder)
  console.log(`[Graph] Building graph using generic approach...`);
  const { nodes: allNodes, edges: allEdges } = await buildGraphGeneric(cleanRows, tableName, env.GOOGLE_API_KEY);
  console.log(`[Graph] Generated ${allNodes.length} nodes and ${allEdges.length} edges.`);
  // 5. BATCH INSERT
  console.log(`[DB] Starting batch insert...`);
  const BATCH_SIZE = 500;
  for (let i = 0; i < cleanRows.length; i += BATCH_SIZE) {
    const rowBatch = cleanRows.slice(i, i + BATCH_SIZE);
    const nodesBatch = i === 0 ? allNodes : [];
    const edgesBatch = i === 0 ? allEdges : [];
    console.log(`[DB] Inserting batch ${i / BATCH_SIZE + 1}: ${rowBatch.length} rows`);
    const { error } = await supabase.rpc('ingest_spreadsheet', {
      p_uri: uri,
      p_title: title,
      p_table_name: safeName,
      p_description: null,
      p_rows: rowBatch,
      p_schema: schema,
      p_nodes: nodesBatch,
      p_edges: edgesBatch
    });
    if (error) {
      console.error(`[DB] Batch ${i} ERROR:`, error);
      throw new Error(`Batch ${i} error: ${error.message}`);
    }
    console.log(`[DB] Batch ${i / BATCH_SIZE + 1} completed successfully`);
  }
  // *** V8: SAVE METADATA (SKIP FOR NOW) ***
  console.log(`[V8] SKIPPING metadata save to test basic ingestion`);
  console.log(`[Spreadsheet] Processing complete!`);
  return {
    success: true,
    rows: cleanRows.length,
    graph_nodes: allNodes.length,
    metadata: schemaAnalysis
  };
}
// --- MAIN WORKER HANDLER ---
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', {
    headers: corsHeaders
  });
  console.log(`[Worker] Request received`);
  try {
    const env = Deno.env.toObject();
    const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    const payload = await req.json();
    console.log(`[Worker] Payload parsed`);
    // PATH A: STORAGE TRIGGER (Large Spreadsheets)
    if (payload.record && payload.record.bucket_id === 'raw_uploads') {
      console.log(`[Worker] Storage Trigger: ${payload.record.name}`);
      console.log(`[Worker] Downloading file...`);
      const { data: fileData, error: dlError } = await supabase.storage.from('raw_uploads').download(payload.record.name);
      if (dlError) {
        console.error(`[Worker] Download error:`, dlError);
        throw dlError;
      }
      console.log(`[Worker] File downloaded, parsing JSON...`);
      const contentStr = await fileData.text();
      console.log(`[Worker] Content length: ${contentStr.length} bytes`);
      const parsed = JSON.parse(contentStr);
      const { uri, title, data } = parsed;
      console.log(`[Worker] Parsed: uri=${uri}, title=${title}, rows=${data?.length || 0}`);
      if (!data || data.length === 0) {
        console.error(`[Worker] ERROR: No data in payload!`);
        throw new Error("No data found in uploaded file");
      }
      console.log(`[Worker] Calling processSpreadsheetCore...`);
      await processSpreadsheetCore(uri, title, data, env);
      console.log(`[Worker] Processing complete, deleting file...`);
      await supabase.storage.from('raw_uploads').remove([
        payload.record.name
      ]);
      console.log(`[Worker] SUCCESS!`);
      return new Response(JSON.stringify({
        success: true
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // PATH B: QUEUE TRIGGER (Text Documents)
    console.log(`[Worker] Queue trigger path...`);
    const config = await getConfig(supabase);
    const { data: batch, error } = await supabase.from('ingestion_queue').select('*').eq('status', 'pending').limit(config.worker_batch_size);
    if (error || !batch || batch.length === 0) {
      console.log(`[Worker] Queue empty or error:`, error);
      return new Response(JSON.stringify({
        msg: "Queue empty"
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    console.log(`[Worker] Processing ${batch.length} chunks...`);
    await supabase.from('ingestion_queue').update({
      status: 'processing'
    }).in('id', batch.map((r) => r.id));
    for (const row of batch) {
      try {
        const embedding = await getEmbedding(row.chunk_text, env.GOOGLE_API_KEY);
        // GRAPH EXTRACTION FOR TEXT (Every Nth chunk)
        let nodes = [], edges = [], mentions = [];
        if (row.chunk_index % config.graph_sample_rate === 0) {
          const extractPrompt = `
You are a Knowledge Graph Extractor.
Analyze this text. Identify:
1. **ROLES**: Job titles (e.g., "Customer Support Manager").
2. **RESPONSIBILITIES**: Key duties (e.g., "Refunds", "OSHA").
3. **SYSTEMS**: Tools (e.g., "OMS", "Chatbots").

Output JSON: { 
    "nodes": [{"key": "Role:Name", "labels": ["Role"], "props": {"name": "Name"}}], 
    "edges": [{"src_key": "...", "dst_key": "...", "type": "OWNS", "props": {"context": "..."}}] 
}

Text: ${row.chunk_text}`;
          const graphData = await callGemini(extractPrompt, env.GOOGLE_API_KEY, config.model_extraction);
          nodes = graphData.nodes || [];
          edges = graphData.edges || [];
          mentions = nodes.map((n) => ({
            node_key: n.key,
            rel: "MENTIONS"
          }));
        }
        await supabase.rpc('ingest_document_chunk', {
          p_uri: row.uri,
          p_title: row.title,
          p_doc_meta: {
            processed_at: new Date().toISOString()
          },
          p_chunk: {
            ordinal: row.chunk_index,
            text: row.chunk_text,
            embedding
          },
          p_nodes: nodes,
          p_edges: edges,
          p_mentions: mentions
        });
        await supabase.from('ingestion_queue').delete().eq('id', row.id);
      } catch (err) {
        console.error(`Error processing chunk ${row.id}:`, err);
        await supabase.from('ingestion_queue').update({
          status: 'failed',
          error_log: err.message
        }).eq('id', row.id);
      }
    }
    // RECURSION (Process next batch)
    const { count } = await supabase.from('ingestion_queue').select('*', {
      count: 'exact',
      head: true
    }).eq('status', 'pending');
    if (count && count > 0) {
      fetch(`${env.SUPABASE_URL}/functions/v1/ingest-worker`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          action: 'continue'
        })
      }).catch((e) => console.error("Daisy chain failed", e));
    }
    return new Response(JSON.stringify({
      success: true,
      processed: batch.length
    }), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (e) {
    console.error("[Worker] FATAL ERROR:", e);
    return new Response(JSON.stringify({
      error: e.message,
      stack: e.stack
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
