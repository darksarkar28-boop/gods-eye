import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCircuitBreaker } from '../../core/db/sqliteClient.js';
import {
  F14_CONTRACT,
  F14_EVENT_TYPE,
  F14_TABLE,
  createF14Adapter,
} from './r24_hybrid_lexical_vector_search_adapter_adapter.js';

export { F14_CONTRACT, F14_EVENT_TYPE, F14_TABLE };
export const F14_SLA_MS = 45;
export const DEFAULT_VECTOR_DIMS = 32;
export const DEFAULT_RRF_K = 60;

/**
 * Tokenize arbitrary text into normalized lowercase alphanumeric tokens.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeText(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.toLowerCase().match(/[a-z0-9]+/g) || [];
}

/**
 * Deterministic int8-quantized vector embedding generator using SHA-256 token hashing.
 * Produces an L2-normalized vector quantized strictly to int8 range [-127..127].
 *
 * @param {string} text
 * @param {number} [dims=32]
 * @returns {number[]}
 */
export function quantizeTextVector(text, dims = DEFAULT_VECTOR_DIMS) {
  const safeDims = Math.max(1, Math.trunc(Number(dims) || DEFAULT_VECTOR_DIMS));
  const tokens = tokenizeText(text);
  if (tokens.length === 0) {
    return new Array(safeDims).fill(0);
  }

  const termCounts = new Map();
  for (const token of tokens) {
    termCounts.set(token, (termCounts.get(token) || 0) + 1);
  }

  const accum = new Float64Array(safeDims);
  const blocksNeeded = Math.ceil(safeDims / 32);

  for (const [token, count] of termCounts.entries()) {
    const weight = 1 + Math.log(count);
    for (let block = 0; block < blocksNeeded; block += 1) {
      const hashInput = block === 0 ? token : `${token}#${block}`;
      const digest = crypto
        .createHash('sha256')
        .update(hashInput, 'utf8')
        .digest();
      const offset = block * 32;
      const limit = Math.min(32, safeDims - offset);
      for (let i = 0; i < limit; i += 1) {
        const signed = (digest[i] - 127.5) / 127.5;
        accum[offset + i] += signed * weight;
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < safeDims; i += 1) {
    normSq += accum[i] * accum[i];
  }
  if (normSq === 0) {
    return new Array(safeDims).fill(0);
  }

  const norm = Math.sqrt(normSq);
  const quantized = new Array(safeDims);
  for (let i = 0; i < safeDims; i += 1) {
    const scaled = Math.round((accum[i] / norm) * 127);
    const clamped = Math.max(-127, Math.min(127, scaled));
    quantized[i] = clamped === 0 ? 0 : clamped;
  }
  return quantized;
}

/**
 * Normalize an explicit float or int8 vector into [-127..127] int8 range.
 * @param {number[]} vector
 * @param {number} [targetDims]
 * @returns {number[]}
 */
function normalizeInputVector(vector, targetDims) {
  if (!Array.isArray(vector) || vector.length === 0) {
    return new Array(targetDims || DEFAULT_VECTOR_DIMS).fill(0);
  }
  const maxAbs = vector.reduce(
    (acc, v) => Math.max(acc, Math.abs(Number(v) || 0)),
    0,
  );
  if (maxAbs === 0) {
    return vector.map(() => 0);
  }
  const needsScale = maxAbs <= 1;
  return vector.map((v) => {
    const num = Number(v) || 0;
    const raw = needsScale ? Math.round(num * 127) : Math.round(num);
    const clamped = Math.max(-127, Math.min(127, raw));
    return clamped === 0 ? 0 : clamped;
  });
}

/**
 * Compute cosine similarity between two int8-quantized vectors.
 * Returns a value in [-1, 1] (0 for empty, mismatched, or zero-magnitude vectors).
 *
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function cosineSimilarityInt8(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  if (a.length === 0 || a.length !== b.length) return 0;

  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = Number(a[i]) || 0;
    const bv = Number(b[i]) || 0;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }

  if (magA === 0 || magB === 0) return 0;
  const sim = dot / (Math.sqrt(magA) * Math.sqrt(magB));
  return Math.max(-1, Math.min(1, Number(sim.toFixed(6))));
}

/**
 * Extract searchable tokens for a document record.
 * @param {Record<string, unknown>} doc
 * @returns {string[]}
 */
function extractDocumentTokens(doc) {
  if (Array.isArray(doc?.tokens)) return doc.tokens;
  const tagsText = Array.isArray(doc?.tags) ? doc.tags.join(' ') : '';
  const combined = `${doc?.title || ''} ${doc?.body || ''} ${tagsText}`;
  return tokenizeText(combined);
}

/**
 * Okapi BM25 lexical scoring engine over tenant-scoped documents.
 *
 * @param {string[] | string} queryTokens
 * @param {Array<Record<string, unknown>>} docs
 * @param {{ k1?: number, b?: number }} [options]
 * @returns {Array<{ doc: Record<string, unknown>, id: string, docKey: string, bm25Score: number, matchedTerms: string[] }>}
 */
export function scoreBm25(queryTokens, docs, { k1 = 1.5, b = 0.75 } = {}) {
  const tokens = Array.isArray(queryTokens)
    ? queryTokens.map((t) => String(t).toLowerCase()).filter(Boolean)
    : tokenizeText(String(queryTokens || ''));

  if (!Array.isArray(docs) || docs.length === 0 || tokens.length === 0) {
    return [];
  }

  const uniqueQueryTerms = [...new Set(tokens)];
  const numDocs = docs.length;
  const docEntries = docs.map((doc) => {
    const docTokens = extractDocumentTokens(doc);
    const tf = new Map();
    for (const token of docTokens) {
      tf.set(token, (tf.get(token) || 0) + 1);
    }
    return {
      doc,
      length: docTokens.length,
      tf,
    };
  });

  const totalLength = docEntries.reduce((sum, entry) => sum + entry.length, 0);
  const avgdl = totalLength > 0 ? totalLength / numDocs : 1;

  const docFreq = new Map();
  for (const term of uniqueQueryTerms) {
    let df = 0;
    for (const entry of docEntries) {
      if (entry.tf.has(term)) df += 1;
    }
    docFreq.set(term, df);
  }

  const scored = [];
  for (const entry of docEntries) {
    let score = 0;
    const matchedTerms = [];
    for (const term of uniqueQueryTerms) {
      const freq = entry.tf.get(term) || 0;
      if (freq === 0) continue;
      matchedTerms.push(term);
      const df = docFreq.get(term) || 0;
      const idf = Math.log(1 + (numDocs - df + 0.5) / (df + 0.5));
      const numerator = freq * (k1 + 1);
      const denominator = freq + k1 * (1 - b + b * (entry.length / avgdl));
      score += idf * (numerator / denominator);
    }
    scored.push({
      doc: entry.doc,
      id: entry.doc.id,
      docKey: entry.doc.docKey ?? entry.doc.doc_key ?? entry.doc.id,
      bm25Score: Number(score.toFixed(6)),
      matchedTerms,
    });
  }

  scored.sort((a, bEntry) => {
    if (bEntry.bm25Score !== a.bm25Score) {
      return bEntry.bm25Score - a.bm25Score;
    }
    return String(a.docKey).localeCompare(String(bEntry.docKey));
  });

  return scored;
}

/**
 * Reciprocal Rank Fusion (RRF) combining BM25 lexical ranking and quantized ANN vector ranking.
 *
 * @param {Array<{ doc: Record<string, unknown>, id?: string, docKey?: string, bm25Score?: number, matchedTerms?: string[] }>} bm25Ranked
 * @param {Array<{ doc: Record<string, unknown>, id?: string, docKey?: string, vectorScore?: number }>} annRanked
 * @param {{ k?: number, lexicalWeight?: number, vectorWeight?: number }} [options]
 */
export function fuseHybridRrf(
  bm25Ranked,
  annRanked,
  { k = DEFAULT_RRF_K, lexicalWeight = 0.5, vectorWeight = 0.5 } = {},
) {
  const safeK = Math.max(1, Number(k) || DEFAULT_RRF_K);
  const lexW = Number.isFinite(Number(lexicalWeight))
    ? Number(lexicalWeight)
    : 0.5;
  const vecW = Number.isFinite(Number(vectorWeight))
    ? Number(vectorWeight)
    : 0.5;

  const fusedMap = new Map();

  const getKey = (item) =>
    String(item?.docKey ?? item?.doc?.docKey ?? item?.id ?? item?.doc?.id);

  if (Array.isArray(bm25Ranked)) {
    bm25Ranked.forEach((item, index) => {
      const key = getKey(item);
      const rank = index + 1;
      const bm25Score = Number(item.bm25Score || 0);
      const existing = fusedMap.get(key) || {
        doc: item.doc,
        id: item.id ?? item.doc?.id,
        docKey: item.docKey ?? item.doc?.docKey,
        bm25Score: 0,
        bm25Rank: null,
        vectorScore: 0,
        annRank: null,
        matchedTerms: [],
        rrfScore: 0,
      };
      existing.bm25Score = bm25Score;
      existing.bm25Rank = rank;
      existing.matchedTerms = item.matchedTerms || existing.matchedTerms;
      if (bm25Score > 0) {
        existing.rrfScore += lexW / (safeK + rank);
      }
      fusedMap.set(key, existing);
    });
  }

  if (Array.isArray(annRanked)) {
    annRanked.forEach((item, index) => {
      const key = getKey(item);
      const rank = index + 1;
      const vectorScore = Number(item.vectorScore || 0);
      const existing = fusedMap.get(key) || {
        doc: item.doc,
        id: item.id ?? item.doc?.id,
        docKey: item.docKey ?? item.doc?.docKey,
        bm25Score: 0,
        bm25Rank: null,
        vectorScore: 0,
        annRank: null,
        matchedTerms: [],
        rrfScore: 0,
      };
      existing.vectorScore = vectorScore;
      existing.annRank = rank;
      existing.rrfScore += vecW / (safeK + rank);
      fusedMap.set(key, existing);
    });
  }

  const results = [...fusedMap.values()].map((entry) => ({
    ...entry,
    rrfScore: Number(entry.rrfScore.toFixed(6)),
  }));

  results.sort((a, bEntry) => {
    if (bEntry.rrfScore !== a.rrfScore) return bEntry.rrfScore - a.rrfScore;
    if (bEntry.bm25Score !== a.bm25Score) return bEntry.bm25Score - a.bm25Score;
    if (bEntry.vectorScore !== a.vectorScore) {
      return bEntry.vectorScore - a.vectorScore;
    }
    return String(a.docKey).localeCompare(String(bEntry.docKey));
  });

  return results;
}

/**
 * Sliding-window circuit breaker (5 failures within 30s) wrapping sqliteClient.createCircuitBreaker.
 * @param {{ failureThreshold?: number, windowMs?: number }} [options]
 */
function createSlidingWindowCircuitBreaker({
  failureThreshold = 5,
  windowMs = 30_000,
} = {}) {
  const baseBreaker = createCircuitBreaker({
    failureThreshold,
    cooldownMs: windowMs,
  });
  let failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts > cutoff);
  };

  return {
    recordSuccess() {
      failureTimestamps = [];
      openUntil = 0;
      if (typeof baseBreaker.reset === 'function') {
        baseBreaker.reset();
      }
    },

    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + windowMs;
      }
      return this.snapshot(nowMs);
    },

    isOpen(nowMs = Date.now()) {
      prune(nowMs);
      return openUntil > nowMs;
    },

    snapshot(nowMs = Date.now()) {
      prune(nowMs);
      let state = 'CLOSED';
      if (openUntil > nowMs) {
        state = 'OPEN';
      } else if (openUntil > 0 && openUntil <= nowMs) {
        state = 'HALF_OPEN';
      }
      return {
        state,
        isOpen: state === 'OPEN',
        recentFailures: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil,
      };
    },

    reset() {
      failureTimestamps = [];
      openUntil = 0;
      if (typeof baseBreaker.reset === 'function') {
        baseBreaker.reset();
      }
    },
  };
}

