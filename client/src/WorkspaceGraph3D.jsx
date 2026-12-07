import React, { useEffect, useMemo, useRef, useState } from 'react';
import ForceGraph3D from '3d-force-graph';
import { CanvasTexture, Color, Group, Mesh, MeshBasicMaterial, SphereGeometry, Sprite, SpriteMaterial, AdditiveBlending } from 'three';
import { subscribeVaultEvents } from './live-sync.mjs';
import { savedHere } from './desktop-bridge.mjs';

const DAY = 86400000;
// One colour per usage source; every MCP client reports as `mcp`. Agent writes are logged with
// their source; WRITE_COLOR is only for vault changes no agent logged (Obsidian, other editors).
export const AGENT_COLORS = { claude: '#dd8f68', omp: '#8aa3ab', cli: '#97b18d', copilot: '#a992b3', mcp: '#c9a87c' };
const WRITE_COLOR = '#f0f0ef';
// Search results are a softer, wider, slower pulse than reads and writes.
const PULSES = { read: [1600, 1.8, 0.9], context: [1600, 1.8, 0.9], write: [1600, 1.8, 0.9], excerpt: [2600, 3.5, 0.45] };
const escapeHtml = text => String(text).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
const ago = ms => ms < 90000 ? 'just now' : ms < 5400000 ? `${Math.round(ms / 60000)}m ago` : ms < 2 * DAY ? `${Math.round(ms / 3600000)}h ago` : `${Math.round(ms / DAY)}d ago`;

function haloTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.35, 'rgba(255,255,255,0.35)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  return new CanvasTexture(canvas);
}

