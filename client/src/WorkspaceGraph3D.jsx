import React, { useEffect, useMemo, useRef, useState } from 'react';
import ForceGraph3D from '3d-force-graph';
import { AdditiveBlending, AmbientLight, BufferAttribute, BufferGeometry, CanvasTexture, Color, DirectionalLight, DoubleSide, Euler, Group, IcosahedronGeometry, Mesh, MeshBasicMaterial, MeshLambertMaterial, MOUSE, Raycaster, RepeatWrapping, SphereGeometry, Sprite, SpriteMaterial, SRGBColorSpace, Vector2, Vector3 } from 'three';
import { CircleHelp, Clapperboard, Pause, PictureInPicture2, Play, SkipBack, SkipForward } from 'lucide-react';
import { cameraKey, clampPitch, flyVector, nextFlySpeed, speedLabel } from './camera-controls.mjs';
import { createShots } from './cinematic-shots.mjs';
import { paceBatch } from './live-pacing.mjs';
import { bucketEvents, burstFrom, describeBucket, findBursts, timeTicks } from './replay-scrubber.mjs';
import { subscribeVaultEvents } from './live-sync.mjs';
import { savedHere } from './desktop-bridge.mjs';
import { workspaceColor } from './workspace-colors.mjs';

const DAY = 86400000;
// One colour per usage source; every MCP client reports as `mcp`. Agent writes are logged with
// their source; WRITE_COLOR is only for vault changes no agent logged (Obsidian, other editors).
export const AGENT_COLORS = { claude: '#dd8f68', omp: '#6a9fd8', cli: '#97b18d', copilot: '#a992b3', hermes: '#7fb5ad', mcp: '#c9a87c' };
const WRITE_COLOR = '#f0f0ef';
// Live bursts: ms, how far the ring grows, and its starting opacity. Search results are softer, wider and slower.
const PULSES = { read: [1400, 2.2, 1], context: [1400, 2.2, 1], write: [1400, 2.2, 1], excerpt: [2400, 3, 0.5] };
// Ring sprite size per unit of node radius: puts the ring just outside the sphere.
const RING = 3.4;
// Links: none selected, touching the selected note, and the rest while something is selected.
const LINK = '#6b6b69', LINK_ON = '#f0efec', LINK_OFF = '#3a3a39';
// Orbs: trail length in frames, ms of quiet before fading, fade ms, and the most queued visits.
const TRAIL = 24, ORB_IDLE = 15000, ORB_FADE = 3000, ORB_QUEUE = 24;
// How many hubs get labels, the smallest on-screen hub diameter (px) that keeps its label, and the workspace pull strength.
const HUB_LABELS = 8, LABEL_MIN_PX = 10, CLUSTER_PULL = 0.08;
// Notes repel only within this range (3 link lengths), so distant notes do not inflate the cloud.
const CHARGE_RANGE = 90;
// The 90th-percentile cloud radius at which notes have their base size; bigger or smaller layouts scale notes to match.
const SCALE_RADIUS = 140;
// The render loop pauses this long after the last change to the picture (longer than any camera tween).
const SETTLE = 1000;
// Fly mode: radians of mouse-look per pixel, and speed at 1× in cloud radii per second (Shift triples it).
const LOOK = 0.003, FLY_RATE = 0.5;
// Harness beams: the most shown at once, spark travel ms, fade ms after the last touch, and how fast light flows.
const BEAM_CAP = 40, BEAM_TRAVEL = 600, BEAM_FADE = 2500, BEAM_FLOW = 2.5;
// Opacity and on-screen width in CSS pixels by kind: writes strongest, reads normal, search excerpts faint and thin.
const BEAM_STYLE = { write: [1, 8], read: [0.6, 5], context: [0.6, 5], excerpt: [0.3, 2.5] };
// Agent routes: the most hops lit at once, ms a hop stays fully lit after the orb lands, then ms to fade out.
const PATH_CAP = 60, PATH_HOLD = 8000, PATH_FADE = 6000;
// Cinematic camera: ms it stays paused after camera input, ms per idle orbit, and its spring rate (settles in ~2.5 s).
const CINE_PAUSE = 15000, CINE_TURN = 150000, CINE_EASE = 2.2;
const WINDOW_DAYS = { '24h': 1, '7d': 7, '30d': 30 };
// View switches kept across restarts (and shared with a popped-out graph window, which has the same origin).
const readSwitch = (key, fallback) => { try { const value = localStorage.getItem(key); return value === null ? fallback : value === '1'; } catch { return fallback; } };
const saveSwitch = (key, on) => { try { localStorage.setItem(key, on ? '1' : '0'); } catch { /* storage unavailable: the switch lasts this session */ } };
const escapeHtml =text => String(text).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
const ago = ms => ms < 90000 ? 'just now' : ms < 5400000 ? `${Math.round(ms / 60000)}m ago` : ms < 2 * DAY ? `${Math.round(ms / 3600000)}h ago` : `${Math.round(ms / DAY)}d ago`;

// Note spheres as frosted lanterns: a dark, slightly see-through shell with a soft Fresnel rim in the workspace
// colour, around a bright core that faces the camera; the lower coreSharp, the bigger the core. One shared
// function, so every note material compiles to the same program; each material carries its own uniforms.
function frostedShader(shader) {
  Object.assign(shader.uniforms, this.userData);
  shader.fragmentShader = `uniform vec3 rimColor;\nuniform float rimStrength;\nuniform float coreSharp;\n${shader.fragmentShader}`
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance *= pow( saturate( dot( normal, normalize( vViewPosition ) ) ), coreSharp );')
    .replace('#include <opaque_fragment>', 'outgoingLight += rimColor * rimStrength * pow( 1.0 - saturate( dot( normal, geometryViewDir ) ), 1.5 );\n\t#include <opaque_fragment>');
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
// Ribbon texture: a bright core with a soft falloff across the strip. With `flow`, light packets along it,
// repeating, so sliding the texture's offset shows energy moving.
function ribbonTexture(flow) {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 16;
  const ctx = canvas.getContext('2d'), image = ctx.createImageData(64, 16);
  for (let x = 0; x < 64; x++) for (let y = 0; y < 16; y++) {
    const across = (y - 7.5) / 7.5, along = flow ? 0.35 + 0.65 * ((1 + Math.cos((2 * Math.PI * x) / 64)) / 2) ** 3 : 1;
    const i = (y * 64 + x) * 4;
    image.data[i] = image.data[i + 1] = image.data[i + 2] = 255;
    image.data[i + 3] = 255 * along * (0.55 * Math.exp(-4 * across * across) + 0.45 * Math.exp(-30 * across * across));
  }
  ctx.putImageData(image, 0, 0);
  const map = new CanvasTexture(canvas);
  map.wrapS = RepeatWrapping;
  return map;
}

// A canvas-texture name tag that keeps a fixed on-screen size (`px`, in CSS pixels) at any zoom and draws over
// spheres. The canvas is drawn at twice that size for sharpness; sizeLabel() fits the sprite to the view.
function labelSprite(title, { px = 12.5, weight = 500, color = '#c4c3bf' } = {}) {
  const text = title.length > 24 ? `${title.slice(0, 23)}…` : title;
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'), font = `${weight} ${px * 2}px "Manrope Variable", sans-serif`;
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 12;
  canvas.height = Math.ceil(px * 2.9);
  ctx.font = font; // resizing the canvas resets its context state
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = px * 0.4;
  ctx.strokeStyle = '#171717';
  ctx.strokeText(text, 6, canvas.height / 2);
  ctx.fillStyle = color;
  ctx.fillText(text, 6, canvas.height / 2);
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;
  const sprite = new Sprite(new SpriteMaterial({ map, sizeAttenuation: false, depthTest: false, transparent: true }));
  sprite.center.set(0.5, 0); // sits above its node
  sprite.renderOrder = 1;
  sprite.raycast = () => {};
  return sprite;
}
// Without size attenuation a sprite's height on screen is scale.y / tanV of the view height; this makes it the
// canvas's height / 2 CSS pixels on a view `viewHeight` CSS pixels tall.
function sizeLabel(sprite, viewHeight, tanV) {
  const { width, height } = sprite.material.map.image, y = (height * tanV) / (viewHeight || 1);
  sprite.scale.set((y * width) / height, y, 1);
}

// Short verbs for the rows, so titles get the room; screen readers hear the full phrase.
const VERBS = { read: 'read', excerpt: 'searched', context: 'context', write: 'wrote', external: 'edited outside' };
const SAID = { read: 'read', excerpt: 'searched', context: 'pulled into context', write: 'wrote', external: 'changed outside Axiom' };
const since = ms => (ms < 10000 ? 'now' : ms < 60000 ? `${Math.floor(ms / 1000)}s` : ms < 3600000 ? `${Math.floor(ms / 60000)}m` : ms < DAY ? `${Math.floor(ms / 3600000)}h` : `${Math.floor(ms / DAY)}d`);
const describe = (row, notes) => {
  const who = row.source ?? 'A change', what = row.paths.length > 1 ? `${row.paths.length} notes` : notes.get(row.paths[0])?.title ?? row.paths[0];
  return row.kind === 'external' ? `${what} changed outside Axiom` : `${who} ${SAID[row.kind] ?? row.kind} ${what}`;
};

// The live activity log in the corner: newest at the bottom, older rows fading. Re-renders on events, and every
// few seconds for the relative times, never per frame. Screen readers hear at most one row every 10 s.
function ActivityLog({ rows, replay, notes, open, onOpen, cinematic, onPick }) {
  const [, setClock] = useState(0);
  const [expanded, setExpanded] = useState(null); // the search row showing its notes
  const [said, setSaid] = useState('');
  const saidAt = useRef(0);
  useEffect(() => {
    if (!rows.length || replay) return undefined;
    const id = setInterval(() => setClock(Date.now()), 5000);
    return () => clearInterval(id);
  }, [rows.length, replay]);
  useEffect(() => {
    const row = rows.at(-1);
    if (!row || !open) return undefined;
    const id = setTimeout(() => { saidAt.current = Date.now(); setSaid(describe(row, notes)); }, Math.max(0, saidAt.current + 10000 - Date.now()));
    return () => clearTimeout(id);
  }, [rows, open, notes]);
  if (!open) return <button type="button" className="graph-3d-log-open" onClick={() => onOpen(true)}>{replay ? 'Replay' : 'Live activity'} · {rows.length}</button>;
  const now = Date.now();
  const title = path => notes.get(path)?.title ?? path.split('/').at(-1).replace(/\.md$/, '');
  // A span, not a <button>: a button is always an inline-block, so a long title would drop below the verb and escape the 2-line clamp.
  const note = path => (
    <span role="button" tabIndex={0} className="graph-3d-log-note" style={{ color: workspaceColor(notes.get(path)?.ws ?? 'global') }} onClick={() => onPick(path)}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPick(path); } }} title={`${title(path)}\n${path}`}>{title(path)}</span>
  );
  return (
    <section className={`graph-3d-log${cinematic ? ' is-cinematic' : ''}`} aria-label={replay ? 'Replayed activity' : 'Live activity'}>
      <header>
        <span>{replay ? 'Replay' : 'Live activity'}</span>
        <button type="button" aria-label="Hide the activity log" onClick={() => onOpen(false)}>×</button>
      </header>
      {!rows.length && <p className="graph-3d-log-empty">Waiting for agents…</p>}
      <ol>
        {rows.map((row, i) => {
          const many = row.paths.length > 1;
          return (
            <li key={row.id} style={{ opacity: 0.4 + (0.6 * (i + 1)) / rows.length }} className={expanded === row.id ? 'is-open' : ''}>
              <span className="graph-3d-log-dot" style={{ background: AGENT_COLORS[row.source] ?? WRITE_COLOR }} aria-hidden="true" />
              <span className="graph-3d-log-text">
                {row.kind === 'external' ? <>{note(row.paths[0])} <span>{VERBS.external}</span></> : <>
                  <b>{row.source}</b> <span>{VERBS[row.kind] ?? row.kind}</span>{' '}
                  {many ? <button type="button" className="graph-3d-log-more" aria-expanded={expanded === row.id} onClick={() => setExpanded(expanded === row.id ? null : row.id)}>· {row.paths.length} notes</button> : note(row.paths[0])}
                </>}
              </span>
              <time dateTime={new Date(row.at).toISOString()}>{replay ? new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : since(now - row.at)}</time>
              {many && <ul className="graph-3d-log-notes">{row.paths.map(path => <li key={path}>{note(path)}</li>)}</ul>}
            </li>
          );
        })}
      </ol>
      <p className="sr-only" role="status" aria-live="polite">{said}</p>
    </section>
  );
}

