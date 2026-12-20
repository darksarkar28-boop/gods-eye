import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  F28_TABLE,
  F28_CONTRACT,
  F28_EVENT_TYPE,
  createF28Adapter,
} from './r42_lightrag_multi_hop_context_enrichment_adapter.js';
import { sha256Json } from '../../core/db/sqliteClient.js';

export { F28_TABLE, F28_CONTRACT, F28_EVENT_TYPE };

const SLA_P95_MS = 200;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;

/**
 * Create a typed HTTP-friendly domain error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 */
function createDomainError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Tokenize arbitrary text into normalized lowercase lexical tokens.
 * @param {unknown} text
 * @returns {string[]}
 */
function tokenize(text) {
  if (text === null || text === undefined) return [];
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 0);
}

/**
 * Compute real SHA-256 hex digest using node:crypto.
 * @param {unknown} value
 * @returns {string}
 */
function sha256Hex(value) {
  return crypto
    .createHash('sha256')
    .update(String(value), 'utf8')
    .digest('hex');
}

/**
 * Sliding-window circuit breaker (5 failures within 30s window).
 */
function createSlidingWindowBreaker({
  failureThreshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
} = {}) {
  const failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    while (failureTimestamps.length > 0 && failureTimestamps[0] <= cutoff) {
      failureTimestamps.shift();
    }
  };

  return {
    isOpen(nowMs = Date.now()) {
      prune(nowMs);
      return openUntil > nowMs;
    },

    recordSuccess() {
      failureTimestamps.length = 0;
      openUntil = 0;
    },

    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + windowMs;
      }
    },

    snapshot(nowMs = Date.now()) {
      prune(nowMs);
      const state =
        openUntil > nowMs
          ? 'OPEN'
          : openUntil > 0 && openUntil <= nowMs
            ? 'HALF_OPEN'
            : 'CLOSED';
      return {
        state,
        failureCount: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
      };
    },
  };
}

/**
 * Kahn's algorithm topological sort and cycle detector for directed graphs.
 * @param {Array<string | { nodeId?: string, node_id?: string, id?: string }>} nodes
 * @param {Array<{ sourceNodeId?: string, source_node_id?: string, source?: string, targetNodeId?: string, target_node_id?: string, target?: string }>} edges
 * @returns {{ acyclic: boolean, topologicalOrder: string[], cycleNodes: string[] }}
 */