export default function WorkspaceGraph3D({ graph, selected, spotlight, term, onSelect, onOpenNote, onOpenSplit }) {
  const mountRef = useRef(null);
  const latest = useRef({});
  const sceneRef = useRef(null);
  const flyRef = useRef(null);
  const [heatWindow, setHeatWindow] = useState('7d');
  const [usedOnly, setUsedOnly] = useState(false);
  latest.current = { selected, spotlight, term, onSelect, onOpenNote, onOpenSplit, heatWindow, usedOnly };

  // 3d-force-graph mutates what it is given; the 2D view owns graph.nodes.
  const data = useMemo(() => ({
    nodes: graph.nodes.map(({ path, title, degree, workspaceId, project: ws, external, _search }) => ({ path, title, degree, ws: workspaceId || ws || 'global', external, _search })),
    links: graph.edges.map(edge => ({ source: edge.source.path ?? edge.source, target: edge.target.path ?? edge.target })),
  }), [graph]);

  useEffect(() => {
    const mount = mountRef.current;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const texture = haloTexture();
    const base = new Color('#8a8a88'), picked = new Color('#f3b896'), white = new Color('#ffffff');
    const activity = new Map(); // path -> { at, source, kind }
    let heat = new Map(); // path -> uses in the selected window
    const pulses = new Map(); // path -> { start, kind, color }
    const byPath = new Map();
    let frame = 0, disposed = false;

    const halo = () => {
      const sprite = new Sprite(new SpriteMaterial({ map: texture, blending: AdditiveBlending, depthWrite: false, transparent: true, opacity: 0 }));
      sprite.visible = false;
      sprite.raycast = () => {}; // halos must not steal hover/click from the node
      return sprite;
    };
    const nodeObject = node => {
      const radius = 2 + Math.sqrt(node.degree || 0);
      const sphere = new Mesh(new SphereGeometry(radius, 12, 12), new MeshBasicMaterial({ color: base, transparent: true }));
      const group = new Group();
      group.add(sphere, halo(), halo());
      node.view = { radius, size: radius, sphere, glow: group.children[1], pulse: group.children[2] };
      byPath.set(node.path, node);
      return group;
    };

    const fg = ForceGraph3D({ rendererConfig: { alpha: true, antialias: true } })(mount)
      .backgroundColor('rgba(0,0,0,0)')
      .showNavInfo(false)
      .nodeId('path')
      .nodeThreeObject(nodeObject)
      .nodeLabel(node => {
        const act = activity.get(node.path);
        return `${escapeHtml(node.title)}${act ? ` · ${act.source} ${act.kind} ${ago(Date.now() - act.at)}` : ''}`;
      })
      .linkColor(() => '#dd8f68')
      .linkOpacity(0.3)
      .linkWidth(0.4)
      .onBackgroundClick(() => latest.current.onSelect(null));

    let lastClick = { path: null, at: 0 };
    fg.onNodeClick((node, event) => {
      const { onSelect: select, onOpenNote: open, onOpenSplit: split } = latest.current;
      if (event.altKey && split) return split({ kind: 'note', path: node.path });
      if (event.ctrlKey || event.metaKey || (lastClick.path === node.path && event.timeStamp - lastClick.at < 400)) return open(node.path);
      lastClick = { path: node.path, at: event.timeStamp };
      select(node.path);
    });

    const colorOf = act => AGENT_COLORS[act.source] || WRITE_COLOR;
    const paint = () => {
      const { selected: pick, spotlight: ws, term: query } = latest.current;
      const hottest = Math.log1p(Math.max(0, ...heat.values()));
      for (const node of data.nodes) {
        const { sphere, glow } = node.view || {};
        if (!sphere) continue;
        const lit = (!ws || node.ws === ws) && (!query || node._search.includes(query));
        // Log scale, so one hot note does not flatten everything else to grey.
        const warmth = hottest ? Math.log1p(heat.get(node.path) || 0) / hottest : 0;
        node.view.size = node.view.radius * (1 + 0.9 * warmth);
        sphere.scale.setScalar(1 + 0.9 * warmth);
        sphere.material.color.copy(node.path === pick ? picked : base).lerp(white, 0.6 * warmth);
        sphere.material.opacity = lit ? 1 : 0.15;
        const act = activity.get(node.path);
        const age = act ? 1 - (Date.now() - act.at) / (7 * DAY) : 0; // recency glow fades over a week
        glow.visible = age > 0 && lit;
        if (glow.visible) {
          glow.material.color.set(colorOf(act));
          glow.material.opacity = 0.2 + 0.6 * age;
          glow.scale.setScalar(node.view.size * 7);
        }
      }
    };
    const used = node => !latest.current.usedOnly || heat.has(node.path);
    const filter = () => fg.nodeVisibility(used).linkVisibility(link => used(link.source) && used(link.target));
    const loadHeat = () => fetch(`/api/heat?window=${latest.current.heatWindow}`).then(r => (r.ok ? r.json() : null)).catch(() => null).then(body => {
      // A slow answer for a window the user has already left is dropped.
      if (disposed || !body?.healthy || body.window !== latest.current.heatWindow) return;
      heat = new Map(body.counts);
      paint();
      if (latest.current.usedOnly) filter();
    });
    sceneRef.current = { paint, loadHeat, filter };

    const tick = now => {
      frame = 0;
      for (const [path, p] of pulses) {
        const view = byPath.get(path)?.view;
        const [duration, spread, strength] = PULSES[p.kind];
        const t = (now - p.start) / duration;
        if (!view || t >= 1) { if (view) view.pulse.visible = false; pulses.delete(path); continue; }
        view.pulse.visible = true;
        view.pulse.material.color.set(p.color);
        // Reduced motion: a steady highlight instead of an expanding, fading ring.
        view.pulse.scale.setScalar(view.size * (reduced ? 9 : 7 * (1 + (spread - 1) * t)));
        view.pulse.material.opacity = reduced ? strength : strength * (1 - t);
      }
      if (pulses.size && !disposed) frame = requestAnimationFrame(tick);
    };
    const pulse = (path, kind, color) => {
      if (disposed || !byPath.has(path)) return;
      pulses.set(path, { start: performance.now(), kind, color });
      if (!frame) frame = requestAnimationFrame(tick);
    };

    const events = []; // the 7-day activity log, oldest first
    const remember = (path, act) => { if (!(activity.get(path)?.at > act.at)) activity.set(path, act); };
    const absorb = (body, live) => {
      if (disposed || !body?.healthy) return;
      // `activity` (last use per note, older than the log) seeds the glow; `events` drive pulses.
      for (const item of body.activity) remember(item.path, { at: Date.parse(item.at), source: item.source, kind: item.kind });
      for (const item of body.events) {
        const event = { path: item.path, at: Date.parse(item.at), source: item.source, kind: item.kind };
        events.push(event);
        remember(event.path, event);
        if (live) pulse(event.path, event.kind, colorOf(event));
      }
      since = [since, body.activity.at(-1)?.at, body.events.at(-1)?.at].filter(Boolean).sort().at(-1);
      paint();
    };
    const fetchActivity = () => fetch(`/api/activity?since=${encodeURIComponent(since)}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
    let since = new Date(Date.now() - 7 * DAY).toISOString();
    // Serialised so an SSE event during the first load cannot reorder or duplicate results.
    let chain = fetchActivity().then(body => absorb(body, false));
    const refresh = () => (chain = chain.then(fetchActivity).then(body => absorb(body, true)));
    const loggedWrite = (path, after) => events.some(event => event.kind === 'write' && event.path === path && event.at >= after);
    const unsubscribe = subscribeVaultEvents({
      onUsage: () => { refresh(); loadHeat(); },
      onCatalog: payload => {
        const paths = (payload?.changedPaths || []).filter(path => !savedHere(path));
        if (!paths.length) return;
        const heard = Date.now();
        // An agent's write event lands just after its file does; wait for it so the write pulses once, in the agent's colour.
        setTimeout(() => {
          if (!disposed) refresh().then(() => { for (const path of paths) if (!loggedWrite(path, heard - 5000)) pulse(path, 'write', WRITE_COLOR); });
        }, 800);
      },
    });

    fg.graphData(data);
    filter();
    loadHeat();
    paint();
    let fitted = false;
    fg.onEngineStop(() => { if (!fitted) { fitted = true; fg.zoomToFit(reduced ? 0 : 400, 40); } });
    flyRef.current = path => {
      const node = byPath.get(path);
      if (!node || node.x === undefined) return;
      const dist = 90, ratio = 1 + dist / Math.hypot(node.x, node.y, node.z || 1);
      fg.cameraPosition({ x: node.x * ratio, y: node.y * ratio, z: (node.z || 0) * ratio }, node, reduced ? 0 : 700);
    };

    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) fg.width(width).height(height);
    });
    observer.observe(mount);

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      unsubscribe();
      sceneRef.current = flyRef.current = null;
      const renderer = fg.renderer();
      fg._destructor();
      renderer.forceContextLoss();
      texture.dispose();
      mount.replaceChildren();
    };
  }, [data]);

  useEffect(() => { sceneRef.current?.paint(); }, [selected, spotlight, term]);
  useEffect(() => { sceneRef.current?.loadHeat(); }, [heatWindow]);
  useEffect(() => { sceneRef.current?.filter(); }, [usedOnly]);
  useEffect(() => { if (selected) flyRef.current?.(selected); }, [selected]);

  const onKeyDown = event => {
    if (event.key === 'Enter' && selected) { event.preventDefault(); onOpenNote(selected); }
  };

  return (
    <div className="graph-3d" tabIndex={0} role="group" aria-label="3D knowledge graph. Drag to orbit, scroll to zoom. Use the note list below for keyboard selection, Enter opens the selected note." onKeyDown={onKeyDown}>
      <div className="graph-3d-mount" ref={mountRef} />
      <div className="graph-3d-bar">
        <label className="graph-filter">
          Usage in
          <select value={heatWindow} onChange={event => setHeatWindow(event.target.value)}>
            <option value="24h">24 hours</option>
            <option value="7d">7 days</option>
            <option value="30d">30 days</option>
          </select>
        </label>
        <label className="graph-filter">
          <input type="checkbox" checked={usedOnly} onChange={event => setUsedOnly(event.target.checked)} /> Used only
        </label>
      </div>
      <ul className="graph-3d-legend" aria-label="Agent colours">
        {[...Object.entries(AGENT_COLORS), ['write', WRITE_COLOR]].map(([name, color]) => (
          <li key={name}><span className="graph-legend-dot" style={{ backgroundColor: color }} />{name === 'write' ? 'external write' : name}</li>
        ))}
      </ul>
    </div>
  );
}
