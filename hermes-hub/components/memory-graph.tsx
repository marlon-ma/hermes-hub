"use client";

import { useMemo } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import type { DistilledMemory } from "@/components/memory-workspace";
import "../app/styles/memory-graph.css";

const KIND_COLORS: Record<string, string> = {
  decision: "#2f9e6e",
  fact: "#7f8db0",
  other: "#9aa0a6",
  preference: "#c47fd6",
  project: "#4f9ee8",
};

const ENTITY_COLORS: Record<string, string> = {
  organization: "#4f9ee8",
  other: "#9aa0a6",
  person: "#e08a3c",
  place: "#c47fd6",
  project: "#2f9e6e",
  tool: "#d65a5a",
  topic: "#7f8db0",
};

export type GraphEntity = {
  degree: number;
  id: string;
  importance: number;
  memoryCount: number;
  memoryIds: string[];
  name: string;
  type: string;
};

export type GraphRelation = {
  confidence: number;
  id: string;
  object: string;
  objectId: string;
  predicate: string;
  strength: number;
  subject: string;
  subjectId: string;
};

export type MemoryGraphData = {
  entities: GraphEntity[];
  memories: { content: string; id: string; importance: number; kind: string }[];
  relations: GraphRelation[];
};

type EntityNodeData = {
  color: string;
  entity: GraphEntity;
};

type MemoryNodeData = {
  color: string;
  memory: DistilledMemory;
};

type EntityNode = Node<EntityNodeData, "entity">;
type MemoryNode = Node<MemoryNodeData, "memory">;

function EntityNodeView({ data }: NodeProps<EntityNode>) {
  // Neural-network style: small glowing dots. Size still encodes importance
  // and connectivity, but stays within a tight 4-13px range so 300 entities
  // read as a dense point cloud instead of overlapping blobs.
  const radius = 4 + Math.min(6, data.entity.degree) * 0.8 + data.entity.importance * 1.1;
  return (
    <div
      className="memory-graph-node"
      style={{
        width: radius * 2,
        height: radius * 2,
        background: data.color,
        boxShadow: `0 0 0 1px ${colorMix(data.color)}, 0 0 ${8 + radius}px color-mix(in srgb, ${data.color} 65%, transparent)`,
      }}
      title={`${data.entity.name} · ${data.entity.memoryCount} ${data.entity.memoryCount === 1 ? "memory" : "memories"}`}
    >
      {/* React Flow needs declared handles to draw edges between custom nodes;
          they are invisible here — the dot itself is the visual node. */}
      <Handle position={Position.Left} style={{ opacity: 0 }} type="target" />
      <Handle position={Position.Right} style={{ opacity: 0 }} type="source" />
      <span className="memory-graph-entity-label">{data.entity.name}</span>
    </div>
  );
}

function colorMix(color: string): string {
  return `color-mix(in srgb, ${color} 80%, white)`;
}

function MemoryNodeView({ data }: NodeProps<MemoryNode>) {
  // Fallback memories use the same small-dot language as entity nodes so the
  // view never flashes between two different node styles.
  const radius = 4 + (data.memory.importance ?? 1) * 1.2;
  return (
    <div
      className="memory-graph-node"
      style={{
        width: radius * 2,
        height: radius * 2,
        background: data.color,
        boxShadow: `0 0 0 1px ${colorMix(data.color)}, 0 0 ${8 + radius}px color-mix(in srgb, ${data.color} 65%, transparent)`,
      }}
      title={data.memory.content}
    >
      <Handle position={Position.Left} style={{ opacity: 0 }} type="target" />
      <Handle position={Position.Right} style={{ opacity: 0 }} type="source" />
      <span className="memory-graph-node-label">{data.memory.content}</span>
    </div>
  );
}

const nodeTypes = { entity: EntityNodeView, memory: MemoryNodeView };

function tokenSet(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9一-鿿]+/).filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;
  return overlap / Math.min(a.size, b.size);
}

