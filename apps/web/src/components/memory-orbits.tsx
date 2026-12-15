'use client';

import '@xyflow/react/dist/style.css';
import './memory-orbits.css';
import { useCallback, useMemo, useState } from 'react';
import {
  Background, BaseEdge, Controls, EdgeLabelRenderer, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type EdgeProps, type NodeProps, type Edge, type Node,
} from '@xyflow/react';
import type { MapData } from '@/lib/memory-map';
import { EDGE_LABEL, ORBIT_TYPES, layoutOrbits, litSet, searchNodes, type OrbitNode, type OrbitType } from '@/lib/memory-orbits';

const HANDLE = { left: '50%', top: '50%', width: 1, height: 1, minWidth: 0, minHeight: 0, border: 0, background: 'transparent', opacity: 0, pointerEvents: 'none' } as const;
const TYPE = Object.fromEntries(ORBIT_TYPES.map((t) => [t.key, t])) as Record<OrbitType, (typeof ORBIT_TYPES)[number]>;
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

type OrbData = { m: OrbitNode; state: string };
function OrbNode({ data }: NodeProps<Node<OrbData>>) {
  const { m, state } = data;
  return (
    <div className={`mo-orb ${state}`} style={{ width: m.size, height: m.size, ['--c' as string]: m.color }} aria-label={`${TYPE[m.type].one}: ${m.label}`}>
      <Handle type="target" position={Position.Top} style={HANDLE} isConnectable={false} />
      <Handle type="source" position={Position.Top} style={HANDLE} isConnectable={false} />
      <span className="mo-olab">{short(m.label, 28)}</span>
    </div>
  );
}

type RingData = { radii: Record<OrbitType, number>; outer: number; count: number };
function Rings({ data }: NodeProps<Node<RingData>>) {
  const R = data.outer + 40;
  return (
    <svg width={2 * R} height={2 * R} viewBox={`${-R} ${-R} ${2 * R} ${2 * R}`} style={{ overflow: 'visible', display: 'block' }}>
      <defs>
        <radialGradient id="mo-sun"><stop offset="0" stopColor="#c7d2fe" stopOpacity="0.9" /><stop offset="0.35" stopColor="#6366f1" stopOpacity="0.35" /><stop offset="1" stopColor="#6366f1" stopOpacity="0" /></radialGradient>
      </defs>
      {ORBIT_TYPES.map((t) => (
        <g key={t.key}>
          <circle r={data.radii[t.key]} fill="none" stroke={t.color} strokeOpacity="0.2" strokeDasharray="2 6" />
          <text y={-data.radii[t.key] + 4} fill={t.color} fontSize="12" fontWeight="500" textAnchor="middle" opacity="0.85">{t.name}</text>
        </g>
      ))}
      <circle r="100" fill="url(#mo-sun)" />
      <circle r="42" fill="#0d1222" stroke="#8b9cff" strokeOpacity="0.5" />
      <text y="-3" textAnchor="middle" fill="#e7eaf3" fontSize="13" fontWeight="600">Agent</text>
      <text y="14" textAnchor="middle" fill="#8b94a8" fontSize="11">{data.count} memories</text>
    </svg>
  );
}

