import React, { useEffect, useMemo, useRef, useState } from 'react';
import ForceGraph3D from '3d-force-graph';
import { AdditiveBlending, AmbientLight, CanvasTexture, Color, DirectionalLight, Group, Mesh, MeshStandardMaterial, SphereGeometry, Sprite, SpriteMaterial, SRGBColorSpace, Vector3 } from 'three';
import { Pause, Play } from 'lucide-react';
import { subscribeVaultEvents } from './live-sync.mjs';
import { savedHere } from './desktop-bridge.mjs';
import { workspaceColor } from './workspace-colors.mjs';

const DAY = 86400000;
// One colour per usage source; every MCP client reports as `mcp`. Agent writes are logged with
// their source; WRITE_COLOR is only for vault changes no agent logged (Obsidian, other editors).
export const AGENT_COLORS = { claude: '#dd8f68', omp: '#6a9fd8', cli: '#97b18d', copilot: '#a992b3', mcp: '#c9a87c' };
const WRITE_COLOR = '#f0f0ef';
// Live bursts: ms, how far the ring grows, and its starting opacity. Search results are softer, wider and slower.
const PULSES = { read: [1400, 2.2, 1], context: [1400, 2.2, 1], write: [1400, 2.2, 1], excerpt: [2400, 3, 0.5] };
// Ring sprite size per unit of node radius: puts the ring just outside the sphere.
const RING = 3.4;
// Links: none selected, touching the selected note, and the rest while something is selected.
const LINK = '#6b6b69', LINK_ON = '#f0efec', LINK_OFF = '#3a3a39';
// Orbs: trail dots, ms of quiet before fading, fade ms, and the most queued visits.
const TRAIL = 12, ORB_IDLE = 15000, ORB_FADE = 3000, ORB_QUEUE = 24;
// How many hubs get labels, label height as a share of the view, and the workspace pull strength.
const HUB_LABELS = 8, LABEL_HEIGHT = 0.045, CLUSTER_PULL = 0.08;
// The render loop pauses this long after the last change to the picture (longer than any camera tween).
const SETTLE = 1000;
const escapeHtml =text => String(text).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
const ago = ms => ms < 90000 ? 'just now' : ms < 5400000 ? `${Math.round(ms / 60000)}m ago` : ms < 2 * DAY ? `${Math.round(ms / 3600000)}h ago` : `${Math.round(ms / DAY)}d ago`;

// Note spheres as lit glass: the emissive core is brightest where the sphere faces the camera, and a
// Fresnel rim in the workspace colour lights the edge. One shared function, so every note material
// compiles to the same program; each material carries its own rim uniforms.
function glassShader(shader) {
  Object.assign(shader.uniforms, this.userData);
  shader.fragmentShader = `uniform vec3 rimColor;\nuniform float rimStrength;\n${shader.fragmentShader}`
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance *= 0.3 + 0.7 * pow( saturate( dot( normal, normalize( vViewPosition ) ) ), 1.5 );')
    .replace('#include <opaque_fragment>', 'outgoingLight += rimColor * rimStrength * pow( 1.0 - saturate( dot( normal, geometryViewDir ) ), 2.0 );\n\t#include <opaque_fragment>');
}

// White sprite textures, tinted per use.
function canvasTexture(draw) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  draw(canvas.getContext('2d'));
  return new CanvasTexture(canvas);
}
// A thin ring with a slightly soft edge: agent ring, live burst and selection.
const ringTexture = () => canvasTexture(ctx => {
  ctx.strokeStyle = ctx.shadowColor = '#fff';
  ctx.lineWidth = 6;
  ctx.shadowBlur = 2;
  ctx.beginPath();
  ctx.arc(64, 64, 52, 0, 2 * Math.PI);
  ctx.stroke();
});
// A solid core with a tight glow: orbs and their trails.
const dotTexture = () => canvasTexture(ctx => {
  const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.28, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.4, 'rgba(255,255,255,0.3)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 128, 128);
});