function convIdOf(memory: DistilledMemory): string | null {
  const match = memory.sourceAnchor?.match(/archive:\/\/([0-9a-fA-F-]{32,40})/);
  return match ? match[1] : null;
}

/** Cheap force-directed layout: repulsion + edge springs + center gravity. */
function layout(
  items: { id: string }[],
  edges: Edge[],
): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {};
  // Tighter spread than before: with small dots, a dense cloud reads better
  // than a sparse ring and fitView still lets the user zoom into clusters.
  const radius = Math.max(110, Math.sqrt(items.length) * 42);
  items.forEach((item, index) => {
    const angle = (index / Math.max(1, items.length)) * Math.PI * 2;
    positions[item.id] = {
      x: Math.cos(angle) * radius * (0.6 + Math.random() * 0.4),
      y: Math.sin(angle) * radius * (0.6 + Math.random() * 0.4),
    };
  });
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    const a = String(edge.source);
    const b = String(edge.target);
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    if (!adjacency.has(b)) adjacency.set(b, new Set());
    adjacency.get(a)!.add(b);
    adjacency.get(b)!.add(a);
  }
  for (let iteration = 0; iteration < 160; iteration += 1) {
    const forces: Record<string, { x: number; y: number }> = {};
    for (const item of items) forces[item.id] = { x: 0, y: 0 };
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = positions[items[i].id];
        const b = positions[items[j].id];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const force = 1600 / (dist * dist);
        forces[items[i].id].x += (dx / dist) * force;
        forces[items[i].id].y += (dy / dist) * force;
        forces[items[j].id].x -= (dx / dist) * force;
        forces[items[j].id].y -= (dy / dist) * force;
      }
    }
    for (const item of items) {
      const connected = adjacency.get(item.id) ?? new Set();
      for (const neighborId of connected) {
        const a = positions[item.id];
        const b = positions[neighborId];
        if (!b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const force = dist * 0.012;
        forces[item.id].x += (dx / dist) * force;
        forces[item.id].y += (dy / dist) * force;
      }
      const gravity = 0.018;
      forces[item.id].x -= positions[item.id].x * gravity;
      forces[item.id].y -= positions[item.id].y * gravity;
    }
    for (const item of items) {
      positions[item.id].x += forces[item.id].x;
      positions[item.id].y += forces[item.id].y;
    }
  }
  return positions;
}

/** Legacy fallback edges when the graph layer has no entities yet. */
function memoryFallbackEdges(memories: DistilledMemory[]): Edge[] {
  const edgeMap = new Map<string, number>();
  const bump = (a: string, b: string, strength: number) => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    edgeMap.set(key, Math.min(1, (edgeMap.get(key) ?? 0) + strength));
  };
  const byConv = new Map<string, DistilledMemory[]>();
  const byJob = new Map<string, DistilledMemory[]>();
  const tokens = new Map<string, Set<string>>();
  for (const memory of memories) {
    const conv = convIdOf(memory);
    if (conv) {
      const list = byConv.get(conv) ?? [];
      list.push(memory);
      byConv.set(conv, list);
    }
    const job = memory.jobId;
    if (job) {
      const list = byJob.get(job) ?? [];
      list.push(memory);
      byJob.set(job, list);
    }
    tokens.set(memory.id, tokenSet(memory.content));
  }
  for (const list of byConv.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) bump(list[i].id, list[j].id, 1);
    }
  }
  for (const list of byJob.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) bump(list[i].id, list[j].id, 0.55);
    }
  }
  for (let i = 0; i < memories.length; i += 1) {
    for (let j = i + 1; j < memories.length; j += 1) {
      const similarity = jaccard(tokens.get(memories[i].id)!, tokens.get(memories[j].id)!);
      if (similarity >= 0.28) bump(memories[i].id, memories[j].id, 0.45 * similarity);
    }
  }
  return [...edgeMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(20, memories.length * 2))
    .map(([key, strength]) => {
      const [source, target] = key.split("|");
      return {
        animated: strength >= 0.9,
        id: `edge-${key}`,
        source,
        style: {
          opacity: 0.18 + strength * 0.55,
          stroke: strength >= 0.9 ? "#4f9ee8" : "#8b93a7",
          strokeWidth: 1 + strength,
        },
        target,
      };
    });
}