export default function WorkspaceGraph3D({ graph, selected, spotlight, term, onSelect, onOpenNote, onOpenSplit, onPopOut, popout = false }) {
  const mountRef = useRef(null);
  const latest = useRef({});
  const sceneRef = useRef(null);
  const flyRef = useRef(null);
  const [heatWindow, setHeatWindow] = useState('7d');
  const [usedOnly, setUsedOnly] = useState(false);
  const [replay, setReplay] = useState({ cursor: null, playing: false });
  const [speed, setSpeed] = useState(10);
  const [follow, setFollow] = useState(false);
  const [help, setHelp] = useState(false);
  const [toast, setToast] = useState('');
  const [titles, setTitles] = useState(() => readSwitch('axiom-graph3d-titles', true));
  // A popped-out graph keeps its own Cinematic and log switches (on by default), so neither window flips the other's.
  const cineKey = popout ? 'axiom-graph3d-cinematic-popout' : 'axiom-graph3d-cinematic';
  const logKey = popout ? 'axiom-graph3d-activity-popout' : 'axiom-graph3d-activity';
  const [cinematic, setCinematic] = useState(() => readSwitch(cineKey, popout));
  const [cineResume, setCineResume] = useState(0); // epoch ms a paused Cinematic camera resumes at
  const [, setClock] = useState(0);
  const [log, setLog] = useState({ live: [], replay: [] });
  // null until the user opens or closes the log, so a narrow pane starts it folded. The old key was saved on every visit: only its '0' was a choice.
  const [logChoice, setLogChoice] = useState(() => readSwitch(logKey, readSwitch(popout ? 'axiom-graph3d-log-popout' : 'axiom-graph3d-log', true) ? null : false));
  const [narrow, setNarrow] = useState(false); // under 480px the log and key start folded, to leave the graph visible
  const logOpen = logChoice ?? !narrow;
  const [eventsVersion, setEventsVersion] = useState(0); // bumped when the scene's events change; the scrubber redraws from them
  const [scrubBox, setScrubBox] = useState({ width: 0, left: 0, outer: 0 }); // the scrubber's width and place in the timeline
  const [hoverX, setHoverX] = useState(null);
  const [dragging, setDragging] = useState(false);
  const scrubRef = useRef(null), histRef = useRef(null);
  latest.current = { selected, spotlight, term, onSelect, onOpenNote, onOpenSplit, heatWindow, usedOnly, follow, titles, cinematic, onReplay: setReplay, onCinePause: setCineResume,
    onLog: (mode, rows) => setLog(value => ({ ...value, [mode]: rows })), onEvents: () => setEventsVersion(value => value + 1), jumpBurst: direction => jumpBurst(direction) };

  // 3d-force-graph mutates what it is given; the 2D view owns graph.nodes.
  const data = useMemo(() => ({
    nodes: graph.nodes.map(({ path, title, degree, workspaceId, project: ws, external, _search }) => ({ path, title, degree, ws: workspaceId || ws || 'global', external, _search })),
    links: graph.edges.map(edge => ({ source: edge.source.path ?? edge.source, target: edge.target.path ?? edge.target })),
  }), [graph]);
  const notes = useMemo(() => new Map(data.nodes.map(node => [node.path, node])), [data]);

  useEffect(() => {
    const mount = mountRef.current;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const ring = ringTexture(), flowMap = ribbonTexture(true), streakMap = ribbonTexture(false);
    const base = new Color('#8a8a88'), white = new Color('#ffffff');
    const activity = new Map(); // path -> { at, source, kind }
    let heat = new Map(); // path -> uses in the selected window
    const pulses = new Map(); // path -> { start, kind, color }
    const byPath = new Map();
    let frame = 0, disposed = false;
    // Workspace tints, a little softer than the agent colours so rings, bursts and orbs still stand out.
    const tints = new Map();
    const tintOf = ws => tints.get(ws) ?? tints.set(ws, new Color(workspaceColor(ws)).lerp(base, 0.18)).get(ws);
    // Shared note materials per workspace and look: 0..4 = how hot the note is (a bigger, brighter core), plus
    // the selected note (strongest rim, in white) and dimmed notes (faded, no core or rim).
    const shells = new Map();
    const shellOf = (ws, look) => {
      const key = `${ws}|${look}`;
      if (shells.has(key)) return shells.get(key);
      const tint = tintOf(ws), dim = look === 'dim', pick = look === 'pick', heat = pick ? 4 : dim ? 0 : look;
      // The shell is a dark share of the tint, so the core and the rim carry the colour; a dimmed note has no core
      // or rim, so its faint body is lighter, or it would vanish.
      const material = new MeshLambertMaterial({ color: tint.clone().multiplyScalar(dim ? 0.5 : 0.12), emissive: tint.clone().multiplyScalar(dim ? 0 : 1 + 0.2 * heat),
        transparent: true, opacity: dim ? 0.15 : 0.85, depthWrite: !dim });
      material.userData = { rimColor: { value: pick ? white.clone() : tint.clone().lerp(white, 0.45) }, rimStrength: { value: dim ? 0 : pick ? 1.6 : 0.4 }, coreSharp: { value: 10 - 1.5 * heat } };
      material.onBeforeCompile = frostedShader;
      shells.set(key, material);
      return material;
    };
    const hubList = [...data.nodes].sort((a, b) => b.degree - a.degree).slice(0, HUB_LABELS).filter(node => node.degree >= 3);
    const hubs = new Set(hubList.map(node => node.path));

    const ringSprite = () => {
      const sprite = new Sprite(new SpriteMaterial({ map: ring, depthWrite: false, transparent: true }));
      sprite.visible = false;
      sprite.renderOrder = -1; // sorts with the shells by node, so a ring behind a shell shows through it
      sprite.raycast = () => {}; // rings must not steal hover/click from the node
      return sprite;
    };
    // One unit sphere, ring texture and set of materials shared by every node. three-forcegraph disposes them
    // when it drops a node; that only frees GPU copies, which three re-uploads on the next draw.
    const unitSphere = new SphereGeometry(1, 16, 12);
    const nodeObject = node => {
      const radius = 2 + Math.sqrt(Math.min(node.degree || 0, 40)); // capped, so one huge hub does not swamp the view
      const sphere = new Mesh(unitSphere, shellOf(node.ws, 0));
      sphere.scale.setScalar(radius);
      // The see-through shells (and their rings) draw first, back to front, so links, beams and paths are depth-tested
      // against them instead of sorting by their own (often central) positions and popping as the camera moves.
      sphere.renderOrder = -1;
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

    // A real link along a lit agent route shows in that agent's colour while the route is lit.
    const linkKey = (a, b) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);
    const linkKeys = new Set(data.links.map(link => linkKey(link.source.path ?? link.source, link.target.path ?? link.target)));
    const litLinks = new Map(); // linkKey -> { color, count }
    const linkColor = link => {
      const lit = litLinks.get(linkKey(link.source.path, link.target.path));
      if (lit) return lit.color;
      const pick = latest.current.selected;
      return !pick ? LINK : link.source.path === pick || link.target.path === pick ? LINK_ON : LINK_OFF;
    };
    let linkPick = latest.current.selected; // the selection the link colours were last drawn for

    // Orbit controls keep the horizon level (no roll), unlike the default trackball.
    const fg = ForceGraph3D({ controlType: 'orbit', rendererConfig: { alpha: true, antialias: true } })(mount)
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
    fg.d3Force('charge').distanceMax(CHARGE_RANGE);
    // Maya bindings: left tumbles, middle pans, right (with Alt) dollies; plain right is fly mode, below. A short
    // damping, so the loop sleeps soon after a drag.
    const controls = fg.controls();
    controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.DOLLY };
    controls.zoomToCursor = true;
    controls.enableDamping = !reduced;
    controls.dampingFactor = 0.2;
    fg.renderer().setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    // A key light from just above and left of the camera and a dim fill from the opposite side, so the
    // shells always read as round.
    const headlight = new DirectionalLight(0xffffff, 0.9 * Math.PI), fill = new DirectionalLight(0xffffff, 0.25 * Math.PI);
    headlight.position.set(-0.4, 0.5, 0);
    fill.position.set(0.5, -0.4, 0);
    headlight.target.position.set(0, 0, -1);
    fill.target = headlight.target;
    fg.camera().add(headlight, fill, headlight.target);
    fg.scene().add(fg.camera()); // a camera's children only light the scene when the camera is in it
    fg.lights([new AmbientLight(0xffffff, 0.35 * Math.PI)]);

    // Harnesses: one fixed, labelled core per usage source, on a ring around the notes. They sit outside the
    // force layout, so they never push notes and their beams never tangle with links. Built once, hidden until used.
    const harnessShape = new IcosahedronGeometry(1, 0);
    const harnesses = new Map(Object.entries(AGENT_COLORS).map(([source, hex]) => {
      const color = new Color(hex);
      const core = new Mesh(harnessShape, new MeshLambertMaterial({ color, emissive: color.clone().multiplyScalar(0.7) }));
      const label = labelSprite(source, { px: 14, weight: 600, color: hex });
      const group = new Group();
      group.add(core, label);
      group.visible = false;
      fg.scene().add(group);
      return [source, { source, group, core, label, count: 0 }];
    }));
    let cloud = null; // { x, y, z, rx, ry, deep }: centre and half-extents (across, up, depth) of the notes and the harness ring
    let nodeScale = 1; // notes, harnesses and orbs grow with the layout, so they keep their size on screen at the fitted zoom
    const HARNESS_SIZE = 9;
    const placeHarnesses = () => {
      const notes = data.nodes.filter(node => node.x !== undefined && used(node));
      if (!notes.length) return;
      // Percentiles, not extremes, so a few far isolates neither push the ring out nor shrink the fit.
      const quantile = (values, q) => values.sort((a, b) => a - b)[Math.floor(q * (values.length - 1))];
      const span = (axis, q) => { const values = notes.map(node => node[axis] || 0), lo = quantile(values, q), hi = quantile(values, 1 - q); return [(lo + hi) / 2, (hi - lo) / 2]; };
      // The camera looks down z, so the 5–95% box across (x) and up (y) the view centres and shapes the ring.
      const [x, across] = span('x', 0.05), [y, up] = span('y', 0.05), z = notes.reduce((sum, node) => sum + (node.z || 0), 0) / notes.length;
      const [, wide] = span('x', 0.02), [, tall] = span('y', 0.02), [, deep] = span('z', 0.02); // the fit keeps all but the farthest 2% in view
      const radius = quantile(notes.map(node => Math.hypot(node.x - x, node.y - y, (node.z || 0) - z)), 0.9) || SCALE_RADIUS / 2;
      const scale = Math.min(4, Math.max(0.5, radius / SCALE_RADIUS));
      if (Math.abs(scale - nodeScale) > 0.03 * nodeScale) { nodeScale = scale; paint(); }
      // An ellipse just outside the notes, past 1.25 × the 5–95% box and the 2–98% box. It lies in the cloud's front
      // plane: perspective spreads nearer notes outward, and nothing but rare outliers is nearer than that plane.
      const shownHarnesses = [...harnesses.values()].filter(harness => harness.count > 0), rx = Math.max(across * 1.25, wide * 1.05) || 1, ry = Math.max(up * 1.25, tall * 1.05) || 1;
      shownHarnesses.forEach((harness, i) => {
        const angle = Math.PI / 2 + (2 * Math.PI * i) / shownHarnesses.length; // evenly spaced, first at the top
        harness.group.position.set(x + rx * Math.cos(angle), y + ry * Math.sin(angle), z + deep);
        harness.core.scale.setScalar(HARNESS_SIZE * nodeScale);
        harness.label.position.y = (HARNESS_SIZE + 3) * nodeScale;
      });
      for (const harness of harnesses.values()) harness.group.visible = harness.count > 0;
      const pad = shownHarnesses.length ? (HARNESS_SIZE + 3) * nodeScale : 0;
      cloud = { x, y, z, deep, rx: Math.max(wide, shownHarnesses.length ? rx + pad : 0) || 1, ry: Math.max(tall, shownHarnesses.length ? ry + pad : 0) || 1 };
      wake();
    };
    // shortcut: the log keeps seven days, so the 30-day window counts seven days of touches; read daily counts per source if that matters.
    const countHarnesses = () => {
      const from = Date.now() - Math.min(WINDOW_DAYS[latest.current.heatWindow], 7) * DAY;
      for (const harness of harnesses.values()) harness.count = 0;
      for (const event of events) if (event.at >= from && harnesses.has(event.source)) harnesses.get(event.source).count++;
      placeHarnesses();
    };
    // Frame the notes and the harness ring (zoomToFit only knows the notes). The ring lies across the camera's view.
    let userMoved = false; // the user has turned or zoomed the camera since the last automatic fit or fly-to
    const fitAll = () => {
      userMoved = false;
      if (!cloud) return fg.zoomToFit(reduced ? 0 : 400, 40);
      // Fit into the band between the overlays: the controls and key on top, the timeline at the bottom.
      const box = mount.getBoundingClientRect(), overlay = selector => mount.parentElement.querySelector(selector)?.getBoundingClientRect();
      const top = Math.min(0.6, Math.max(0, ((overlay('.graph-3d-top')?.bottom ?? box.top) - box.top + 8) / (box.height || 1)));
      const bottom = Math.min(0.3, Math.max(0, (box.bottom - (overlay('.graph-3d-timeline')?.top ?? box.bottom) + 8) / (box.height || 1)));
      const camera = fg.camera(), tanV = Math.tan((camera.fov * Math.PI) / 360), tanH = tanV * camera.aspect;
      // Room for the top harness's label too: its height as a share of the view.
      const label = harnesses.get('claude').label.material.map.image.height / 2 / (box.height || 1), band = 1 - top - label - bottom;
      // Framed at the cloud's front plane, where the harness ring lies and nearer notes spread furthest on screen.
      const front = Math.max(cloud.ry / band / tanV, cloud.rx / tanH), dist = front + cloud.deep, y = cloud.y + (top + label + band / 2 - 0.5) * 2 * front * tanV;
      fg.cameraPosition({ x: cloud.x, y, z: cloud.z + dist }, { x: cloud.x, y, z: cloud.z }, reduced ? 0 : 400);
    };
    // Harness tooltips: the library only raycasts its own nodes, so these use the canvas's native title.
    const raycaster = new Raycaster(), pointer = new Vector2();
    const hoverHarness = event => {
      const rect = mount.getBoundingClientRect();
      pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(pointer, fg.camera());
      const shownHarnesses = [...harnesses.values()].filter(harness => harness.group.visible);
      const hit = raycaster.intersectObjects(shownHarnesses.map(harness => harness.core))[0];
      const harness = hit && shownHarnesses.find(item => item.core === hit.object);
      mount.title = harness ? `${harness.source} · ${harness.count} touches in window` : '';
    };
    mount.addEventListener('pointermove', hoverHarness, { passive: true });

    // Ribbons: camera-facing strips rebuilt on the CPU each frame into one buffer allocated up front, so every
    // strip in a pool shares one draw call. `add` takes a fixed number of points; `style(t)` gives the half-width
    // (world units, or CSS pixels when `pixels` is set) and opacity at each point, t running 0..1 along the strip.
    const ribbons = (strips, points, map) => {
      const geometry = new BufferGeometry(), vertices = strips * points * 2, index = [];
      geometry.setAttribute('position', new BufferAttribute(new Float32Array(vertices * 3), 3));
      geometry.setAttribute('uv', new BufferAttribute(new Float32Array(vertices * 2), 2));
      geometry.setAttribute('color', new BufferAttribute(new Float32Array(vertices * 4), 4)); // alpha per vertex
      for (let strip = 0; strip < strips; strip++) {
        for (let i = 0; i < points - 1; i++) { const a = (strip * points + i) * 2; index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
      }
      geometry.setIndex(index);
      geometry.setDrawRange(0, 0);
      const mesh = new Mesh(geometry, new MeshBasicMaterial({ map, vertexColors: true, transparent: true, blending: AdditiveBlending, depthWrite: false, side: DoubleSide }));
      mesh.frustumCulled = false; // rebuilt every frame, so its bounds are never current
      mesh.raycast = () => {};
      fg.scene().add(mesh);
      const { position, uv, color } = geometry.attributes, tangent = new Vector3(), view = new Vector3(), side = new Vector3();
      let count = 0;
      return {
        mesh,
        begin() { count = 0; },
        add(pts, { r, g, b }, style, uPerUnit = 0, pixels = false) {
          if (count === strips) return;
          const camera = fg.camera(), eye = camera.position;
          // World units per CSS pixel at unit distance, so pixel widths stay the same at any zoom.
          const perPixel = pixels ? (2 * Math.tan((camera.fov * Math.PI) / 360)) / (mount.clientHeight || 1) : 0;
          let along = 0;
          pts.forEach((p, i) => {
            const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(points - 1, i + 1)];
            if (i) along += p.distanceTo(prev);
            tangent.subVectors(next, prev);
            view.subVectors(eye, p);
            const scale = pixels ? view.length() * perPixel : 1;
            side.crossVectors(tangent, view).normalize();
            const [size, alpha] = style(i / (points - 1)), half = size * scale, v = (count * points + i) * 2;
            for (const edge of [0, 1]) {
              const sign = edge ? -half : half;
              position.setXYZ(v + edge, p.x + side.x * sign, p.y + side.y * sign, p.z + side.z * sign);
              uv.setXY(v + edge, along * uPerUnit, edge);
              color.setXYZW(v + edge, r, g, b, alpha);
            }
          });
          count++;
        },
        end() {
          geometry.setDrawRange(0, count * (points - 1) * 6);
          mesh.visible = count > 0; // three still issues a draw call for an empty range
          position.needsUpdate = uv.needsUpdate = color.needsUpdate = true;
        },
      };
    };
    const BEAM_POINTS = 17, STREAK_POINTS = TRAIL;
    const beamRibbons = ribbons(BEAM_CAP, BEAM_POINTS, flowMap); // the beams, with light flowing along them
    const streaks = ribbons(BEAM_CAP + Object.keys(AGENT_COLORS).length, STREAK_POINTS, streakMap); // spark tails and orb trails
    const beamPts = Array.from({ length: BEAM_POINTS }, () => new Vector3());
    const streakPts = Array.from({ length: STREAK_POINTS }, () => new Vector3());
    // A quadratic arc from the harness to the note, bowed outward from the graph's centre, so beams fan out.
    const control = new Vector3(), outward = new Vector3(), from = new Vector3(), to = new Vector3();
    const arcAt = (t, out) => out.set(0, 0, 0).addScaledVector(from, (1 - t) ** 2).addScaledVector(control, 2 * (1 - t) * t).addScaledVector(to, t * t);
    const aim = item => {
      from.copy(item.harness.group.position);
      to.set(item.node.x, item.node.y, item.node.z || 0);
      control.addVectors(from, to).multiplyScalar(0.5);
      outward.set(control.x - cloud.x, control.y - cloud.y, control.z - cloud.z);
      if (outward.lengthSq() < 1) outward.set(0, 0, 1);
      control.addScaledVector(outward.normalize(), from.distanceTo(to) * 0.3);
    };
    // One beam per harness and note: more touches within the fade keep it lit, a little stronger, with a new spark.
    const beams = new Map(); // `${source}|${path}` -> { harness, node, event, color, style, boost, last, spark, arrived }
    let beamsShown = false;
    const strongest = (a, b) => (BEAM_STYLE[a]?.[0] ?? 0) >= (BEAM_STYLE[b]?.[0] ?? 0) ? a : b;
    const beam = event => {
      const harness = harnesses.get(event.source), node = placed(event.path);
      if (!harness?.group.visible || !node || !used(node) || !cloud) return false;
      const key = `${event.source}|${event.path}`, now = performance.now(), item = beams.get(key);
      beams.delete(key); // re-inserted last, so the cap drops the beam touched longest ago
      beams.set(key, item ? { ...item, event, kind: strongest(item.kind, event.kind), boost: Math.min(1.6, item.boost + 0.15), last: now, spark: now, arrived: false }
        : { harness, node, event, kind: event.kind, color: new Color(colorOf(event)), boost: 1, last: now, spark: now, arrived: false });
      if (beams.size > BEAM_CAP) beams.delete(beams.keys().next().value);
      harness.flash = now;
      wake();
      return true;
    };
    const stepBeams = now => {
      if (!beams.size && !beamsShown) return false;
      const travel = reduced ? 0 : BEAM_TRAVEL; // reduced motion: no spark or flow; the arc appears and fades
      if (!reduced) flowMap.offset.x = (-now / 1000) * BEAM_FLOW;
      beamRibbons.begin();
      for (const [key, item] of beams) {
        const fade = 1 - Math.max(0, now - item.last - travel) / BEAM_FADE;
        if (fade <= 0) { beams.delete(key); continue; }
        const [strength, width] = BEAM_STYLE[item.kind] ?? BEAM_STYLE.read, alpha = Math.min(1, strength * item.boost) * fade;
        aim(item);
        beamPts.forEach((p, i) => arcAt(i / (BEAM_POINTS - 1), p));
        beamRibbons.add(beamPts, item.color, t => [(width / 2) * (1 - 0.6 * t), alpha], 1 / 30, true); // tapers toward the note
        const t = travel ? Math.min(1, (now - item.spark) / travel) : 1;
        if (t < 1) {
          // The spark: a short comet along the arc, widest and brightest at its head.
          const head = t * t * (3 - 2 * t), tail = Math.max(0, head - 0.2);
          streakPts.forEach((p, i) => arcAt(tail + ((head - tail) * i) / (STREAK_POINTS - 1), p));
          streaks.add(streakPts, item.color, s => [width * 1.3 * s, s], 0, true);
        } else if (!item.arrived) { item.arrived = true; pulse(item.event.path, item.event.kind, colorOf(item.event)); }
      }
      beamRibbons.end();
      for (const harness of harnesses.values()) {
        const flash = reduced ? 0 : Math.max(0, 1 - (now - (harness.flash || 0)) / 400); // the harness end flashes as a spark leaves
        harness.core.scale.setScalar(HARNESS_SIZE * nodeScale * (1 + 0.4 * flash));
      }
      beamsShown = beams.size > 0;
      return beamsShown;
    };
    // Agent routes: each hop an orb makes (note A to note B) leaves a lit path that grows with the orb, holds,
    // then fades, so a run of hops reads as a route tailing off. One per agent and hop; walking it again
    // re-lights it, a little stronger. Bowed to one side by direction and agent, so overlapping hops do not stack.
    const pathRibbons = ribbons(PATH_CAP, BEAM_POINTS, flowMap);
    const paths = new Map(); // `${source}|${from}|${to}` -> { a, b, source, color, kind, boost, start, travel, lit, link }
    let pathsShown = false;
    const relink = () => fg.linkColor(linkColor);
    const dropPath = (key, item) => {
      paths.delete(key);
      const lit = item.link && litLinks.get(item.link);
      if (lit && !--lit.count) { litLinks.delete(item.link); relink(); }
    };
    const hop = (source, fromPath, event, now, travel) => {
      const a = placed(fromPath), b = placed(event.path);
      if (!a || !b || a === b) return;
      const key = `${source}|${fromPath}|${event.path}`, item = paths.get(key);
      paths.delete(key); // re-inserted last, so the cap drops the hop walked longest ago
      if (item) paths.set(key, { ...item, kind: strongest(item.kind, event.kind), boost: Math.min(1.6, item.boost + 0.15), lit: now + travel });
      else {
        const link = linkKeys.has(linkKey(a.path, b.path)) ? linkKey(a.path, b.path) : null, color = colorOf(event);
        paths.set(key, { a, b, source, color: new Color(color), kind: event.kind, boost: 1, start: now, travel, lit: now + travel, link });
        if (link) {
          const lit = litLinks.get(link) ?? litLinks.set(link, { count: 0 }).get(link);
          lit.count++;
          lit.color = color;
          relink();
        }
      }
      if (paths.size > PATH_CAP) { const [oldest] = paths; dropPath(...oldest); }
      wake();
    };
    const side = new Vector3(), WORLD_UP = new Vector3(0, 1, 0), SOURCES = Object.keys(AGENT_COLORS);
    const stepPaths = now => {
      if (!paths.size && !pathsShown) return false;
      pathRibbons.begin();
      for (const [key, item] of paths) {
        const fade = 1 - Math.max(0, now - item.lit - PATH_HOLD) / PATH_FADE;
        if (fade <= 0) { dropPath(key, item); continue; }
        if (!used(item.a) || !used(item.b)) continue;
        // Brighter than a beam of the same kind: a path runs through the cloud, among the links.
        const [strength, width] = BEAM_STYLE[item.kind] ?? BEAM_STYLE.read, alpha = Math.min(1, 1.5 * strength * item.boost) * fade;
        const t = item.travel ? Math.min(1, (now - item.start) / item.travel) : 1, head = t * t * (3 - 2 * t); // keeps pace with the orb
        from.set(item.a.x, item.a.y, item.a.z || 0);
        to.set(item.b.x, item.b.y, item.b.z || 0);
        side.subVectors(to, from).cross(WORLD_UP);
        if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
        control.addVectors(from, to).multiplyScalar(0.5).addScaledVector(side.normalize(), from.distanceTo(to) * (0.08 + 0.03 * SOURCES.indexOf(item.source)));
        beamPts.forEach((p, i) => arcAt((head * i) / (BEAM_POINTS - 1), p));
        pathRibbons.add(beamPts, item.color, () => [width / 2, alpha], 1 / 30, true);
      }
      pathRibbons.end();
      pathsShown = paths.size > 0;
      return pathsShown;
    };
    const disposeHarnesses = () => {
      mount.removeEventListener('pointermove', hoverHarness);
      for (const { group, core, label } of harnesses.values()) {
        fg.scene().remove(group);
        core.material.dispose();
        label.material.map.dispose();
        label.material.dispose();
      }
      for (const { mesh } of [beamRibbons, streaks, pathRibbons]) { fg.scene().remove(mesh); mesh.geometry.dispose(); mesh.material.dispose(); }
      harnessShape.dispose();
    };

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
    let cursor = null, playing = false, speed = 1, lastStep = 0, lastReport = 0, replayGlow = new Map(), stopAt = null; // stopAt: where a burst jump pauses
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
        const size = node.view.size = node.view.radius * nodeScale * (1 + 0.9 * warmth);
        sphere.scale.setScalar(size);
        sphere.material = shellOf(node.ws, !lit ? 'dim' : node.path === pick ? 'pick' : Math.round(4 * warmth));
        mark.visible = node.path === pick; // a white ring outside the agent ring
        mark.scale.setScalar(size * RING * 1.3);
        if (label) { label.position.y = size + 3 * nodeScale; label.material.opacity = lit ? 1 : 0.2; }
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
      countHarnesses(); // the window decides which harnesses show
      paint();
      cullLabels(); // heat resizes nodes, which moves their labels
      if (latest.current.usedOnly) filter();
    });

    // One orb per agent: it flies to each note the agent touches, in event order, and bursts it on arrival.
    // It is a small copy of its harness's core (same shape and material), so it reads as that harness moving.
    const orbs = new Map(); // source -> { body, color, history, queue, beamed, leg, pos, idleSince }
    const ORB_SIZE = 4.5;
    const makeOrb = source => {
      const body = new Mesh(harnessShape, harnesses.get(source).core.material);
      body.scale.setScalar(ORB_SIZE * nodeScale);
      body.raycast = () => {};
      fg.scene().add(body);
      return { body, color: new Color(AGENT_COLORS[source]), history: [], queue: [], beamed: new Set(), leg: null, pos: null, idleSince: 0 };
    };
    // The harness owns the orb's geometry and material, so only the mesh leaves the scene here.
    const disposeOrbs = () => { for (const { body } of orbs.values()) fg.scene().remove(body); orbs.clear(); };
    const placed = path => { const node = byPath.get(path); return node?.x === undefined ? null : node; };
    // A beamed event bursts when its spark lands, so the orb does not burst it again.
    const arrive = (orb, event, now) => { orb.idleSince = now; if (!orb.beamed.delete(event)) pulse(event.path, event.kind, colorOf(event)); };
    const stepOrb = (orb, now) => {
      if (!orb.leg && orb.queue.length) {
        const event = orb.queue.shift(), target = placed(event.path);
        // At first, or after it has faded, the orb sets out from its harness: a new burst is not a hop from the last one's notes.
        if (!orb.pos || now - orb.idleSince > ORB_IDLE + ORB_FADE) { const { x, y, z } = harnesses.get(event.source).group.position; orb.pos = { x, y, z }; orb.at = null; }
        const at = orb.at;
        // A watchable pace for a burst; only a real backlog (a big search, fast replay) hurries the legs.
        if (target && !reduced) orb.leg = { event, from: { ...orb.pos }, start: now, duration: Math.max(150, Math.min(900, 3600 / (1 + orb.queue.length))) };
        else if (target) { orb.pos = { x: target.x, y: target.y, z: target.z }; arrive(orb, event, now); } // reduced motion: jump
        if (target) { if (at) hop(event.source, at, event, now, orb.leg?.duration ?? 0); orb.at = event.path; }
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
      orb.body.position.set(orb.pos.x, orb.pos.y, orb.pos.z);
      orb.body.scale.setScalar(ORB_SIZE * nodeScale * opacity); // shrinks away: the material is shared with the harness
      orb.body.visible = opacity > 0;
      // The trail: a fading streak through the last frames' positions, newest first; it shrinks into a resting orb.
      orb.history.unshift(orb.leg ? new Vector3(orb.pos.x, orb.pos.y, orb.pos.z) : null);
      orb.history.length = Math.min(orb.history.length, TRAIL);
      const end = orb.history.indexOf(null), length = end === -1 ? orb.history.length : end;
      if (!reduced && length > 1) {
        streakPts.forEach((p, i) => p.copy(orb.history[Math.min(length - 1, STREAK_POINTS - 1 - i)])); // oldest first
        streaks.add(streakPts, orb.color, t => [2.4 * nodeScale * t, 0.8 * t * opacity]);
      }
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
      if (stopAt !== null) cursor = Math.min(cursor, stopAt);
      const fed = events.filter(event => event.at > from && event.at <= cursor);
      for (const event of fed) replayGlow.set(event.path, event);
      // A jumped-to burst plays like live, one beam and hop after another; ordinary replay keeps its own pace.
      if (stopAt !== null) paceBatch(fed).forEach((delay, i) => setTimeout(() => { if (cursor !== null) visit(fed[i]); }, delay));
      else fed.forEach(visit);
      if (fed.length) paint();
      if (cursor === stopAt) return pause();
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
      streaks.begin();
      // Every stepper runs each frame (no short-circuit): each one draws as well as reporting whether it is busy.
      let busy = [stepBeams(now), stepPaths(now), stepFly(now), stepCine(now)].includes(true) || playing || pulses.size > 0;
      for (const orb of orbs.values()) busy = stepOrb(orb, now) || busy;
      streaks.end();
      // An arrival's pulse may already have woken the next frame; never run two loops.
      if (disposed || frame) return;
      if (busy || now - lastWake < SETTLE || now - engineAt < SETTLE) frame = requestAnimationFrame(tick);
      else { // nothing moves: stop the library's every-frame render until the next wake()
        paused = true;
        fg.pauseAnimation();
        // One last frame, so a camera tween that finished after the library's last frame (slow or background tabs) shows, with its labels.
        cullLabels();
        fg.renderer().render(fg.scene(), fg.camera());
      }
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
    // The activity log: the same events the beams show, live (or replayed while replaying), handed to React per
    // event, never per frame. A search's excerpts from one agent fold into one row.
    const LOG_ROWS = 10, rows = { live: [], replay: [] };
    let rowId = 0;
    const logEvent = (event, external = false) => {
      const mode = cursor === null ? 'live' : 'replay', list = rows[mode], last = list.at(-1);
      if (!external && event.kind === 'excerpt' && last?.kind === 'excerpt' && last.source === event.source && Math.abs(event.at - last.at) < 5000) {
        list[list.length - 1] = { ...last, at: Math.max(last.at, event.at), paths: last.paths.includes(event.path) ? last.paths : [...last.paths, event.path] };
      } else list.push({ id: ++rowId, source: external ? null : event.source, kind: external ? 'external' : event.kind, paths: [event.path], at: event.at });
      if (list.length > LOG_ROWS) list.splice(0, list.length - LOG_ROWS);
      latest.current.onLog(mode, list.slice());
    };
    const clearReplayLog = () => { rows.replay = []; latest.current.onLog('replay', []); };
    const visit = event => {
      if (disposed || !byPath.has(event.path)) return;
      logEvent(event);
      cineTouch(event.source, event.path);
      if (!harnesses.has(event.source)) return pulse(event.path, event.kind, colorOf(event)); // no harness, so no orb
      if (!orbs.has(event.source)) orbs.set(event.source, makeOrb(event.source));
      const orb = orbs.get(event.source);
      orb.queue.push(event);
      if (beam(event)) orb.beamed.add(event);
      // A burst far larger than the orb can fly (a big search, fast replay) pulses the overflow in place.
      while (orb.queue.length > ORB_QUEUE) { const skipped = orb.queue.shift(); if (!orb.beamed.delete(skipped)) pulse(skipped.path, skipped.kind, colorOf(skipped)); }
      wake();
    };
    // Live pulses wait while scrubbing or replaying, then play when the view returns to Live.
    const later = [];
    const whenLive = show => {
      if (cursor === null) return show();
      later.push(show);
      if (later.length > 500) later.shift();
    };
    const halt = () => { for (const orb of orbs.values()) { orb.queue.length = 0; orb.beamed.clear(); orb.leg = null; } };
    const seek = time => {
      cursor = Math.min(time, Date.now());
      stopAt = null;
      replayGlow = new Map();
      for (const event of events) if (event.at <= cursor) replayGlow.set(event.path, event);
      halt();
      clearReplayLog();
      paint();
      report();
    };
    const play = (rate, until = null) => {
      if (cursor === null) seek(Date.now() - (latest.current.heatWindow === '24h' ? DAY : 7 * DAY));
      speed = rate;
      stopAt = until;
      playing = true;
      lastStep = performance.now();
      report();
      wake();
    };
    const pause = () => { playing = false; stopAt = null; report(); };
    function goLive() {
      playing = false;
      cursor = stopAt = null;
      halt();
      clearReplayLog();
      paint();
      report();
      for (const show of later.splice(0)) show();
    }
    // A burst jump starts a second before the burst and pauses at its end, so it plays once.
    const jump = (burst, rate) => { seek(burst.start - 1000); play(rate, burst.end); };
    sceneRef.current = { paint, loadHeat, filter, seek, play, pause, goLive, jump, relabel: () => { cullLabels(); wake(); },
      cinematic: () => { cine.pausedUntil = cine.last = 0; shots.reset(); cineLater(); wake(); } };

    const events = []; // the 7-day activity log, oldest first
    sceneRef.current.events = events; // the scrubber's histogram and bursts read it when told it changed
    const remember = (path, act) => { if (!(activity.get(path)?.at > act.at)) activity.set(path, act); };
    const absorb = (body, live) => {
      if (disposed || !body?.healthy) return;
      // `activity` (last use per note, older than the log) seeds the rings; `events` drive bursts.
      for (const item of body.activity) remember(item.path, { at: Date.parse(item.at), source: item.source, kind: item.kind });
      const fresh = body.events.map(item => ({ path: item.path, at: Date.parse(item.at), source: item.source, kind: item.kind }));
      for (const event of fresh) { events.push(event); remember(event.path, event); }
      if (fresh.length) latest.current.onEvents();
      since = [since, body.activity.at(-1)?.at, body.events.at(-1)?.at].filter(Boolean).sort().at(-1);
      countHarnesses(); // before the visits, so a harness's first event already has its node to beam from
      // A batch is played out, not dropped in one frame: a hook's burst of notes becomes a sweep of beams and a tour.
      if (live) paceBatch(fresh).forEach((delay, i) => setTimeout(() => whenLive(() => visit(fresh[i])), delay));
      else { const known = new Set(data.nodes.map(node => node.path)); for (const event of fresh.filter(item => known.has(item.path)).slice(-LOG_ROWS)) logEvent(event); } // opens with the latest few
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
          if (!disposed) refresh().then(() => { for (const path of paths) if (!loggedWrite(path, heard - 5000)) whenLive(() => { pulse(path, 'write', WRITE_COLOR); cineTouch(null, path); if (byPath.has(path)) logEvent({ path, at: Date.now() }, true); }); });
        }, 800);
      },
    });

    fg.graphData(data);
    filter();
    loadHeat();
    paint();
    let fitted = false;
    fg.onEngineStop(() => {
      placeHarnesses(); // the settled layout decides the ring and the node scale
      cullLabels(); // also runs after a visibility change, which brings back labelled nodes
      if (!fitted) { fitted = true; if (!cineOn()) fitAll(); } // Cinematic frames the cloud itself
      wake(); // render the settled frame (and the zoom tween)
    });
    let flyingUntil = 0, followed = null, ticks = 0;
    flyRef.current = path => {
      cinePause(); // selecting a note, here or from a list, is camera input
      const node = byPath.get(path);
      if (!node || node.x === undefined) return;
      const dist = Math.max(90, node.view.size * 10), ratio = 1 + dist / Math.hypot(node.x, node.y, node.z || 1); // keeps a big note's rings in view
      flyingUntil = performance.now() + (reduced ? 0 : 700);
      userMoved = false;
      fg.cameraPosition({ x: node.x * ratio, y: node.y * ratio, z: (node.z || 0) * ratio }, node, reduced ? 0 : 700);
      wake();
    };
    // Cinematic: while on and Live, the camera drifts on a slow orbit around the whole cloud and eases toward live
    // activity (the agent's harness and the route it is walking), one shot per hold window, then drifts back out
    // when things go quiet. Camera input pauses it for CINE_PAUSE ms. Reduced motion: instant cuts, at most one per
    // 8 s, and the plain overview instead of the orbit.
    const shots = createShots({ reduced });
    const cine = { pausedUntil: 0, last: 0, timer: 0, orbit: null, framed: false, vel: new Vector3(), lookVel: new Vector3(), goal: new Vector3(), aimAt: new Vector3(), step: new Vector3() };
    const cineOn = () => Boolean(latest.current.cinematic && cursor === null && cloud && !flying && !document.hidden);
    // No frame loop runs during a pause or between reduced-motion cuts, so one timer wakes the next check.
    const cineLater = () => {
      clearTimeout(cine.timer);
      if (disposed || !latest.current.cinematic) return;
      const now = performance.now(), wait = Math.max(cine.pausedUntil - now, reduced ? shots.due(now) : 0);
      if (wait < Infinity) cine.timer = setTimeout(wake, wait + 20);
    };
    const cineTouch = (source, path) => {
      if (!latest.current.cinematic || cursor !== null) return; // live only; replay keeps its own camera
      shots.touch(source, path, performance.now());
      cineLater();
    };
    const cinePause = () => {
      if (!latest.current.cinematic) return;
      cine.pausedUntil = performance.now() + CINE_PAUSE;
      latest.current.onCinePause(Date.now() + CINE_PAUSE);
      cineLater();
    };
    // Distance at which a sphere `across` wide and `up` tall (radii) just fits the view.
    const fitDist = (across, up) => {
      const camera = fg.camera(), v = (camera.fov * Math.PI) / 360, h = Math.atan(Math.tan(v) * camera.aspect);
      return Math.max(across / Math.sin(h), up / Math.sin(v));
    };
    // The idle orbit: about one turn per CINE_TURN, with a slight push in and out and a gentle bob, framing the
    // notes and the harness ring from any side.
    const idleGoal = now => {
      const camera = fg.camera(), { x, y, z } = cloud;
      if (!cine.orbit) cine.orbit = { at: now, angle: Math.atan2(camera.position.x - x, camera.position.z - z) }; // from where the camera is
      const t = (now - cine.orbit.at) / 1000, angle = cine.orbit.angle + (2000 * Math.PI * t) / CINE_TURN, lift = 0.12 * Math.sin((2 * Math.PI * t) / 27);
      const dist = fitDist(Math.hypot(cloud.rx, cloud.deep), cloud.ry) * (1 + 0.05 * Math.sin((2 * Math.PI * t) / 40));
      cine.goal.set(x + dist * Math.sin(angle) * Math.cos(lift), y + dist * Math.sin(lift), z + dist * Math.cos(angle) * Math.cos(lift));
      cine.aimAt.set(x, y, z);
    };
    // A shot of an agent at work: its harness, its orb and its latest notes. The camera looks across the line from
    // the harness to the route, so both spread over the screen, turned about 25° toward the harness and a little
    // above (a 3/4 view), on whichever side the camera already is. Without a harness (an unlogged change), the
    // same from the camera's current side.
    const shotGoal = ({ agent, paths }) => {
      const points = paths.map(placed).filter(node => node && used(node)).map(node => new Vector3(node.x, node.y, node.z || 0));
      if (!points.length) return false;
      const harness = harnesses.get(agent), orb = orbs.get(agent)?.pos, camera = fg.camera();
      if (orb) points.push(new Vector3(orb.x, orb.y, orb.z));
      const centre = points.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(points.length);
      let reach = Math.max(...points.map(p => p.distanceTo(centre))) + 20 * nodeScale;
      const toward = harness?.group.visible ? harness.group.position.clone().sub(centre) : new Vector3();
      if (toward.lengthSq()) { reach = Math.max(reach, toward.length() * 0.6 + 12 * nodeScale); centre.addScaledVector(toward, 0.4); }
      const across = toward.clone().cross(WORLD_UP), side = camera.position.clone().sub(centre).setY(0);
      const dir = across.lengthSq() > 1e-6 ? across.normalize() : side.lengthSq() > 1e-6 ? side.normalize() : new Vector3(0, 0, 1);
      if (dir.dot(side) < 0) dir.negate();
      const turn = toward.setY(0).lengthSq() > 1e-6 ? toward.normalize() : dir.clone().applyAxisAngle(WORLD_UP, Math.PI / 2);
      dir.multiplyScalar(Math.cos(0.45)).addScaledVector(turn, Math.sin(0.45)).normalize();
      const dist = Math.max(fitDist(reach, reach * 0.8), 60 * nodeScale);
      cine.goal.copy(centre).addScaledVector(dir, dist).addScaledVector(WORLD_UP, dist * 0.25);
      cine.aimAt.copy(centre);
      return true;
    };
    // Critically damped: eases in and settles without overshoot, whatever the goal does.
    const spring = (x, v, goal, dt) => {
      v.addScaledVector(cine.step.subVectors(goal, x), CINE_EASE * CINE_EASE * dt).divideScalar(1 + 2 * CINE_EASE * dt);
      x.addScaledVector(v, dt);
    };
    const stepCine = now => {
      if (!cineOn() || now < cine.pausedUntil) { cine.last = 0; return false; }
      const first = !cine.last, dt = first ? 0 : Math.min(1, (now - cine.last) / 1000);
      cine.last = now;
      if (first) { cine.vel.set(0, 0, 0); cine.lookVel.set(0, 0, 0); cine.orbit = null; shots.reset(); } // ease in from wherever the camera is
      const { shot, changed } = shots.next(now);
      if (changed || first) cine.framed = shot ? shotGoal(shot) : false;
      if (reduced) {
        if (changed || first) { if (cine.framed) fg.cameraPosition(cine.goal, cine.aimAt, 0); else fitAll(); }
        cineLater();
        return false;
      }
      if (cine.framed) cine.orbit = null;
      else idleGoal(now);
      const camera = fg.camera();
      // Small steps, so a slow or dropped frame keeps time instead of slowing the move or overshooting.
      for (let left = dt; left > 0; left -= 1 / 60) {
        spring(camera.position, cine.vel, cine.goal, Math.min(left, 1 / 60));
        spring(controls.target, cine.lookVel, cine.aimAt, Math.min(left, 1 / 60));
      }
      camera.lookAt(controls.target); // the controls' own update keeps aiming at the target
      userMoved = true; // the view is no longer the automatic fit, so a resize does not refit over it
      return true;
    };

    // Labels keep a fixed screen size, so hide any that would overlap a bigger hub's label, and any whose hub is too
    // small on screen to be worth naming. Runs on layout ticks, camera moves and resizes only.
    const point = new Vector3();
    const cullLabels = () => {
      const camera = fg.camera(), placed = [], height = mount.clientHeight, tanV = Math.tan((camera.fov * Math.PI) / 360);
      for (const { label } of harnesses.values()) sizeLabel(label, height, tanV);
      const titles = latest.current.titles; // off: notes are named by their hover tooltip only
      for (const node of hubList) {
        const label = node.view?.label;
        if (!label || node.x === undefined) continue;
        if (!titles) { label.visible = false; continue; }
        sizeLabel(label, height, tanV);
        point.set(node.x, node.y + node.view.size + 3 * nodeScale, node.z || 0);
        const shown = (node.view.size * height) / (point.distanceTo(camera.position) * tanV) >= LABEL_MIN_PX;
        point.project(camera);
        const tall = label.scale.y / tanV, wide = (tall * label.scale.x) / label.scale.y / camera.aspect;
        const box = { left: point.x - wide / 2, right: point.x + wide / 2, bottom: point.y, top: point.y + tall };
        label.visible = shown && point.z < 1 && !placed.some(other => box.left < other.right && box.right > other.left && box.bottom < other.top && box.top > other.bottom);
        if (label.visible) placed.push(box);
      }
    };
    const onCamera = () => { cullLabels(); wake(); };
    controls.addEventListener('change', onCamera);
    // Damping and camera tweens run inside the render loop, so a press or wheel must restart it; pointer
    // moves also drive hover tooltips, and a click needs one frame to find the node under it.
    const onStart = () => { userMoved = true; cinePause(); wake(); };
    controls.addEventListener('start', onStart);
    controls.addEventListener('end', cinePause); // counts from the end of a long drag, not its start
    const pointerEvents = ['pointermove', 'pointerdown', 'wheel'];
    for (const type of pointerEvents) mount.addEventListener(type, wake, { passive: true });

    // Fly mode: hold the right button to look around in place; WASD moves, Q/E down and up, Shift faster, and the
    // wheel sets the speed. On release the orbit pivot sits in front of the camera, as far away as it was.
    const graphEl = mount.parentElement, held = new Set(), euler = new Euler(0, 0, 0, 'YXZ'), move = new Vector3();
    let flying = null, fast = false, flySpeed = 1, flyAt = 0, toastTimer = 0;
    const stepFly = now => {
      const dt = Math.min(0.1, (now - flyAt) / 1000); // a slow or background frame must not jump
      flyAt = now;
      if (!flying || !held.size) return false;
      const { x, y, z } = flyVector(held), camera = fg.camera();
      move.set(x, 0, -z).applyQuaternion(camera.quaternion);
      move.y += y;
      if (move.lengthSq() > 0) {
        camera.position.addScaledVector(move.normalize(), nodeScale * SCALE_RADIUS * FLY_RATE * flySpeed * (fast ? 3 : 1) * dt);
        cullLabels();
      }
      return true;
    };
    const startFly = event => {
      const camera = fg.camera();
      controls.dispatchEvent({ type: 'start' }); // cancels camera tweens (the library) and marks the view as the user's
      flying = { dist: camera.position.distanceTo(controls.target) || SCALE_RADIUS };
      controls.enabled = false; // orbit controls ignore this press and stop re-aiming the camera at the pivot
      euler.setFromQuaternion(camera.quaternion, 'YXZ');
      euler.z = 0;
      // On the canvas, so the release still passes the library's click tracker (a stale press would swallow the next click).
      try { fg.renderer().domElement.setPointerCapture(event.pointerId); } catch { /* a synthetic or ended pointer */ }
      graphEl.focus({ preventScroll: true }); // so WASD reaches the graph, not a field that had focus
    };
    const endFly = () => {
      held.clear();
      if (!flying) return;
      const camera = fg.camera();
      controls.target.copy(camera.getWorldDirection(move).multiplyScalar(flying.dist).add(camera.position));
      flying = null;
      controls.enabled = true;
      controls.update();
      controls.dispatchEvent({ type: 'end' });
      wake();
    };
    const onFlyDown = event => {
      if (event.button === 2 && !event.altKey && event.pointerType === 'mouse') startFly(event);
    };
    const onFlyLook = event => {
      if (!flying) return;
      euler.y -= event.movementX * LOOK;
      euler.x = clampPitch(euler.x - event.movementY * LOOK);
      fg.camera().quaternion.setFromEuler(euler);
      cullLabels();
      wake();
    };
    const onFlyUp = event => { if (event.button === 2) endFly(); };
    const onFlyWheel = event => {
      if (!flying) return;
      event.preventDefault();
      event.stopPropagation();
      flySpeed = nextFlySpeed(flySpeed, event.deltaY);
      setToast(speedLabel(flySpeed));
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => setToast(''), 1200);
    };
    const onContextMenu = event => event.preventDefault(); // the canvas only: right and Alt+right drags are camera moves
    // Keys act while the graph has focus or the pointer is over it, never while typing in a field.
    const onKey = event => {
      fast = event.shiftKey;
      if (!graphEl.contains(document.activeElement) && !graphEl.matches(':hover')) return;
      const action = cameraKey(event, Boolean(flying));
      if (!action) return;
      event.preventDefault();
      if (action === 'burst-prev' || action === 'burst-next') return latest.current.jumpBurst(action === 'burst-next' ? 1 : -1);
      cinePause();
      if (action === 'fly') {
        if (!held.size) flyAt = performance.now();
        held.add(event.code);
        wake();
      } else if (action === 'frame' && latest.current.selected) flyRef.current?.(latest.current.selected);
      else fitAll();
    };
    const onKeyUp = event => { fast = event.shiftKey; held.delete(event.code); };
    const onHidden = () => { if (document.hidden) endFly(); else wake(); }; // hidden: no frames at all; shown again: Cinematic carries on
    mount.addEventListener('pointerdown', onFlyDown, { capture: true }); // before the orbit controls on the canvas
    mount.addEventListener('pointermove', onFlyLook);
    mount.addEventListener('pointerup', onFlyUp);
    mount.addEventListener('pointercancel', endFly);
    mount.addEventListener('lostpointercapture', endFly);
    mount.addEventListener('wheel', onFlyWheel, { capture: true, passive: false });
    mount.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', endFly);
    document.addEventListener('visibilitychange', onHidden);
    // Follow: while the layout moves the selected note, move the camera with it. Engine ticks stop
    // when the layout settles, so this adds no loop of its own.
    fg.onEngineTick(() => {
      engineAt = performance.now();
      if (++ticks % 20 === 0) placeHarnesses(); // notes grow with the cloud as it spreads, instead of jumping at the end
      cullLabels();
      const node = latest.current.follow ? byPath.get(latest.current.selected) : null;
      if (!node || node.x === undefined || flying || performance.now() < flyingUntil) { followed = null; return; }
      if (followed) {
        const { x, y, z } = fg.camera().position;
        fg.cameraPosition({ x: x + node.x - followed.x, y: y + node.y - followed.y, z: z + (node.z || 0) - followed.z }, node);
      }
      followed = { x: node.x, y: node.y, z: node.z || 0 };
    });

    // A resize (window, side panel, split) re-places the harnesses, and refits unless the user has moved the camera.
    let refit = 0;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (!width || !height) return;
      fg.width(width).height(height);
      wake();
      clearTimeout(refit);
      refit = setTimeout(() => {
        if (disposed || !fitted) return;
        placeHarnesses();
        if (!userMoved) fitAll();
        cullLabels();
      }, 150);
    });
    observer.observe(mount);

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      clearTimeout(refit);
      unsubscribe();
      sceneRef.current = flyRef.current = null;
      disposeOrbs(); // added to the scene directly, so _destructor does not free them
      disposeHarnesses();
      controls.removeEventListener('change', onCamera);
      controls.removeEventListener('start', onStart);
      controls.removeEventListener('end', cinePause);
      clearTimeout(cine.timer);
      for (const type of pointerEvents) mount.removeEventListener(type, wake);
      clearTimeout(toastTimer);
      mount.removeEventListener('pointerdown', onFlyDown, { capture: true });
      mount.removeEventListener('pointermove', onFlyLook);
      mount.removeEventListener('pointerup', onFlyUp);
      mount.removeEventListener('pointercancel', endFly);
      mount.removeEventListener('lostpointercapture', endFly);
      mount.removeEventListener('wheel', onFlyWheel, { capture: true });
      mount.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', endFly);
      document.removeEventListener('visibilitychange', onHidden);
      const renderer = fg.renderer();
      fg._destructor();
      renderer.forceContextLoss();
      ring.dispose();
      flowMap.dispose();
      streakMap.dispose();
      unitSphere.dispose();
      for (const material of shells.values()) material.dispose();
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
  useEffect(() => { saveSwitch('axiom-graph3d-titles', titles); sceneRef.current?.relabel(); }, [titles]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < 480));
    observer.observe(mountRef.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { saveSwitch(cineKey, cinematic); setCineResume(0); sceneRef.current?.cinematic(); }, [cinematic, cineKey]);
  // The paused chip's countdown: one update a second, only while paused.
  useEffect(() => {
    if (!cineResume) return undefined;
    const id = setInterval(() => (Date.now() >= cineResume ? setCineResume(0) : setClock(Date.now())), 1000);
    return () => clearInterval(id);
  }, [cineResume]);
  useEffect(() => { if (selected) flyRef.current?.(selected); }, [selected]);
  useEffect(() => { if (follow && selected) flyRef.current?.(selected); }, [follow]);

  const onKeyDown = event => {
    // Only the graph itself: Enter on a control inside it must still press that control.
    if (event.key === 'Enter' && selected && event.target === event.currentTarget) { event.preventDefault(); onOpenNote(selected); }
    // Esc closes the controls help first, and only that (not the expanded graph too).
    if (event.key === 'Escape' && help) { event.preventDefault(); setHelp(false); }
  };
  // The scrubber's window ends at the next whole minute, so its histogram is recomputed at most once a minute.
  const span = heatWindow === '24h' ? DAY : 7 * DAY, end = Math.ceil(Date.now() / 60000) * 60000, start = end - span;
  const at = replay.cursor ?? end;
  const stamp = time => new Date(time).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const when = replay.cursor === null ? 'Live' : stamp(at);
  const histogram = useMemo(() => bucketEvents(sceneRef.current?.events ?? [], start, end), [eventsVersion, start, end]);
  const bursts = useMemo(() => findBursts(sceneRef.current?.events ?? []).filter(burst => burst.start >= start), [eventsVersion, start]);
  const prevBurst = burstFrom(bursts, replay.cursor, -1), nextBurst = burstFrom(bursts, replay.cursor, 1);
  const jumpBurst = direction => { const burst = direction > 0 ? nextBurst : prevBurst; if (burst) sceneRef.current?.jump(burst, speed); };
  // Times map to x the way the range input places its thumb: a 3px playhead, so 1.5px in from each end.
  const track = Math.max(1, scrubBox.width - 3), xOf = time => 1.5 + Math.max(0, Math.min(1, (time - start) / span)) * track;
  const ticks = useMemo(() => timeTicks(start, end, Math.floor(track / (span > DAY ? 64 : 48))), [start, end, span, track]);
  useEffect(() => {
    const el = scrubRef.current;
    const observer = new ResizeObserver(() => setScrubBox({ width: el.clientWidth, left: el.offsetLeft, outer: el.parentElement.clientWidth }));
    observer.observe(el);
    observer.observe(el.parentElement);
    return () => observer.disconnect();
  }, []);
  // The histogram: one canvas, drawn when its buckets or width change, never per frame. Bars stack by agent; writes are neutral.
  useEffect(() => {
    const canvas = histRef.current, width = scrubBox.width, height = 28;
    if (!canvas || !width) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const order = Object.keys(AGENT_COLORS), rank = source => (order.includes(source) ? order.indexOf(source) : order.length);
    const max = Math.max(1, ...histogram.buckets.map(bucket => bucket.total));
    for (const bucket of histogram.buckets) {
      if (!bucket.total) continue;
      const x0 = xOf(bucket.at), x1 = xOf(bucket.at + histogram.size);
      // Square-root heights: one 40-excerpt search must not flatten a week of 3-note bursts; a lone event is still 2px.
      const scale = Math.max(2, (height - 2) * Math.sqrt(bucket.total / max)) / bucket.total;
      let y = height;
      for (const [source, kinds] of Object.entries(bucket.sources).sort(([a], [b]) => rank(a) - rank(b))) {
        for (const [kind, count] of Object.entries(kinds)) {
          ctx.fillStyle = kind === 'write' ? WRITE_COLOR : AGENT_COLORS[source] ?? WRITE_COLOR;
          ctx.fillRect(x0 + 0.5, y - count * scale, Math.max(1, x1 - x0 - 1), count * scale);
          y -= count * scale;
        }
      }
    }
  }, [histogram, scrubBox.width]); // xOf follows the same inputs
  // The floating label: the time under the playhead while dragging, else the hovered time and what happened then.
  // It sits inside the timeline, beside the point, on the side with more room, so it never covers the activity log.
  const tipAt = dragging ? xOf(at) : hoverX;
  let tip = null;
  if (tipAt !== null && scrubBox.width) {
    const time = dragging ? at : start + Math.max(0, Math.min(1, (hoverX - 1.5) / track)) * span;
    const bucket = histogram.buckets[Math.floor((time - histogram.first) / histogram.size)];
    const x = scrubBox.left + tipAt, room = x < scrubBox.outer / 2;
    tip = { text: dragging ? (replay.cursor === null ? 'Live' : stamp(at)) : `${stamp(time)} · ${describeBucket(bucket)}`,
      style: room ? { left: x + 8, maxWidth: scrubBox.outer - x - 16 } : { right: scrubBox.outer - x + 8, maxWidth: x - 16 } };
  }
  const onScrubKey = event => {
    // Arrows step a minute (the input's own step); Shift+arrows an hour; Home is the window's start and End is Live.
    const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
    if (event.key === 'End') { event.preventDefault(); sceneRef.current?.goLive(); }
    else if (event.key === 'Home') { event.preventDefault(); sceneRef.current?.pause(); sceneRef.current?.seek(start); }
    else if (step && event.shiftKey) {
      event.preventDefault();
      const time = Math.max(start, at + step * 3600000);
      if (time >= Date.now()) sceneRef.current?.goLive();
      else { sceneRef.current?.pause(); sceneRef.current?.seek(time); }
    }
  };
  const startDrag = () => {
    setDragging(true);
    const stop = () => { setDragging(false); window.removeEventListener('pointerup', stop); window.removeEventListener('pointercancel', stop); };
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };
  const key = (
    <>
      <p>Size: uses in window · Colour: workspace · Ring: last agent, fades over 7 days · Burst: happening now · Beam: harness touching a note now · Orb: an agent moving between the notes it touches, in order; the streak behind it is its trail · Path: an agent's recent route between notes</p>
      <ul aria-label="Agent ring colours">
        {[...Object.entries(AGENT_COLORS), ['write', WRITE_COLOR]].map(([name, color]) => (
          <li key={name}><span className="graph-3d-ring" style={{ color }} />{name === 'write' ? 'unlogged change' : name}</li>
        ))}
      </ul>
    </>
  );

  return (
    <div className="graph-3d" tabIndex={0} role="group" aria-label={`3D knowledge graph. Drag to orbit, scroll to zoom, hold the right button and use W A S D to fly. F frames the selected note, A frames everything; the Camera controls button lists the rest. ${popout ? 'Activity log rows select their note' : 'Use the note list below for keyboard selection'}, Enter opens the selected note.`} onKeyDown={onKeyDown}>
      <div className="graph-3d-mount" ref={mountRef} />
      <div className="graph-3d-toast" role="status">{toast}</div>
      {cinematic && cineResume > Date.now() && (
        // Only the words are a live region, so the countdown is not announced every second.
        <div className="graph-3d-chip"><span role="status">Cinematic paused</span>, resumes in {Math.max(1, Math.ceil((cineResume - Date.now()) / 1000))} s</div>
      )}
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
          <label className="graph-filter">
            <input type="checkbox" checked={titles} onChange={event => setTitles(event.target.checked)} /> Note titles
          </label>
          <button type="button" className="graph-3d-switch" aria-pressed={cinematic} onClick={() => setCinematic(value => !value)}
            title="While Live, the camera drifts around the graph and eases toward live activity; any camera input pauses it">
            <Clapperboard size={14} aria-hidden="true" /> Cinematic
          </button>
          {onPopOut && !popout && (
            <button type="button" className="graph-3d-switch" onClick={onPopOut} title="Open the 3D graph in its own window, Cinematic and the activity log on">
              <PictureInPicture2 size={14} aria-hidden="true" /> Pop out
            </button>
          )}
          <button type="button" className="graph-3d-help-toggle" aria-label="Camera controls" aria-expanded={help} aria-controls="graph-3d-help" onClick={() => setHelp(value => !value)}>
            <CircleHelp size={16} />
          </button>
          {help && (
            <div className="graph-3d-help" id="graph-3d-help" role="note" aria-label="Camera controls">
              <dl>
                <dt>Drag, or Alt+drag</dt><dd>Tumble around the selected note, or the graph's centre</dd>
                <dt>Middle-drag, or Alt+middle-drag</dt><dd>Pan</dd>
                <dt>Wheel, or Alt+right-drag</dt><dd>Dolly (the wheel moves toward the pointer)</dd>
                <dt>Hold right button</dt><dd>Fly: move the mouse to look, W A S D to move, Q and E down and up, Shift for faster, wheel to change speed</dd>
                <dt>F</dt><dd>Frame the selected note, or everything</dd>
                <dt>A</dt><dd>Frame everything</dd>
                <dt>[ and ]</dt><dd>Replay the previous or next burst of activity once</dd>
                <dt>Click, double-click, Enter</dt><dd>Select, open; Alt+click opens a split</dd>
                <dt>Cinematic</dt><dd>While Live, the camera drifts around the graph and eases toward live activity; any camera input or selection pauses it for 15 s</dd>
              </dl>
            </div>
          )}
        </div>
        {popout || narrow ? <details className="graph-3d-key" open={!narrow}><summary>Key</summary>{key}</details> : <div className="graph-3d-key">{key}</div>}
      </div>
      <div className="graph-3d-timeline" role="group" aria-label="Activity replay">
        <button type="button" aria-label="Previous burst" title="Previous burst ([)" disabled={!prevBurst} onClick={() => jumpBurst(-1)}><SkipBack size={14} /></button>
        <button type="button" aria-label={replay.playing ? 'Pause replay' : 'Play replay'} onClick={() => (replay.playing ? sceneRef.current?.pause() : sceneRef.current?.play(speed))}>
          {replay.playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <button type="button" aria-label="Next burst" title="Next burst (])" disabled={!nextBurst} onClick={() => jumpBurst(1)}><SkipForward size={14} /></button>
        <select aria-label="Replay speed" value={speed} onChange={event => { setSpeed(Number(event.target.value)); if (replay.playing) sceneRef.current?.play(Number(event.target.value)); }}>
          {[1, 10, 60].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
        </select>
        <div className="graph-3d-scrub" ref={scrubRef} onPointerMove={event => setHoverX(event.clientX - event.currentTarget.getBoundingClientRect().left)} onPointerLeave={() => setHoverX(null)}>
          <canvas ref={histRef} aria-hidden="true" />
          {replay.cursor !== null && <div className="graph-3d-scrub-ahead" style={{ transform: `translateX(${xOf(at)}px)` }} />}
          <input type="range" aria-label="Replay time" aria-valuetext={when} min={start} max={end} step={60000} value={Math.max(start, at)} onPointerDown={startDrag} onKeyDown={onScrubKey}
            onChange={event => { sceneRef.current?.pause(); sceneRef.current?.seek(Number(event.target.value)); }} />
          <div className="graph-3d-ticks" aria-hidden="true">
            {ticks.ticks.filter(time => xOf(time) > 14 && xOf(time) < scrubBox.width - 14).map(time => <span key={time} style={{ left: xOf(time) }}>{new Date(time).toLocaleString([], ticks.days ? { weekday: 'short', day: 'numeric' } : { hour: 'numeric' })}</span>)}
          </div>
        </div>
        <span className="graph-3d-time">{when}</span>
        <button type="button" aria-pressed={replay.cursor === null} onClick={() => sceneRef.current?.goLive()}>Live</button>
        {tip && <div className="graph-3d-scrub-tip" style={tip.style}>{tip.text}</div>}
      </div>
      <ActivityLog rows={replay.cursor === null ? log.live : log.replay} replay={replay.cursor !== null} notes={notes} open={logOpen} onOpen={open => { setLogChoice(open); saveSwitch(logKey, open); }}
        cinematic={cinematic} onPick={path => { onSelect(path); flyRef.current?.(path); }} />
    </div>
  );
}