// A canvas-texture name tag that keeps a readable on-screen size at any zoom and draws over spheres.
function labelSprite(title) {
  const text = title.length > 28 ? `${title.slice(0, 27)}…` : title;
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'), font = '600 32px "Manrope Variable", sans-serif';
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 16;
  canvas.height = 44;
  ctx.font = font; // resizing the canvas resets its context state
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#171717';
  ctx.strokeText(text, 8, 22);
  ctx.fillStyle = '#f0f0ef';
  ctx.fillText(text, 8, 22);
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;
  const sprite = new Sprite(new SpriteMaterial({ map, sizeAttenuation: false, depthTest: false, transparent: true }));
  sprite.scale.set((LABEL_HEIGHT * canvas.width) / canvas.height, LABEL_HEIGHT, 1);
  sprite.center.set(0.5, 0); // sits above its node
  sprite.renderOrder = 1;
  sprite.raycast = () => {};
  return sprite;
}

export default function WorkspaceGraph3D({ graph, selected, spotlight, term, onSelect, onOpenNote, onOpenSplit }) {
  const mountRef = useRef(null);
  const latest = useRef({});
  const sceneRef = useRef(null);
  const flyRef = useRef(null);
  const [heatWindow, setHeatWindow] = useState('7d');
  const [usedOnly, setUsedOnly] = useState(false);
  const [replay, setReplay] = useState({ cursor: null, playing: false });
  const [speed, setSpeed] = useState(10);
  const [follow, setFollow] = useState(false);
  latest.current = { selected, spotlight, term, onSelect, onOpenNote, onOpenSplit, heatWindow, usedOnly, follow, onReplay: setReplay };

  // 3d-force-graph mutates what it is given; the 2D view owns graph.nodes.
  const data = useMemo(() => ({
    nodes: graph.nodes.map(({ path, title, degree, workspaceId, project: ws, external, _search }) => ({ path, title, degree, ws: workspaceId || ws || 'global', external, _search })),
    links: graph.edges.map(edge => ({ source: edge.source.path ?? edge.source, target: edge.target.path ?? edge.target })),
  }), [graph]);

  useEffect(() => {
    const mount = mountRef.current;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const ring = ringTexture(), dot = dotTexture();
    const base = new Color('#8a8a88'), white = new Color('#ffffff');
    const activity = new Map(); // path -> { at, source, kind }
    let heat = new Map(); // path -> uses in the selected window
    const pulses = new Map(); // path -> { start, kind, color }
    const byPath = new Map();
    let frame = 0, disposed = false;
    // Workspace tints, a little softer than the agent colours so rings, bursts and orbs still stand out.
    const tints = new Map();
    const tintOf = ws => tints.get(ws) ?? tints.set(ws, new Color(workspaceColor(ws)).lerp(base, 0.18)).get(ws);
    // Shared note materials per workspace and look: 0..4 = how hot the note is (brighter inside), plus
    // the selected note (strongest rim) and dimmed notes (faded, no glow).
    const glass = new Map();
    const glassOf = (ws, look) => {
      const key = `${ws}|${look}`;
      if (glass.has(key)) return glass.get(key);
      const tint = tintOf(ws), dim = look === 'dim', pick = look === 'pick';
      // A darker body than the tint, so the inner glow and the rim carry the colour.
      const material = new MeshStandardMaterial({ color: tint.clone().multiplyScalar(0.5), roughness: 0.35, metalness: 0, transparent: dim, opacity: dim ? 0.15 : 1, depthWrite: !dim,
        emissive: tint.clone().multiplyScalar(dim ? 0 : pick ? 0.6 : 0.15 + 0.1 * look) });
      material.userData = { rimColor: { value: tint.clone().lerp(white, 0.25) }, rimStrength: { value: dim ? 0 : pick ? 2.2 : 1.1 } };
      material.onBeforeCompile = glassShader;
      glass.set(key, material);
      return material;
    };
    const hubList = [...data.nodes].sort((a, b) => b.degree - a.degree).slice(0, HUB_LABELS).filter(node => node.degree >= 3);
    const hubs = new Set(hubList.map(node => node.path));

    const ringSprite = () => {
      const sprite = new Sprite(new SpriteMaterial({ map: ring, depthWrite: false, transparent: true }));
      sprite.visible = false;
      sprite.raycast = () => {}; // rings must not steal hover/click from the node
      return sprite;
    };
    // One unit sphere, ring texture and set of materials shared by every node. three-forcegraph disposes them
    // when it drops a node; that only frees GPU copies, which three re-uploads on the next draw.
    const unitSphere = new SphereGeometry(1, 16, 12);
    const nodeObject = node => {
      const radius = 2 + Math.sqrt(node.degree || 0);
      const sphere = new Mesh(unitSphere, glassOf(node.ws, 0));
      sphere.scale.setScalar(radius);
      const group = new Group();
      group.add(sphere, ringSprite(), ringSprite(), ringSprite());
      // Children of the node object, so three-forcegraph disposes them (material and canvas texture) with it.
      const label = hubs.has(node.path) ? labelSprite(node.title) : null;
      if (label) group.add(label);
      const [, agent, burst, mark] = group.children;
      node.view = { radius, size: radius, sphere, agent, burst, mark, label };
      byPath.set(node.path, node);
      return group;
    };

    const linkColor = link => {
      const pick = latest.current.selected;
      return !pick ? LINK : link.source.path === pick || link.target.path === pick ? LINK_ON : LINK_OFF;
    };
    let linkPick = latest.current.selected; // the selection the link colours were last drawn for

    const fg = ForceGraph3D({ rendererConfig: { alpha: true, antialias: true } })(mount)
      .backgroundColor('rgba(0,0,0,0)')
      .showNavInfo(false)
      .nodeId('path')
      .nodeThreeObject(nodeObject)
      .nodeLabel(node => {
        const [glows, at] = shown(), act = glows.get(node.path);
        return `${escapeHtml(node.title)}${act ? ` · ${act.source} ${act.kind} ${ago(at - act.at)}` : ''}`;
      })
      .linkColor(linkColor)
      .linkOpacity(0.6) // no linkWidth: 1px lines instead of a cylinder mesh per link
      .onBackgroundClick(() => latest.current.onSelect(null));
    fg.renderer().setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    // A key light from just above and left of the camera (the soft highlight) and a dim fill from the
    // opposite side, so spheres always read as round.
    const headlight = new DirectionalLight(0xffffff, 0.9 * Math.PI), fill = new DirectionalLight(0xffffff, 0.25 * Math.PI);
    headlight.position.set(-0.4, 0.5, 0);
    fill.position.set(0.5, -0.4, 0);
    headlight.target.position.set(0, 0, -1);
    fill.target = headlight.target;
    fg.camera().add(headlight, fill, headlight.target);
    fg.scene().add(fg.camera()); // a camera's children only light the scene when the camera is in it
    fg.lights([new AmbientLight(0xffffff, 0.35 * Math.PI)]);

    // A gentle pull toward each workspace's centre, so workspaces read as regions without overriding links.
    fg.d3Force('cluster', alpha => {
      const centres = new Map();
      for (const node of data.nodes) {
        const centre = centres.get(node.ws) ?? centres.set(node.ws, { x: 0, y: 0, z: 0, n: 0 }).get(node.ws);
        centre.x += node.x; centre.y += node.y; centre.z += node.z || 0; centre.n++;
      }
      if (centres.size < 2) return;
      for (const node of data.nodes) {
        const centre = centres.get(node.ws), pull = CLUSTER_PULL * alpha;
        node.vx += (centre.x / centre.n - node.x) * pull;
        node.vy += (centre.y / centre.n - node.y) * pull;
        node.vz += (centre.z / centre.n - (node.z || 0)) * pull;
      }
    });

    let lastClick = { path: null, at: 0 };
    fg.onNodeClick((node, event) => {
      const { onSelect: select, onOpenNote: open, onOpenSplit: split } = latest.current;
      if (event.altKey && split) return split({ kind: 'note', path: node.path });
      if (event.ctrlKey || event.metaKey || (lastClick.path === node.path && event.timeStamp - lastClick.at < 400)) return open(node.path);
      lastClick = { path: node.path, at: event.timeStamp };
      select(node.path);
    });

    const colorOf = act => AGENT_COLORS[act.source] || WRITE_COLOR;
    // Replay: `cursor` is the replayed time (null when live), and the rings show the log as of it.
    let cursor = null, playing = false, speed = 1, lastStep = 0, lastReport = 0, replayGlow = new Map();
    const shown = () => (cursor === null ? [activity, Date.now()] : [replayGlow, cursor]);
    const paint = () => {
      const { selected: pick, spotlight: ws, term: query } = latest.current;
      const [glows, at] = shown();
      const hottest = Math.log1p(Math.max(0, ...heat.values()));
      // One meaning per channel: colour = workspace, size = uses in the window, ring = last agent.
      for (const node of data.nodes) {
        const { sphere, agent, mark, label } = node.view || {};
        if (!sphere) continue;
        const lit = (!ws || node.ws === ws) && (!query || node._search.includes(query));
        // Log scale, so one hot note does not flatten everything else to the minimum size.
        const warmth = hottest ? Math.log1p(heat.get(node.path) || 0) / hottest : 0;
        const size = node.view.size = node.view.radius * (1 + 0.9 * warmth);
        sphere.scale.setScalar(size);
        sphere.material = glassOf(node.ws, !lit ? 'dim' : node.path === pick ? 'pick' : Math.round(4 * warmth));
        mark.visible = node.path === pick; // a white ring outside the agent ring
        mark.scale.setScalar(size * RING * 1.3);
        if (label) { label.position.y = size + 3; label.material.opacity = lit ? 1 : 0.2; }
        const act = glows.get(node.path);
        const age = act ? 1 - (at - act.at) / (7 * DAY) : 0; // the ring fades over a week
        agent.visible = age > 0 && lit;
        if (agent.visible) {
          agent.material.color.set(colorOf(act));
          agent.material.opacity = 0.3 + 0.7 * age;
          agent.scale.setScalar(size * RING);
        }
      }
      if (pick !== linkPick) { linkPick = pick; fg.linkColor(linkColor); } // re-colours the links
      wake();
    };
    const used = node => !latest.current.usedOnly || heat.has(node.path);
    const filter = () => { fg.nodeVisibility(used).linkVisibility(link => used(link.source) && used(link.target)); wake(); };
    const loadHeat = () => fetch(`/api/heat?window=${latest.current.heatWindow}`).then(r => (r.ok ? r.json() : null)).catch(() => null).then(body => {
      // A slow answer for a window the user has already left is dropped.
      if (disposed || !body?.healthy || body.window !== latest.current.heatWindow) return;
      heat = new Map(body.counts);
      paint();
      cullLabels(); // heat resizes nodes, which moves their labels
      if (latest.current.usedOnly) filter();
    });

    // One orb per agent: it flies to each note the agent touches, in event order, and pulses it on arrival.
    const orbs = new Map(); // source -> { sprite, dots, history, queue, leg, pos, idleSince }
    const glowSprite = (material, size) => {
      const sprite = new Sprite(material);
      sprite.scale.setScalar(size);
      sprite.raycast = () => {};
      return sprite;
    };
    const makeOrb = source => {
      const color = new Color(AGENT_COLORS[source] || WRITE_COLOR);
      // A small bright core with a tight glow, whiter than the agent's ring so the moving body stands out.
      const sprite = glowSprite(new SpriteMaterial({ map: dot, color: color.clone().lerp(white, 0.35), blending: AdditiveBlending, depthWrite: false, transparent: true }), 8);
      // The trail is a comet of shrinking dots on recent positions; WebGL lines are always 1px.
      const trailMaterial = new SpriteMaterial({ map: dot, color, blending: AdditiveBlending, depthWrite: false, transparent: true });
      const dots = Array.from({ length: TRAIL }, (_, i) => glowSprite(trailMaterial, 6 * (1 - i / TRAIL)));
      for (const dot of dots) dot.visible = false;
      fg.scene().add(sprite, ...dots);
      return { sprite, dots, history: [], queue: [], leg: null, pos: null, idleSince: 0 };
    };
    const disposeOrbs = () => {
      for (const { sprite, dots } of orbs.values()) {
        fg.scene().remove(sprite, ...dots);
        sprite.material.dispose();
        dots[0].material.dispose(); // shared by every dot
      }
      orbs.clear();
    };
    const placed = path => { const node = byPath.get(path); return node?.x === undefined ? null : node; };
    const arrive = (orb, event, now) => { orb.idleSince = now; pulse(event.path, event.kind, colorOf(event)); };
    const stepOrb = (orb, now) => {
      if (!orb.leg && orb.queue.length) {
        const event = orb.queue.shift(), target = placed(event.path);
        if (target && orb.pos && !reduced) orb.leg = { event, from: { ...orb.pos }, start: now, duration: Math.max(150, 900 / (1 + orb.queue.length)) };
        else if (target) { orb.pos = { x: target.x, y: target.y, z: target.z }; arrive(orb, event, now); } // first sighting, or reduced motion: jump
      }
      if (orb.leg) {
        const target = placed(orb.leg.event.path), t = Math.min(1, (now - orb.leg.start) / orb.leg.duration), ease = t * t * (3 - 2 * t);
        const from = orb.leg.from;
        if (target) orb.pos = { x: from.x + (target.x - from.x) * ease, y: from.y + (target.y - from.y) * ease, z: from.z + (target.z - from.z) * ease };
        if (t >= 1 || !target) { arrive(orb, orb.leg.event, now); orb.leg = null; }
      }
      if (!orb.pos) return orb.queue.length > 0;
      const quiet = orb.leg || orb.queue.length ? 0 : now - orb.idleSince;
      const opacity = Math.max(0, Math.min(1, 1 - (quiet - ORB_IDLE) / ORB_FADE));
      orb.sprite.position.set(orb.pos.x, orb.pos.y, orb.pos.z);
      orb.sprite.material.opacity = opacity;
      orb.sprite.visible = opacity > 0;
      // Every other frame's position, newest first; a resting orb's trail shrinks into it. Reduced motion: no trail.
      orb.history.unshift(orb.leg ? { ...orb.pos } : null);
      orb.history.length = Math.min(orb.history.length, TRAIL * 2);
      orb.dots.forEach((dot, i) => {
        const point = orb.history[i * 2];
        dot.visible = !reduced && Boolean(point);
        if (point) dot.position.set(point.x, point.y, point.z);
      });
      orb.dots[0].material.opacity = 0.5 * opacity;
      return opacity > 0;
    };
    const report = () => latest.current.onReplay({ cursor, playing });
    const stepReplay = now => {
      const from = cursor;
      cursor += (now - lastStep) * speed;
      lastStep = now;
      const next = events.find(event => event.at > from);
      // Skip quiet stretches instead of replaying empty hours: jump to just before the next event.
      if (next && next.at > cursor + 2000 * speed) cursor = next.at - 300 * speed;
      let fed = false;
      for (const event of events) if (event.at > from && event.at <= cursor) { replayGlow.set(event.path, event); visit(event); fed = true; }
      if (fed) paint();
      if (!next || cursor >= Date.now()) return goLive(); // caught up with now
      if (now - lastReport > 200) { lastReport = now; report(); }
    };
    const tick = now => {
      frame = 0;
      // Resumed here, not in wake(): resuming renders at once, and the controls' change event from that
      // render calls wake() again, which would recurse.
      if (paused) { paused = false; fg.resumeAnimation(); }
      if (playing) stepReplay(now);
      for (const [path, p] of pulses) {
        const view = byPath.get(path)?.view;
        const [duration, spread, strength] = PULSES[p.kind];
        const t = (now - p.start) / duration;
        if (!view || t >= 1) { if (view) view.burst.visible = false; pulses.delete(path); continue; }
        view.burst.visible = true;
        view.burst.material.color.set(p.color);
        // The agent ring expanding and fading; reduced motion: a steady ring just outside it.
        view.burst.scale.setScalar(view.size * RING * (reduced ? 1.15 : 1 + (spread - 1) * t));
        view.burst.material.opacity = reduced ? strength : strength * (1 - t);
      }
      let busy = playing || pulses.size > 0;
      for (const orb of orbs.values()) busy = stepOrb(orb, now) || busy;
      // An arrival's pulse may already have woken the next frame; never run two loops.
      if (disposed || frame) return;
      if (busy || now - lastWake < SETTLE || now - engineAt < SETTLE) frame = requestAnimationFrame(tick);
      else { paused = true; fg.pauseAnimation(); } // nothing moves: stop the library's every-frame render until the next wake()
    };
    // Anything that changes the picture calls wake(): the next frame restarts the library's render loop and keeps
    // it running until SETTLE ms after the last change, the layout settles and no pulse, orb or replay is moving.
    let lastWake = 0, engineAt = 0, paused = false;
    const wake = () => {
      if (disposed) return;
      lastWake = performance.now();
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const pulse = (path, kind, color) => {
      if (disposed || !byPath.has(path)) return;
      pulses.set(path, { start: performance.now(), kind, color });
      wake();
    };
    const visit = event => {
      if (disposed || !byPath.has(event.path)) return;
      if (!orbs.has(event.source)) orbs.set(event.source, makeOrb(event.source));
      const orb = orbs.get(event.source);
      orb.queue.push(event);
      // A burst far larger than the orb can fly (a big search, fast replay) pulses the overflow in place.
      while (orb.queue.length > ORB_QUEUE) { const skipped = orb.queue.shift(); pulse(skipped.path, skipped.kind, colorOf(skipped)); }
      wake();
    };
    // Live pulses wait while scrubbing or replaying, then play when the view returns to Live.
    const later = [];
    const whenLive = show => {
      if (cursor === null) return show();
      later.push(show);
      if (later.length > 500) later.shift();
    };
    const halt = () => { for (const orb of orbs.values()) { orb.queue.length = 0; orb.leg = null; } };
    const seek = time => {
      cursor = Math.min(time, Date.now());
      replayGlow = new Map();
      for (const event of events) if (event.at <= cursor) replayGlow.set(event.path, event);
      halt();
      paint();
      report();
    };
    const play = rate => {
      if (cursor === null) seek(Date.now() - (latest.current.heatWindow === '24h' ? DAY : 7 * DAY));
      speed = rate;
      playing = true;
      lastStep = performance.now();
      report();
      wake();
    };
    const pause = () => { playing = false; report(); };
    function goLive() {
      playing = false;
      cursor = null;
      halt();
      paint();
      report();
      for (const show of later.splice(0)) show();
    }
    sceneRef.current = { paint, loadHeat, filter, seek, play, pause, goLive };

    const events = []; // the 7-day activity log, oldest first
    const remember = (path, act) => { if (!(activity.get(path)?.at > act.at)) activity.set(path, act); };
    const absorb = (body, live) => {
      if (disposed || !body?.healthy) return;
      // `activity` (last use per note, older than the log) seeds the rings; `events` drive bursts.
      for (const item of body.activity) remember(item.path, { at: Date.parse(item.at), source: item.source, kind: item.kind });
      for (const item of body.events) {
        const event = { path: item.path, at: Date.parse(item.at), source: item.source, kind: item.kind };
        events.push(event);
        remember(event.path, event);
        if (live) whenLive(() => visit(event));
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
          if (!disposed) refresh().then(() => { for (const path of paths) if (!loggedWrite(path, heard - 5000)) whenLive(() => pulse(path, 'write', WRITE_COLOR)); });
        }, 800);
      },
    });

    fg.graphData(data);
    filter();
    loadHeat();
    paint();
    let fitted = false;
    fg.onEngineStop(() => {
      cullLabels(); // also runs after a visibility change, which brings back labelled nodes
      if (!fitted) { fitted = true; fg.zoomToFit(reduced ? 0 : 400, 40); }
      wake(); // render the settled frame (and the zoom tween)
    });
    let flyingUntil = 0, followed = null;
    flyRef.current = path => {
      const node = byPath.get(path);
      if (!node || node.x === undefined) return;
      const dist = Math.max(90, node.view.size * 10), ratio = 1 + dist / Math.hypot(node.x, node.y, node.z || 1); // keeps a big note's rings in view
      flyingUntil = performance.now() + (reduced ? 0 : 700);
      fg.cameraPosition({ x: node.x * ratio, y: node.y * ratio, z: (node.z || 0) * ratio }, node, reduced ? 0 : 700);
      wake();
    };
    // Labels keep a fixed screen size, so hide any that would overlap a bigger hub's label. Runs on
    // layout ticks and camera moves only.
    const point = new Vector3();
    const cullLabels = () => {
      const camera = fg.camera(), placed = [], tall = LABEL_HEIGHT * camera.projectionMatrix.elements[5];
      for (const node of hubList) {
        const label = node.view?.label;
        if (!label || node.x === undefined) continue;
        point.set(node.x, node.y + node.view.size + 3, node.z || 0).project(camera);
        const wide = (tall * label.scale.x) / label.scale.y / camera.aspect;
        const box = { left: point.x - wide / 2, right: point.x + wide / 2, bottom: point.y, top: point.y + tall };
        label.visible = point.z < 1 && !placed.some(other => box.left < other.right && box.right > other.left && box.bottom < other.top && box.top > other.bottom);
        if (label.visible) placed.push(box);
      }
    };
    const onCamera = () => { cullLabels(); wake(); };
    fg.controls().addEventListener('change', onCamera);
    // The controls only apply input inside the render loop, so the first press or wheel must restart it;
    // pointer moves also drive hover tooltips, and a click needs one frame to find the node under it.
    fg.controls().addEventListener('start', wake);
    const pointerEvents = ['pointermove', 'pointerdown', 'wheel'];
    for (const type of pointerEvents) mount.addEventListener(type, wake, { passive: true });
    // Follow: while the layout moves the selected note, move the camera with it. Engine ticks stop
    // when the layout settles, so this adds no loop of its own.
    fg.onEngineTick(() => {
      engineAt = performance.now();
      cullLabels();
      const node = latest.current.follow ? byPath.get(latest.current.selected) : null;
      if (!node || node.x === undefined || performance.now() < flyingUntil) { followed = null; return; }
      if (followed) {
        const { x, y, z } = fg.camera().position;
        fg.cameraPosition({ x: x + node.x - followed.x, y: y + node.y - followed.y, z: z + (node.z || 0) - followed.z }, node);
      }
      followed = { x: node.x, y: node.y, z: node.z || 0 };
    });

    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) { fg.width(width).height(height); wake(); }
    });
    observer.observe(mount);

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      unsubscribe();
      sceneRef.current = flyRef.current = null;
      disposeOrbs(); // added to the scene directly, so _destructor does not free them
      fg.controls().removeEventListener('change', onCamera);
      fg.controls().removeEventListener('start', wake);
      for (const type of pointerEvents) mount.removeEventListener(type, wake);
      const renderer = fg.renderer();
      fg._destructor();
      renderer.forceContextLoss();
      ring.dispose();
      dot.dispose();
      unitSphere.dispose();
      for (const material of glass.values()) material.dispose();
      mount.replaceChildren();
    };
  }, [data]);

  useEffect(() => { sceneRef.current?.paint(); }, [selected, spotlight, term]);
  const heatLoaded = useRef(heatWindow); // the scene loads the first window itself, so fetch only on a change
  useEffect(() => {
    if (heatLoaded.current === heatWindow) return;
    heatLoaded.current = heatWindow;
    sceneRef.current?.loadHeat();
  }, [heatWindow]);
  useEffect(() => { sceneRef.current?.filter(); }, [usedOnly]);
  useEffect(() => { if (selected) flyRef.current?.(selected); }, [selected]);
  useEffect(() => { if (follow && selected) flyRef.current?.(selected); }, [follow]);

  const onKeyDown = event => {
    // Only the graph itself: Enter on a control inside it must still press that control.
    if (event.key === 'Enter' && selected && event.target === event.currentTarget) { event.preventDefault(); onOpenNote(selected); }
  };
  const end = Date.now(), start = end - (heatWindow === '24h' ? DAY : 7 * DAY);
  const at = replay.cursor ?? end;
  const when = replay.cursor === null ? 'Live' : new Date(at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });

  return (
    <div className="graph-3d" tabIndex={0} role="group" aria-label="3D knowledge graph. Drag to orbit, scroll to zoom. Use the note list below for keyboard selection, Enter opens the selected note." onKeyDown={onKeyDown}>
      <div className="graph-3d-mount" ref={mountRef} />
      <div className="graph-3d-top">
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
          <label className="graph-filter">
            <input type="checkbox" checked={follow} onChange={event => setFollow(event.target.checked)} /> Follow selected
          </label>
        </div>
        <div className="graph-3d-key">
          <p>Size: uses in window · Colour: workspace · Ring: last agent, fades over 7 days · Burst: happening now</p>
          <ul aria-label="Agent ring colours">
            {[...Object.entries(AGENT_COLORS), ['write', WRITE_COLOR]].map(([name, color]) => (
              <li key={name}><span className="graph-3d-ring" style={{ color }} />{name === 'write' ? 'unlogged change' : name}</li>
            ))}
          </ul>
        </div>
      </div>
      <div className="graph-3d-timeline" role="group" aria-label="Activity replay">
        <button type="button" aria-label={replay.playing ? 'Pause replay' : 'Play replay'} onClick={() => (replay.playing ? sceneRef.current?.pause() : sceneRef.current?.play(speed))}>
          {replay.playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <select aria-label="Replay speed" value={speed} onChange={event => { setSpeed(Number(event.target.value)); if (replay.playing) sceneRef.current?.play(Number(event.target.value)); }}>
          {[1, 10, 60].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
        </select>
        <input type="range" aria-label="Replay time" aria-valuetext={when} min={start} max={end} step={60000} value={Math.max(start, at)}
          onChange={event => { sceneRef.current?.pause(); sceneRef.current?.seek(Number(event.target.value)); }} />
        <span className="graph-3d-time">{when}</span>
        <button type="button" aria-pressed={replay.cursor === null} onClick={() => sceneRef.current?.goLive()}>Live</button>
      </div>
    </div>
  );
}