export function validateGraphDag(nodes = [], edges = []) {
  const nodeSet = new Set();

  for (const node of nodes) {
    const id =
      typeof node === 'string'
        ? node
        : node?.nodeId || node?.node_id || node?.id;
    if (id) nodeSet.add(String(id));
  }

  const normalizedEdges = [];
  for (const edge of edges) {
    const source = edge?.sourceNodeId || edge?.source_node_id || edge?.source;
    const target = edge?.targetNodeId || edge?.target_node_id || edge?.target;
    if (!source || !target) continue;
    const src = String(source);
    const dst = String(target);
    nodeSet.add(src);
    nodeSet.add(dst);
    normalizedEdges.push([src, dst]);
  }

  const allNodes = Array.from(nodeSet).sort();
  const inDegree = new Map();
  const adjacency = new Map();

  for (const id of allNodes) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  for (const [src, dst] of normalizedEdges) {
    adjacency.get(src).push(dst);
    inDegree.set(dst, inDegree.get(dst) + 1);
  }

  const queue = [];
  for (const id of allNodes) {
    if (inDegree.get(id) === 0) {
      queue.push(id);
    }
  }

  const topologicalOrder = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    topologicalOrder.push(current);
    for (const neighbor of adjacency.get(current)) {
      const nextDegree = inDegree.get(neighbor) - 1;
      inDegree.set(neighbor, nextDegree);
      if (nextDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  const visited = new Set(topologicalOrder);
  const cycleNodes = allNodes.filter((id) => !visited.has(id));

  return {
    acyclic: cycleNodes.length === 0,
    topologicalOrder,
    cycleNodes,
  };
}

/**
 * Score a node against query tokens using lexical TF-overlap and entity type match.
 * @param {object} node
 * @param {string[]} queryTokens
 * @returns {number}
 */
function scoreNodeLexically(node, queryTokens) {
  if (queryTokens.length === 0) return 0;
  const nodeTokens = Array.isArray(node.tokens) ? node.tokens : [];
  const tf = new Map();
  for (const tok of nodeTokens) {
    tf.set(tok, (tf.get(tok) || 0) + 1);
  }

  const entityTypeTokens = new Set(tokenize(node.entityType));
  let score = 0;
  const uniqueQueryTokens = new Set(queryTokens);

  for (const qt of uniqueQueryTokens) {
    const count = tf.get(qt) || 0;
    if (count > 0) {
      score += 1 + Math.log1p(count);
    }
    if (entityTypeTokens.has(qt)) {
      score += 1.5;
    }
  }

  return Number(score.toFixed(6));
}

/**
 * Layer 2 domain service for R32-F28 (R42 LightRAG Multi-Hop Context Enrichment).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF28Service(db) {
  const adapter = createF28Adapter(db);
  const { repo } = adapter;
  const breaker = createSlidingWindowBreaker();

  /**
   * Lexical scoring + fallback context assembly ([SES-2] degraded path).
   */
  const runDegradedLexicalFallback = (tenantId, graphId, query, topK) => {
    const queryTokens = tokenize(query);
    const nodes = adapter.listNodes({ tenantId, graphId });
    const seedNodes = nodes
      .map((node) => ({
        nodeId: node.nodeId,
        label: node.label,
        entityType: node.entityType,
        score: scoreNodeLexically(node, queryTokens),
        properties: node.properties,
      }))
      .filter((n) => n.score > 0 || queryTokens.length === 0)
      .sort((a, b) => b.score - a.score || a.nodeId.localeCompare(b.nodeId))
      .slice(0, topK);

    const enrichedContext = seedNodes
      .map((n) => `[${n.entityType}] ${n.label} (${n.nodeId})`)
      .join(' | ');

    return { seedNodes, hops: [], enrichedContext };
  };

  return {
    list(tenantId, opts = {}) {
      return repo.list({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit ?? 50,
        offset: opts.offset ?? 0,
      });
    },

    get(tenantId, id) {
      return repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const idempotencyKey = opts.idempotencyKey || input.idempotencyKey;
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }

      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) {
        throw createDomainError(
          'Field "title" is required and must be a non-empty string',
          400,
          'VALIDATION_ERROR',
        );
      }

      const payload =
        input.payload && typeof input.payload === 'object' ? input.payload : {};
      const status = input.status || 'active';

      const result = repo.create({
        tenantId,
        id: input.id || crypto.randomUUID(),
        title,
        status,
        payload,
        actorId,
      });

      if (idempotencyKey) {
        repo.saveIdempotent({
          tenantId,
          idempotencyKey,
          response: result.record,
        });
      }

      return result.record;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? opts.expectedVersion
          : patch.expectedVersion;

      const result = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: patch.title,
        status: patch.status,
        payload: patch.payload,
        actorId,
      });

      return result.record;
    },

    remove(tenantId, id, actorId = 'system') {
      const deleted = repo.delete({ tenantId, id, actorId });
      const cascaded = adapter.deleteGraphData({ tenantId, graphId: id });
      return { ...deleted, ...cascaded };
    },

    validateGraphDag,

    ingestEntities(
      tenantId,
      actorId,
      { graphId, entities = [], edges = [], enforceDag = false } = {},
    ) {
      if (!graphId || typeof graphId !== 'string' || !graphId.trim()) {
        throw createDomainError(
          'Field "graphId" is required and must be a non-empty string',
          400,
          'VALIDATION_ERROR',
        );
      }
      const cleanGraphId = graphId.trim();
      const now = new Date().toISOString();

      const normalizedNodes = entities.map((entity) => {
        const nodeId = String(
          entity.nodeId || entity.node_id || entity.id || '',
        ).trim();
        if (!nodeId) {
          throw createDomainError(
            'Each entity must include a non-empty "nodeId" or "id"',
            400,
            'VALIDATION_ERROR',
          );
        }
        const label = String(entity.label || entity.name || nodeId);
        const entityType = String(
          entity.entityType || entity.entity_type || entity.type || 'entity',
        );
        const properties =
          entity.properties && typeof entity.properties === 'object'
            ? entity.properties
            : {};
        const tokens = tokenize(
          [label, entityType, nodeId, JSON.stringify(properties)].join(' '),
        );
        const checksum = sha256Json({
          tenantId,
          graphId: cleanGraphId,
          nodeId,
          label,
          entityType,
          properties,
        });
        return {
          tenantId,
          graphId: cleanGraphId,
          nodeId,
          label,
          entityType,
          properties,
          tokens,
          checksum,
          updatedAt: now,
        };
      });

      const normalizedEdges = edges.map((edge) => {
        const sourceNodeId = String(
          edge.sourceNodeId || edge.source_node_id || edge.source || '',
        ).trim();
        const targetNodeId = String(
          edge.targetNodeId || edge.target_node_id || edge.target || '',
        ).trim();
        if (!sourceNodeId || !targetNodeId) {
          throw createDomainError(
            'Each edge must include non-empty "sourceNodeId" and "targetNodeId"',
            400,
            'VALIDATION_ERROR',
          );
        }
        const relation = String(edge.relation || edge.type || 'related_to');
        const weight =
          Number.isFinite(Number(edge.weight)) && Number(edge.weight) > 0
            ? Number(edge.weight)
            : 1.0;
        const properties =
          edge.properties && typeof edge.properties === 'object'
            ? edge.properties
            : {};
        const edgeId = String(
          edge.edgeId ||
            edge.edge_id ||
            edge.id ||
            `edge_${sha256Hex(`${sourceNodeId}:${relation}:${targetNodeId}`).slice(0, 16)}`,
        );
        return {
          tenantId,
          graphId: cleanGraphId,
          edgeId,
          sourceNodeId,
          targetNodeId,
          relation,
          weight,
          properties,
          createdAt: now,
        };
      });

      let dagCheck = null;
      if (enforceDag) {
        const existingNodes = adapter.listNodes({
          tenantId,
          graphId: cleanGraphId,
        });
        const existingEdges = adapter.listEdges({
          tenantId,
          graphId: cleanGraphId,
        });

        const mergedNodesMap = new Map();
        for (const n of existingNodes) mergedNodesMap.set(n.nodeId, n);
        for (const n of normalizedNodes) mergedNodesMap.set(n.nodeId, n);

        const mergedEdgesMap = new Map();
        for (const e of existingEdges) mergedEdgesMap.set(e.edgeId, e);
        for (const e of normalizedEdges) mergedEdgesMap.set(e.edgeId, e);

        dagCheck = validateGraphDag(
          Array.from(mergedNodesMap.values()),
          Array.from(mergedEdgesMap.values()),
        );

        if (!dagCheck.acyclic) {
          throw createDomainError(
            `Graph cycle detected involving nodes: ${dagCheck.cycleNodes.join(', ')}`,
            400,
            'CYCLE_DETECTED',
          );
        }
      }

      for (const node of normalizedNodes) {
        adapter.upsertNode(node);
      }
      for (const edge of normalizedEdges) {
        adapter.upsertEdge(edge);
      }

      const checksum = sha256Json({
        tenantId,
        graphId: cleanGraphId,
        nodeChecksums: normalizedNodes.map((n) => n.checksum),
        edgeIds: normalizedEdges.map((e) => e.edgeId),
      });

      repo.recordUsage({
        tenantId,
        actorId: actorId || 'system',
        action: 'ingest_entities',
        units: normalizedNodes.length + normalizedEdges.length,
        latencyMs: 0,
        fallbackUsed: false,
      });

      return {
        graphId: cleanGraphId,
        nodesUpserted: normalizedNodes.length,
        edgesUpserted: normalizedEdges.length,
        dagCheck,
        checksum,
      };
    },

    queryMultiHop(
      tenantId,
      {
        graphId,
        query = '',
        maxHops = 2,
        topK = 5,
        simulateFailure = false,
      } = {},
    ) {
      const startedAt = performance.now();
      const clampedHops = Math.min(Math.max(Number(maxHops) || 2, 1), 3);
      const safeTopK = Math.min(Math.max(Number(topK) || 5, 1), 50);

      if (!graphId || typeof graphId !== 'string' || !graphId.trim()) {
        throw createDomainError(
          'Field "graphId" is required and must be a non-empty string',
          400,
          'VALIDATION_ERROR',
        );
      }
      const cleanGraphId = graphId.trim();

      const executePrimary = () => {
        if (simulateFailure) {
          throw createDomainError(
            'Simulated graph retrieval failure',
            503,
            'SIMULATED_FAILURE',
          );
        }

        const queryTokens = tokenize(query);
        const allNodes = adapter.listNodes({ tenantId, graphId: cleanGraphId });
        const nodeMap = new Map(allNodes.map((n) => [n.nodeId, n]));

        const scoredSeeds = allNodes
          .map((node) => ({
            nodeId: node.nodeId,
            label: node.label,
            entityType: node.entityType,
            score: scoreNodeLexically(node, queryTokens),
            properties: node.properties,
          }))
          .filter((n) => n.score > 0 || queryTokens.length === 0)
          .sort((a, b) => b.score - a.score || a.nodeId.localeCompare(b.nodeId))
          .slice(0, safeTopK);

        if (scoredSeeds.length === 0) {
          return {
            seedNodes: [],
            hops: [],
            enrichedContext: '',
          };
        }

        const visitedNodes = new Set(scoredSeeds.map((s) => s.nodeId));
        let frontier = scoredSeeds.map((s) => ({
          nodeId: s.nodeId,
          path: [s.nodeId],
          cumulativeWeight: s.score > 0 ? s.score : 1.0,
        }));

        const hops = [];
        for (let hop = 1; hop <= clampedHops; hop++) {
          const frontierIds = Array.from(
            new Set(frontier.map((f) => f.nodeId)),
          );
          if (frontierIds.length === 0) break;

          const neighborEdges = adapter.getNeighborEdges({
            tenantId,
            graphId: cleanGraphId,
            nodeIds: frontierIds,
          });

          const nextFrontier = [];
          const hopPaths = [];

          for (const current of frontier) {
            for (const edge of neighborEdges) {
              const isOutgoing = edge.sourceNodeId === current.nodeId;
              const isIncoming = edge.targetNodeId === current.nodeId;
              if (!isOutgoing && !isIncoming) continue;

              const nextNodeId = isOutgoing
                ? edge.targetNodeId
                : edge.sourceNodeId;
              if (current.path.includes(nextNodeId)) continue;

              const nextWeight = Number(
                (current.cumulativeWeight * Number(edge.weight || 1.0)).toFixed(
                  6,
                ),
              );
              const nextPath = [...current.path, nextNodeId];
              const targetNode = nodeMap.get(nextNodeId);

              hopPaths.push({
                hop,
                edgeId: edge.edgeId,
                direction: isOutgoing ? 'outgoing' : 'incoming',
                fromNodeId: current.nodeId,
                toNodeId: nextNodeId,
                toLabel: targetNode ? targetNode.label : nextNodeId,
                toEntityType: targetNode ? targetNode.entityType : 'unknown',
                relation: edge.relation,
                edgeWeight: Number(edge.weight || 1.0),
                cumulativeWeight: nextWeight,
                path: nextPath,
              });

              if (!visitedNodes.has(nextNodeId)) {
                visitedNodes.add(nextNodeId);
                nextFrontier.push({
                  nodeId: nextNodeId,
                  path: nextPath,
                  cumulativeWeight: nextWeight,
                });
              }
            }
          }

          hopPaths.sort(
            (a, b) =>
              b.cumulativeWeight - a.cumulativeWeight ||
              a.edgeId.localeCompare(b.edgeId),
          );

          if (hopPaths.length > 0) {
            hops.push(...hopPaths);
          }

          frontier = nextFrontier;
        }

        const contextParts = [];
        for (const s of scoredSeeds) {
          contextParts.push(`[${s.entityType}] ${s.label} (${s.nodeId})`);
        }
        for (const h of hops) {
          contextParts.push(
            `hop=${h.hop}: ${h.fromNodeId} -(${h.relation}, w=${h.cumulativeWeight})-> ${h.toNodeId} [${h.toEntityType}] ${h.toLabel}`,
          );
        }

        return {
          seedNodes: scoredSeeds,
          hops,
          enrichedContext: contextParts.join(' | '),
        };
      };

      const nowMs = Date.now();
      let degraded = false;
      let result;

      if (breaker.isOpen(nowMs)) {
        degraded = true;
        result = runDegradedLexicalFallback(
          tenantId,
          cleanGraphId,
          query,
          safeTopK,
        );
      } else {
        try {
          result = executePrimary();
          breaker.recordSuccess();
        } catch {
          breaker.recordFailure(nowMs);
          degraded = true;
          result = runDegradedLexicalFallback(
            tenantId,
            cleanGraphId,
            query,
            safeTopK,
          );
        }
      }

      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      const slaMet = latencyMs < SLA_P95_MS;

      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'query_multi_hop',
        units: 1,
        latencyMs,
        fallbackUsed: degraded,
      });

      return {
        graphId: cleanGraphId,
        query,
        maxHops: clampedHops,
        seedNodes: result.seedNodes,
        hops: result.hops,
        enrichedContext: result.enrichedContext,
        latencyMs,
        slaMet,
        degraded,
      };
    },

    getTelemetry(tenantId) {
      const { nodeCount, edgeCount } = adapter.getCounts({ tenantId });
      return {
        featureId: 'R32-F28',
        contract: F28_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        nodeCount,
        edgeCount,
      };
    },
  };
}