export function MemoryGraph({
  graph,
  loading,
  memories,
  onOpenEntity,
  onOpenSource,
  showEdges = true,
}: {
  /** Entity-relation data from /api/personal/memory-graph. Null before load. */
  graph: MemoryGraphData | null;
  /** True while the graph endpoint is being fetched; suppresses the fallback
   *  so the view does not flash big memory dots before the entity cloud. */
  loading?: boolean;
  memories: DistilledMemory[];
  onOpenEntity?: (entity: GraphEntity) => void;
  onOpenSource: (memory: DistilledMemory) => void;
  /** Neural-net view: dots with no edges, or with relation links. */
  showEdges?: boolean;
}) {
  const entityMode = Boolean(graph && graph.entities.length > 0);
  const { nodes, edges } = useMemo<{
    edges: Edge[];
    nodes: Array<EntityNode | MemoryNode>;
  }>(() => {
    if (entityMode && graph) {
      const nodeList: EntityNode[] = graph.entities.map((entity) => ({
        data: {
          color: ENTITY_COLORS[entity.type] ?? ENTITY_COLORS.other,
          entity,
        },
        id: entity.id,
        position: { x: 0, y: 0 },
        type: "entity",
      }));
      const entityIds = new Set(graph.entities.map((entity) => entity.id));
      const edgeList: Edge[] = showEdges
        ? graph.relations
          .filter(
            (relation) =>
              entityIds.has(relation.subjectId) && entityIds.has(relation.objectId),
          )
          .map((relation) => ({
            animated: relation.strength >= 10,
            id: relation.id,
            source: relation.subjectId,
            type: "default" as const,
            style: {
              opacity: 0.22 + Math.min(0.35, relation.strength * 0.04),
              stroke: relation.strength >= 3 ? "#3d9b72" : "#7f8db0",
              strokeWidth: 0.6 + Math.min(1.1, relation.strength * 0.12),
            },
            target: relation.objectId,
          }))
        : [];
      const positions = layout(nodeList, edgeList);
      for (const node of nodeList) {
        node.position = positions[node.id] ?? { x: 0, y: 0 };
      }
      return { nodes: nodeList, edges: edgeList };
    }

    const nodeList: MemoryNode[] = memories.map((memory) => ({
      data: {
        color: KIND_COLORS[memory.kind] ?? KIND_COLORS.other,
        memory,
      },
      id: memory.id,
      position: { x: 0, y: 0 },
      type: "memory",
    }));
    const edgeList = memoryFallbackEdges(memories);
    const positions = layout(memories, edgeList);
    for (const node of nodeList) {
      node.position = positions[node.id] ?? { x: 0, y: 0 };
    }
    return { nodes: nodeList, edges: edgeList };
  }, [entityMode, graph, memories, showEdges]);

  return (
    <div className="memory-graph" aria-label="Memory graph">
      {loading && !entityMode ? (
        <div className="memory-graph-loading">
          <span className="memory-graph-loading-dot" />
          <span>Building memory graph…</span>
        </div>
      ) : null}
      <ReactFlow
        className={loading && !entityMode ? "memory-graph-flow-hidden" : undefined}
        edges={edges}
        fitView
        fitViewOptions={{ padding: 0.18 }}
        minZoom={0.25}
        nodeTypes={nodeTypes}
        nodes={nodes}
        onNodeClick={(_, node) => {
          const entityData = (node.data as { entity?: GraphEntity } | undefined)?.entity;
          if (entityData) {
            if (onOpenEntity) onOpenEntity(entityData);
            return;
          }
          const memoryData = (node.data as { memory?: DistilledMemory } | undefined)?.memory;
          if (memoryData) onOpenSource(memoryData);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <Background color="#8b93a7" gap={22} size={1} variant={BackgroundVariant.Dots} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

export default MemoryGraph;