/**
 * Format a fused result entry into the external hybrid search hit contract.
 * @param {Record<string, unknown>} entry
 */
function formatSearchHit(entry) {
  const doc = entry.doc || {};
  return {
    id: doc.id ?? entry.id,
    docKey: doc.docKey ?? entry.docKey,
    tenantId: doc.tenantId,
    title: doc.title,
    body: doc.body,
    tags: doc.tags || [],
    r22Bitmask: doc.r22Bitmask,
    checksum: doc.checksum,
    bm25Score: entry.bm25Score ?? 0,
    bm25Rank: entry.bm25Rank ?? null,
    vectorScore: entry.vectorScore ?? 0,
    annRank: entry.annRank ?? null,
    rrfScore: entry.rrfScore ?? 0,
    matchedTerms: entry.matchedTerms || [],
  };
}

/**
 * Create the Layer 2 Hybrid Lexical-Vector Search Service for R32-F14.
 *
 * Accepts either a raw SQLite DatabaseSync instance or `{ db, adapter, failureThreshold, windowMs, vectorDims }`.
 *
 * @param {import('node:sqlite').DatabaseSync | { db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF14Adapter>, failureThreshold?: number, windowMs?: number, vectorDims?: number }} dbOrOptions
 */
export function createF14Service(dbOrOptions) {
  const isOptionsObj =
    dbOrOptions &&
    typeof dbOrOptions === 'object' &&
    ('db' in dbOrOptions || 'adapter' in dbOrOptions);

  const adapter = isOptionsObj
    ? dbOrOptions.adapter || createF14Adapter(dbOrOptions.db)
    : createF14Adapter(dbOrOptions);

  const vectorDims =
    isOptionsObj && dbOrOptions.vectorDims
      ? dbOrOptions.vectorDims
      : DEFAULT_VECTOR_DIMS;

  const circuitBreaker = createSlidingWindowCircuitBreaker({
    failureThreshold: isOptionsObj ? (dbOrOptions.failureThreshold ?? 5) : 5,
    windowMs: isOptionsObj ? (dbOrOptions.windowMs ?? 30_000) : 30_000,
  });

  /**
   * Build [SES-2] degraded fallback response (lexical-only if available, else empty).
   */
  const runDegradedFallback = ({
    tenantId,
    query,
    r22Mask,
    limit,
    rrfK,
    reason,
    startMs,
  }) => {
    let candidates = [];
    let hits = [];
    let fallbackMode = 'empty';

    try {
      candidates = adapter.queryCandidates({ tenantId, r22Mask });
      const queryTokens = tokenizeText(query);
      if (queryTokens.length > 0 && candidates.length > 0) {
        const bm25Ranked = scoreBm25(queryTokens, candidates)
          .filter((item) => item.bm25Score > 0)
          .slice(0, limit);
        if (bm25Ranked.length > 0) {
          fallbackMode = 'lexical_only';
          hits = bm25Ranked.map((item, idx) =>
            formatSearchHit({
              ...item,
              bm25Rank: idx + 1,
              vectorScore: 0,
              annRank: null,
              rrfScore: Number((0.5 / (rrfK + idx + 1)).toFixed(6)),
            }),
          );
        }
      }
    } catch {
      candidates = [];
      hits = [];
      fallbackMode = 'empty';
    }

    const latencyMs = Number((performance.now() - startMs).toFixed(3));
    const snap = circuitBreaker.snapshot();

    return {
      hits,
      totalCandidates: candidates.length,
      latencyMs,
      slaCompliant: latencyMs < F14_SLA_MS,
      contract: F14_CONTRACT,
      rrfK,
      degraded: true,
      fallbackUsed: true,
      fallbackMode,
      fallbackReason: `[SES-2] ${reason}`,
      circuitState: snap.state,
    };
  };

  return {
    adapter,
    contract: F14_CONTRACT,
    eventType: F14_EVENT_TYPE,
    tableName: F14_TABLE,

    /**
     * Index (upsert) a document into gods_eye_f14_search_documents with
     * deterministic SHA-256 int8 vector quantization and content checksum.
     */
    indexDocument({
      tenantId,
      docKey,
      title,
      body = '',
      tags = [],
      vector,
      r22Bitmask = 7,
    }) {
      const textForEmbedding = `${title || ''} ${body || ''} ${
        Array.isArray(tags) ? tags.join(' ') : ''
      }`;
      const quantizedVector =
        Array.isArray(vector) && vector.length > 0
          ? normalizeInputVector(vector, vectorDims)
          : quantizeTextVector(textForEmbedding, vectorDims);

      return adapter.upsertDocument({
        tenantId,
        docKey,
        title,
        body,
        tags,
        vector: quantizedVector,
        r22Bitmask,
      });
    },

    /**
     * Delete a tenant-scoped document by docKey.
     */
    deleteDocument(tenantIdOrParams, docKey) {
      return adapter.deleteDocument(tenantIdOrParams, docKey);
    },

    /**
     * List indexed documents for a tenant.
     */
    listDocuments(tenantIdOrParams, options = {}) {
      return adapter.listDocuments(tenantIdOrParams, options);
    },

    /**
     * Execute hybrid lexical (BM25) + quantized ANN vector search fused via RRF.
     * Strictly enforces tenant_id + R22 bitmask isolation, <45ms P95 SLA tracking,
     * sliding-window circuit breaker (5 failures / 30s), and [SES-2] degraded fallback.
     */
    hybridSearch({
      tenantId,
      query = '',
      vector = null,
      r22Mask = 7,
      limit = 10,
      simulateFailure = false,
      rrfK = DEFAULT_RRF_K,
      lexicalWeight = 0.5,
      vectorWeight = 0.5,
    }) {
      const startMs = performance.now();
      const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 200);
      const safeRrfK = Math.max(1, Number(rrfK) || DEFAULT_RRF_K);

      if (circuitBreaker.isOpen()) {
        return runDegradedFallback({
          tenantId,
          query,
          r22Mask,
          limit: safeLimit,
          rrfK: safeRrfK,
          reason: 'circuit_open',
          startMs,
        });
      }

      if (simulateFailure) {
        circuitBreaker.recordFailure();
        return runDegradedFallback({
          tenantId,
          query,
          r22Mask,
          limit: safeLimit,
          rrfK: safeRrfK,
          reason: 'vector_backend_failure',
          startMs,
        });
      }

      try {
        const candidates = adapter.queryCandidates({ tenantId, r22Mask });
        const queryTokens = tokenizeText(query);
        const queryVector =
          Array.isArray(vector) && vector.length > 0
            ? normalizeInputVector(vector, vectorDims)
            : quantizeTextVector(query, vectorDims);

        const bm25Ranked = scoreBm25(queryTokens, candidates);

        const annRanked = candidates
          .map((doc) => ({
            doc,
            id: doc.id,
            docKey: doc.docKey,
            vectorScore: cosineSimilarityInt8(queryVector, doc.vector),
          }))
          .sort((a, bEntry) => {
            if (bEntry.vectorScore !== a.vectorScore) {
              return bEntry.vectorScore - a.vectorScore;
            }
            return String(a.docKey).localeCompare(String(bEntry.docKey));
          });

        const fused = fuseHybridRrf(bm25Ranked, annRanked, {
          k: safeRrfK,
          lexicalWeight,
          vectorWeight,
        });

        const hits = fused.slice(0, safeLimit).map(formatSearchHit);
        circuitBreaker.recordSuccess();

        const latencyMs = Number((performance.now() - startMs).toFixed(3));
        return {
          hits,
          totalCandidates: candidates.length,
          latencyMs,
          slaCompliant: latencyMs < F14_SLA_MS,
          contract: F14_CONTRACT,
          rrfK: safeRrfK,
          degraded: false,
          fallbackUsed: false,
          circuitState: circuitBreaker.snapshot().state,
        };
      } catch (err) {
        circuitBreaker.recordFailure();
        return runDegradedFallback({
          tenantId,
          query,
          r22Mask,
          limit: safeLimit,
          rrfK: safeRrfK,
          reason: err?.message || 'search_execution_error',
          startMs,
        });
      }
    },

    /**
     * Checkpoint CRUD delegates on gods_eye_search_sync_checkpoints_f14.
     */
    createCheckpoint(params) {
      return adapter.createCheckpoint(params);
    },

    getCheckpointById(tenantIdOrParams, id) {
      return adapter.getCheckpointById(tenantIdOrParams, id);
    },

    listCheckpoints(tenantIdOrParams, options = {}) {
      return adapter.listCheckpoints(tenantIdOrParams, options);
    },

    updateCheckpoint(params) {
      return adapter.updateCheckpoint(params);
    },

    deleteCheckpoint(tenantIdOrParams, id, actorId = 'system') {
      return adapter.deleteCheckpoint(tenantIdOrParams, id, actorId);
    },

    removeCheckpoint(tenantIdOrParams, id, actorId = 'system') {
      return adapter.removeCheckpoint(tenantIdOrParams, id, actorId);
    },

    getCircuitBreakerSnapshot() {
      return circuitBreaker.snapshot();
    },

    resetCircuitBreaker() {
      circuitBreaker.reset();
      return circuitBreaker.snapshot();
    },

    getHealth() {
      return {
        ...adapter.getHealth(),
        circuitBreaker: circuitBreaker.snapshot(),
      };
    },
  };
}