type ArcData = { color: string; rel: string; state: string };
function Arc({ id, sourceX: sx, sourceY: sy, targetX: tx, targetY: ty, data }: EdgeProps<Edge<ArcData>>) {
  const d = data!;
  const mx = (sx + tx) / 2, my = (sy + ty) / 2, dx = tx - sx, dy = ty - sy;
  const qx = mx - dy * 0.18, qy = my + dx * 0.18;
  const lx = 0.25 * sx + 0.5 * qx + 0.25 * tx, ly = 0.25 * sy + 0.5 * qy + 0.25 * ty;
  const hi = d.state === 'hi';
  return (
    <>
      <BaseEdge id={id} path={`M${sx},${sy} Q${qx},${qy} ${tx},${ty}`}
        style={{ stroke: hi ? d.color : '#7d879c', strokeWidth: hi ? 1.8 : 1, opacity: hi ? 0.9 : d.state === 'dim' ? 0.05 : 0.22 }} />
      {hi && (
        <EdgeLabelRenderer>
          <div className="mo-elab" style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}>{d.rel}</div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const NODE_TYPES = { orb: OrbNode, rings: Rings };
const EDGE_TYPES = { arc: Arc };

function Graph({ data }: { data: MapData }) {
  const layout = useMemo(() => layoutOrbits(data), [data]);
  const byId = useMemo(() => new Map(layout.nodes.map((n) => [n.id, n])), [layout]);
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [hidden, setHidden] = useState<Set<OrbitType>>(new Set());
  const { setCenter } = useReactFlow();
  const focus = hover ?? sel;
  const lit = useMemo(() => litSet(focus, layout.neighbours), [focus, layout]);
  const matches = useMemo(() => searchNodes(layout.nodes, query), [layout, query]);
  const counts = useMemo(() => Object.fromEntries(ORBIT_TYPES.map((t) => [t.key, layout.nodes.filter((n) => n.type === t.key).length])), [layout]);

  const nodes = useMemo<Node[]>(() => [
    { id: 'rings', type: 'rings', position: { x: 0, y: 0 }, data: { radii: layout.radii, outer: layout.outer, count: layout.nodes.length }, draggable: false, selectable: false, focusable: false, zIndex: -1, className: 'deco' },
    ...layout.nodes.filter((m) => !hidden.has(m.type)).map<Node>((m) => {
      const base = !lit ? '' : m.id === focus ? 'focus hi' : lit.has(m.id) ? 'hi' : 'dim';
      const state = [base, matches.has(m.id) ? 'match' : ''].filter(Boolean).join(' ') || (matches.size ? 'dim' : '');
      return { id: m.id, type: 'orb', zIndex: 2, position: { x: m.x, y: m.y }, data: { m, state }, draggable: false };
    }),
  ], [layout, lit, focus, matches, hidden]);

  const edges = useMemo<Edge[]>(() => data.edges
    .filter((e) => byId.has(e.from) && byId.has(e.to) && !hidden.has(byId.get(e.from)!.type) && !hidden.has(byId.get(e.to)!.type))
    .map((e, i) => {
      const on = !!lit && (e.from === focus || e.to === focus);
      return { id: `e${i}`, source: e.from, target: e.to, type: 'arc', selectable: false, focusable: false, zIndex: on ? 1 : 0,
        data: { color: byId.get(e.from)!.color, rel: EDGE_LABEL[e.kind], state: !lit ? '' : on ? 'hi' : 'dim' } };
    }), [data, byId, lit, focus, hidden]);

  const reduce = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const jump = useCallback((id: string) => {
    setSel(id);
    const n = byId.get(id);
    if (n) void setCenter(n.x, n.y, { zoom: 1.2, duration: reduce() ? 0 : 500 });
  }, [byId, setCenter]);

  const sorted = (id: string) => [...(layout.neighbours.get(id) ?? [])].map((o) => byId.get(o)!).filter(Boolean);
  const selected = sel ? byId.get(sel) : null;
  const linkRel = (id: string, other: string) => {
    const e = data.edges.find((x) => (x.from === id && x.to === other) || (x.from === other && x.to === id));
    return e ? EDGE_LABEL[e.kind] : '';
  };

  return (
    <div className={`mo${selected ? ' open' : ''}`}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} nodeOrigin={[0.5, 0.5]}
        fitView fitViewOptions={{ padding: 0.08 }} minZoom={0.1} maxZoom={3}
        nodesConnectable={false} nodesDraggable={false} elementsSelectable={false}
        onNodeMouseEnter={(_, n) => n.type === 'orb' && setHover(n.id)} onNodeMouseLeave={() => setHover(null)}
        onNodeClick={(_, n) => n.type === 'orb' && setSel(n.id)} onPaneClick={() => setSel(null)}>
        <Background color="#141a28" gap={32} size={1} />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      <input className="mo-search" type="search" placeholder="Search memories…" aria-label="Search memories" value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && matches.size) jump([...matches][0]!); }} />
      <div className="mo-legend">
        {ORBIT_TYPES.map((t) => (
          <button key={t.key} className={`mo-chip${hidden.has(t.key) ? ' off' : ''}`} aria-pressed={!hidden.has(t.key)}
            onClick={() => setHidden((h) => { const s = new Set(h); if (s.has(t.key)) s.delete(t.key); else s.add(t.key); return s; })}>
            <i style={{ background: t.color, boxShadow: `0 0 10px ${t.color}` }} />{t.name}<b>{counts[t.key]}</b>
          </button>
        ))}
      </div>
      {query.trim() && <span className="sr-only" role="status" style={{ position: 'absolute', left: -9999 }}>{matches.size} matches</span>}
      {selected && (
        <aside className="mo-panel" aria-label="Memory details">
          <button className="mo-x" onClick={() => setSel(null)} aria-label="Close details">×</button>
          <div className="mo-ct"><i style={{ background: selected.color, boxShadow: `0 0 8px ${selected.color}` }} />{TYPE[selected.type].one} · {selected.degree} links</div>
          <h4>{selected.label}</h4>
          <h5>Connected memories</h5>
          {selected.degree === 0 ? <p className="mo-ct">No links yet.</p> : (
            <ul>
              {sorted(selected.id).map((o) => (
                <li key={o.id}><button onClick={() => jump(o.id)}><i style={{ background: o.color }} /><span title={o.label}>{o.label}</span><em>{linkRel(selected.id, o.id)}</em></button></li>
              ))}
            </ul>
          )}
        </aside>
      )}
    </div>
  );
}

export function MemoryOrbits({ data }: { data: MapData }) {
  return <ReactFlowProvider><Graph data={data} /></ReactFlowProvider>;
}
