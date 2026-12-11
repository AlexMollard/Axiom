import http from 'node:http';
import net from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync, realpathSync, existsSync, watchFile } from 'node:fs';
import os from 'node:os';
import { format } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import sanitizeHtml from 'sanitize-html';
import { catalog, readNote, search, loadConfig, backup, saveFromEditor, saveReviewFromEditor, saveReviewsBatchFromEditor, refreshEmbeddings, hash } from './memory.mjs';
import { buildWorkspaceGraph } from './workspace-graph.mjs';
import { readWorkspaceIcons, searchWorkspaceIcons, getWorkspaceIconNodes, withDefaultWorkspaceIcons } from './workspace-icons.mjs';
import { workspaceDetail, updateWorkspace, configureOptimizer, optimizerConfigState, deleteNote, deleteWorkspace, listTrash, restoreTrash, protectedDeletionReason } from './management.mjs';
import { createOptimizerManager, detectOptimizerProviders } from './optimizer.mjs';
import {getReviewDiff} from './review-history.mjs';
import {getWorkspaceOverview, getMemoryHealth, getNoteKnowledge, getCaptureSuggestions} from './knowledge.mjs';
import {getHarnessStatus} from './harness-status.mjs';
import {getRecoveryStatus, createRecoverySnapshot, checkRecoverySnapshot} from './recovery.mjs';
import {exportVaultArchive, previewVaultArchive, importVaultArchive} from './vault-archive.mjs';
import {inventoryUsage, getNoteUsage, getActivity, getHeat} from './note-usage.mjs';
import {embeddingStatus} from './embeddings.mjs';
import {getNoteHistory, getNoteHistoryRevision, restoreNoteHistoryFromEditor} from './note-history.mjs';
import {headingSlug, resolveNote} from './note-links.mjs';
import {getCleanup} from './cleanup.mjs';
import {createEventHub} from './live-events.mjs';

const buildDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const appVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const assetTypes = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png' };
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const desktopOnlyPage = nonce => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Axiom</title>
<style nonce="${nonce}">body{margin:0;min-height:100vh;display:grid;place-items:center;background:#161616;color:#f0f0ef;font:15px/1.6 system-ui,sans-serif}main{max-width:440px;padding:32px;text-align:center}img{width:72px;height:72px}h1{font-size:22px;margin:16px 0 8px}p{color:#cfcfcd;margin:0 0 8px}code{color:#f3b896}</style></head>
<body><main><img src="/axiom-icon.png" alt=""><h1>Axiom is a desktop app</h1><p>Open the Axiom app from the Start menu or tray to read and edit your vault.</p><p>This local server still powers the app, the <code>axiom-memory</code> CLI and the MCP integration.</p></main></body></html>`;

function noteHref(note, target, wiki = false) {
  const fragment = target.includes('#') ? target.slice(target.indexOf('#') + 1) : '';
  let decoded = fragment;
  try { decoded = decodeURIComponent(fragment); } catch {}
  return '/?note=' + encodeURIComponent(note.path) + (fragment ? '#' + encodeURIComponent(wiki ? headingSlug(decoded) : decoded) : '');
}


const sharedMd = new MarkdownIt({ html: false, linkify: false, breaks: false });
sharedMd.inline.ruler.before('link', 'wikilink', (state, silent) => {
  const start = state.pos;
  if (state.src.slice(start, start + 2) !== '[[') return false;
  const end = state.src.indexOf(']]', start + 2);
  if (end < 0) return false;
  const [target, ...label] = state.src.slice(start + 2, end).split('|');
  if (!target.trim()) return false;
  if (!silent) {
    const { current, notes = [], graph = null } = state.env || {};
    const trimmed = target.trim();
    const note = trimmed.startsWith('#') ? notes.find(item => item.path === current) || {path: current} : resolveNote(trimmed, current, notes);
    if (graph && target.trim().split('#')[0].split('?')[0] && !/^[a-z][a-z\d+.-]*:/i.test(target.trim()) && !target.trim().startsWith('//')) {
      if (note && note.path !== current) graph.targets.add(note.path);
      else if (!note) graph.unresolvedCount++;
    }
    if (note) {
      const open = state.push('link_open', 'a', 1);
      open.attrSet('href', noteHref(note, trimmed, true));
    }
    const text = state.push('text', '', 0);
    text.content = label.join('|').trim() || target.trim();
    if (note) state.push('link_close', 'a', -1);
  }
  state.pos = end + 2;
  return true;
});
const originalSharedLink = sharedMd.renderer.rules.link_open || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
sharedMd.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('href') || '';
  const { current, notes = [], graph = null } = env || {};
  if (!href.startsWith('/?note=') && /\.md(?:[?#]|$)/i.test(href) && !/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith('//')) {
    const note = resolveNote(href, current, notes);
    if (graph) {
      if (note && note.path !== current) graph.targets.add(note.path);
      else if (!note) graph.unresolvedCount++;
    }
    token.attrSet('href', note ? noteHref(note, href) : '#');
  }
  return originalSharedLink(tokens, idx, options, env, self);
};
// Remote and embedded content is not loaded by the reader.
sharedMd.renderer.rules.image = (tokens, idx) => sharedMd.utils.escapeHtml(tokens[idx].content || 'Image');
sharedMd.core.ruler.push('heading_ids', state => {
  const used = state.env?.used || new Map();
  for (let i = 0; i < state.tokens.length; i++) {
    const token = state.tokens[i];
    if (token.type !== 'heading_open') continue;
    const text = (state.tokens[i + 1]?.children || []).map(child =>
      ['text', 'code_inline', 'image'].includes(child.type) ? child.content :
      ['softbreak', 'hardbreak'].includes(child.type) ? ' ' : '').join('');
    const base = headingSlug(text);
    const count = used.get(base) || 0;
    used.set(base, count + 1);
    token.attrSet('id', count ? `${base}-${count + 1}` : base);
  }
});

export function renderMarkdown(content, current, notes, graph = null) {
  const env = { current, notes, graph, used: new Map() };
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  if (graph?.linksOnly) {
    const tokens = sharedMd.parse(body, env);
    for (const token of tokens) {
      if (token.type !== 'inline' || !token.children) continue;
      for (const child of token.children) {
        if (child.type !== 'link_open') continue;
        const href = child.attrGet('href') || '';
        if (!href.startsWith('/?note=') && /\.md(?:[?#]|$)/i.test(href) && !/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith('//')) {
          const note = resolveNote(href, current, notes);
          if (note && note.path !== current) graph.targets.add(note.path);
          else if (!note) graph.unresolvedCount++;
        }
      }
    }
    return '';
  }
  return sanitizeHtml(sharedMd.render(body, env), {
    allowedTags: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'strong', 'em', 's', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    allowedAttributes: { a: ['href', 'title'], h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'] },
    allowedSchemes: ['http', 'https', 'mailto'], allowProtocolRelative: false,
  });
}

async function maybeReloadConfig(config) {
  if (!config.configPath) return;
  try {
    const info = await stat(config.configPath);
    const stamp = `${info.mtimeMs}:${info.size}`;
    if (stamp === config.configStamp) return;
    const fresh = await loadConfig(config.configPath);
    if (fresh.vault === config.vault && fresh.backupDir === config.backupDir) {
      config.projects = fresh.projects;
      config.workspaceNames = fresh.workspaceNames;
      config.workspaceGroups = fresh.workspaceGroups;
      config.workspacePins = fresh.workspacePins;
      config.embeddings = fresh.embeddings;
      config.optimizer = fresh.optimizer;
      config.backupRetention = fresh.backupRetention;
      config.configStamp = fresh.configStamp;
    }
  } catch {}
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    const error = new Error('Use application/json.'); error.status = 415; throw error;
  }
  const chunks = [];
  let size = 0;
  // JSON control-character escaping can be six times larger than the Markdown bytes.
  const maximum = 12 * 1024 * 1024 + 8192;
  for await (const chunk of req) { size += chunk.length; if (size <= maximum) chunks.push(chunk); }
  if (size > maximum) { const error = new Error('Request body is too large.'); error.status = 413; throw error; }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createServer(config, configId = null) {
  const csrf = randomBytes(32);
  const events = createEventHub(config);
  const optimizer = createOptimizerManager(config, renderMarkdown);
  const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
  const server = http.createServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { ...headers, 'Content-Type': type, ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const json = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value));
    const host = req.headers.host;
    if (!host || !allowedHosts.has(host.toLowerCase())) return json(403, { error: 'Invalid host' });
    if (req.headers.origin) {
      let origin;
      try { origin = new URL(req.headers.origin); } catch { return json(403, { error: 'Invalid origin' }); }
      if (origin.protocol !== 'http:' || !allowedHosts.has(origin.host.toLowerCase()) || origin.origin !== req.headers.origin) return json(403, { error: 'Invalid origin' });
    }
    try {
      const url = new URL(req.url, `http://${host}`);
      const read = req.method === 'GET' || req.method === 'HEAD';
      const save = req.method === 'PUT' && url.pathname === '/api/note';
      const preview = req.method === 'POST' && url.pathname === '/api/preview';
      const review = req.method === 'PUT' && url.pathname === '/api/note-review';
      const reviewBatch = req.method === 'PUT' && url.pathname === '/api/note-reviews/batch';
      const management = (req.method === 'PUT' && url.pathname === '/api/workspace') || (req.method === 'DELETE' && ['/api/note', '/api/workspace'].includes(url.pathname)) || (req.method === 'POST' && url.pathname === '/api/trash/restore');
      const recovery = req.method === 'POST' && ['/api/recovery/backup', '/api/recovery/check'].includes(url.pathname);
      const archive = req.method === 'POST' && ['/api/archive/export', '/api/archive/import/preview', '/api/archive/import/apply'].includes(url.pathname);
      const historyRestore = req.method === 'POST' && url.pathname === '/api/note-history/restore';
      const capturePreview = req.method === 'POST' && url.pathname === '/api/capture-suggestions';
      const semanticReindex = req.method === 'POST' && url.pathname === '/api/embeddings/reindex';
      const semanticCleanup = req.method === 'POST' && url.pathname === '/api/cleanup';
      const optimizerSettingsPut = req.method === 'PUT' && url.pathname === '/api/optimizer/settings';
      const optimizerRun = req.method === 'POST' && url.pathname === '/api/optimizer/run';
      const optimizerCancel = req.method === 'POST' && url.pathname === '/api/optimizer/cancel';
      const shutdown = req.method === 'POST' && url.pathname === '/api/shutdown';
      if (!read && !save && !preview && !review && !reviewBatch && !management && !recovery && !archive && !historyRestore && !capturePreview && !semanticReindex && !semanticCleanup && !optimizerSettingsPut && !optimizerRun && !optimizerCancel && !shutdown) { res.setHeader('Allow', 'GET, HEAD, PUT, POST, DELETE'); return json(405, { error: 'Method not allowed' }); }
      if (save || preview || review || reviewBatch || management || recovery || archive || historyRestore || capturePreview || semanticReindex || semanticCleanup || optimizerSettingsPut || optimizerRun || optimizerCancel || shutdown) {
        if (req.headers.origin !== `http://${host.toLowerCase()}` || req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Editor requests must originate from this site.' });
        const token = req.headers['x-shared-brain-csrf'];
        if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token, 'hex'), csrf)) return json(403, { error: 'Editor session is missing or expired. Reload the editor session; your draft has not been saved.' });
        const body = await readJson(req);
        if (shutdown) {
          json(200, { shuttingDown: true });
          setImmediate(() => server.emit('axiom-shutdown'));
          return;
        }
        if (optimizerSettingsPut) {
          await maybeReloadConfig(config);
          const updated = await configureOptimizer(config, body, body.expectedRevision);
          return json(200, { ...updated, providers: await detectOptimizerProviders(config) });
        }
        if (optimizerRun) {
          await maybeReloadConfig(config);
          const job = optimizer.startRun(body || {});
          return json(202, { job });
        }
        if (optimizerCancel) {
          return json(200, optimizer.cancelRun());
        }
        if (semanticCleanup) {
          if (!body || typeof body !== 'object' || Array.isArray(body) || (body.workspace !== undefined && typeof body.workspace !== 'string')) return json(400, {error: 'Workspace must be a string.'});
          const controller = new AbortController();
          res.once('close', () => controller.abort());
          const result = await getCleanup(config, body.workspace ?? null, renderMarkdown, {semantic: true, signal: controller.signal});
          if (!res.destroyed) return json(200, result);
          return;
        }
        if (semanticReindex) return json(200, await refreshEmbeddings(config));
        if (capturePreview) {
          if (typeof body.path !== 'string' || typeof body.content !== 'string' || Buffer.byteLength(body.content) > 2 * 1024 * 1024) return json(400, {error: 'Provide a Markdown path and content no larger than 2 MiB.'});
          const workspace = body.workspace ?? /^Agents\/Memory\/Projects\/([^/]+)\//.exec(body.path)?.[1] ?? 'global';
          return json(200, await getCaptureSuggestions(config, {workspace, path: body.path, content: body.content, limit: 5}));
        }
        if (historyRestore) {
          const note = await restoreNoteHistoryFromEditor(config, body.path, body.id, body.expectedRevision);
          return json(200, {note, html: renderMarkdown(note.content, note.path, await catalog(config))});
        }
        if (archive) {
          const target = url.pathname === '/api/archive/export' ? body.outputPath : body.archivePath;
          if (typeof target !== 'string' || !path.isAbsolute(target)) return json(400, {error: 'Provide an absolute archive path.'});
          if (!/\.zip$/i.test(target)) return json(400, {error: 'Axiom archives must use the .zip extension.'});
          const resolved = path.resolve(target);
          if (url.pathname === '/api/archive/export') {
            const vaultRelative = path.relative(path.resolve(config.vault), resolved);
            if (vaultRelative === '' || (!vaultRelative.startsWith('..' + path.sep) && vaultRelative !== '..' && !path.isAbsolute(vaultRelative))) return json(400, {error: 'Export the archive outside the live vault.'});
            return json(200, await exportVaultArchive(config, resolved));
          }
          if (url.pathname === '/api/archive/import/preview') return json(200, await previewVaultArchive(config, resolved));
          const controller = new AbortController();
          res.once('close', () => controller.abort());
          if (body.aiResolve !== true) return json(400, {error: 'Import must explicitly authorize AI conflict resolution.'});
          if (typeof body.archiveSha256 !== 'string') return json(400, {error: 'Apply requires the checksum from the latest import preview.'});
          return json(200, await importVaultArchive(config, resolved, {resolveConflicts: true, expectedArchiveSha256: body.archiveSha256, provider: body.provider, model: body.model, signal: controller.signal}));
        }
        if (recovery) return json(200, url.pathname === '/api/recovery/backup' ? await createRecoverySnapshot(config) : await checkRecoverySnapshot(config, body.snapshot));
        if (management) {
          if (url.pathname === '/api/trash/restore') return json(200, await restoreTrash(config, body.id));
          if (url.pathname === '/api/workspace') return json(200, req.method === 'PUT' ? await updateWorkspace(config, body) : await deleteWorkspace(config, body.id, body.expectedRevision));
          if (body.cleanup === true) {
            const fresh = config.configPath ? await loadConfig(config.configPath) : config;
            if (fresh.vault !== config.vault || fresh.backupDir !== config.backupDir) return json(409, {error: 'Vault configuration changed. Restart and rescan before deciding.'});
            const candidate = (await catalog(fresh)).find(note => note.path === body.path);
            const workspace = candidate && (candidate.project === 'global' || candidate.project === 'personal' || fresh.projects.some(project => project.id === candidate.project) ? candidate.project : '__unmapped');
            if (!candidate) return json(409, {error: 'This note is no longer a cleanup candidate. Rescan before deciding.'});
            const scan = await getCleanup(fresh, workspace, renderMarkdown);
            const eligible = scan.items.some(item => !item.reviewOnly && item.notes.some(note => note.path === body.path && note.revision === body.expectedRevision && !note.cleanupBlockedReason));
            if (!eligible) return json(409, {error: 'This note is no longer an eligible cleanup candidate or has changed. Rescan before deciding.'});
          }
          return json(200, await deleteNote(config, body.path, body.expectedRevision));
        }
        if (reviewBatch) {
          return json(200, await saveReviewsBatchFromEditor(config, body.items, body.decision));
        }
        if (review) {
          const note = await saveReviewFromEditor(config, body.path, body.expectedRevision, body.decision);
          return json(200, { note, html: renderMarkdown(note.content, note.path, await catalog(config)) });
        }
        if (typeof body.path !== 'string' || typeof body.content !== 'string' || Buffer.byteLength(body.content) > 2 * 1024 * 1024) return json(400, { error: 'Provide a Markdown path and content no larger than 2 MiB.' });
        if (save) {
          const note = await saveFromEditor(config, body.path, body.content, body.expectedRevision);
          return json(200, { note, html: renderMarkdown(note.content, note.path, await catalog(config)) });
        }
        return json(200, { html: renderMarkdown(body.content, body.path, await catalog(config)) });
      }
      if (url.pathname === '/api/editor-session') {
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Cross-site editor access denied.' });
        return json(200, { token: csrf.toString('hex'), protection: 'rule-level' });
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const nonce = randomBytes(18).toString('base64');
        const csp = { 'Content-Security-Policy': headers['Content-Security-Policy'].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`) };
        // The UI ships only inside the desktop shell, whose windows open with ?desktopMode=…; a cookie keeps later reloads working.
        // shortcut: this hides the UI from ordinary browsers but is not access control; the loopback API stays open as before.
        const fromShell = url.searchParams.has('desktopMode') || /(?:^|;\s*)axiom_shell=desktop(?:;|$)/.test(req.headers.cookie || '');
        if (!fromShell) return send(200, 'text/html; charset=utf-8', desktopOnlyPage(nonce), csp);
        let html;
        try { html = await readFile(path.join(buildDir, 'index.html'), 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return json(503, { error: 'Frontend build is missing. Run npm run build.' }); }
        return send(200, 'text/html; charset=utf-8', html.replaceAll('__STYLE_NONCE__', nonce), { ...csp, 'Set-Cookie': 'axiom_shell=desktop; Path=/; Max-Age=31536000; SameSite=Strict; HttpOnly' });
      }
      if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname) || /^\/licenses\/(?:Manrope|JetBrains-Mono)-OFL\.txt$/.test(url.pathname) || url.pathname === '/axiom-icon.png') {
        const type = assetTypes[path.extname(url.pathname)];
        if (!type) return json(404, { error: 'Not found' });
        const hashed = /^\/assets\/[a-zA-Z0-9_.-]+-[a-zA-Z0-9_-]{8}\.(?:js|css|woff2)$/.test(url.pathname);
        return send(200, type, await readFile(path.join(buildDir, url.pathname.slice(1))), hashed ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {});
      }
      if (url.pathname === '/health') return json(200, configId ? { ok: true, apiVersion: 2, appVersion, pid: process.pid, configId, uptimeSeconds: process.uptime() } : { ok: true, apiVersion: 2, appVersion });
      if (url.pathname === '/api/events') {
        if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return json(405, { error: 'Method not allowed' }); }
        return events.handleRequest(req, res, headers);
      }
      if (url.pathname === '/api/catalog') {
        await maybeReloadConfig(config);
        const { assignments } = await readWorkspaceIcons(config);
        const workspaceIcons = await withDefaultWorkspaceIcons(assignments, ['global', 'personal', '__unmapped', ...config.projects.map(({ id }) => id)]);
        const workspaceIconNodes = await getWorkspaceIconNodes(Object.values(workspaceIcons));
        const workspaceNames = {global: config.workspaceNames?.global || 'General', personal: config.workspaceNames?.personal || 'Personal', __unmapped: config.workspaceNames?.__unmapped || 'Unmapped', ...Object.fromEntries(config.projects.map(({id, name}) => [id, name || id]))};
        const workspaceGroups = Object.fromEntries(Object.keys(workspaceNames).map(id => [id, id === 'personal' ? 'personal' : config.workspaceGroups?.[id] === 'home' ? 'home' : 'work']));
        const notes = await catalog(config);
        const usageTracking = await inventoryUsage(config, notes);
        const projects = [
          { id: 'personal', name: workspaceNames.personal, icon: workspaceIcons.personal || null, group: workspaceGroups.personal },
          ...config.projects.filter(({ id }) => id !== 'personal').map(({ id, name }) => ({ id, name: name || id, icon: workspaceIcons[id] || null, group: workspaceGroups[id] })),
        ];
        const usageByPath = new Map((await getNoteUsage(config, notes)).notes.map(note => [note.path, note.usage]));
        return json(200, { notes: notes.map(note => ({...note, usage: usageByPath.get(note.path) || null, deleteBlockedReason: protectedDeletionReason(note.path)})), usageTracking, vaultName: path.basename(config.vault), vaultId: hash(config.vault), protection: 'rule-level', workspaceIcons, workspaceIconNodes, workspaceNames, workspaceGroups, projects });
      }
      if (url.pathname === '/api/workspace') { await maybeReloadConfig(config); return json(200, await workspaceDetail(config, url.searchParams.get('id'))); }
      if (url.pathname === '/api/workspace-icons') return json(200, await searchWorkspaceIcons(config, url.searchParams.get('q') || '', Number(url.searchParams.get('limit') || 24)));
      if (url.pathname === '/api/workspace-icons/svg') {
        const names = (url.searchParams.get('names') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 64);
        return send(200, 'application/json; charset=utf-8', JSON.stringify({ iconNodes: await getWorkspaceIconNodes(names) }), { 'Cache-Control': 'public, max-age=86400' });
      }
      if (url.pathname === '/api/trash') return json(200, await listTrash(config));
      if (url.pathname === '/api/graph') { await maybeReloadConfig(config); return json(200, await buildWorkspaceGraph(config, url.searchParams.get('project'), renderMarkdown)); }
      if (url.pathname === '/api/activity') { await maybeReloadConfig(config); return json(200, await getActivity(config, url.searchParams.get('since'), {until: url.searchParams.get('until')})); }
      if (url.pathname === '/api/heat') { await maybeReloadConfig(config); return json(200, await getHeat(config, url.searchParams.get('window'))); }
      if (url.pathname === '/api/review-diff') return json(200, await getReviewDiff(config, url.searchParams.get('path')));
      if (url.pathname === '/api/note-history') return json(200, await getNoteHistory(config, url.searchParams.get('path'), {offset: Number(url.searchParams.get('offset') ?? 0), limit: Number(url.searchParams.get('limit') ?? 30)}));
      if (url.pathname === '/api/note-history-revision') return json(200, await getNoteHistoryRevision(config, url.searchParams.get('path'), url.searchParams.get('id')));
      if (url.pathname === '/api/note-knowledge') return json(200, await getNoteKnowledge(config, url.searchParams.get('path')));
      if (url.pathname === '/api/workspace-overview') { await maybeReloadConfig(config); return json(200, await getWorkspaceOverview(config, url.searchParams.get('id'))); }
      if (url.pathname === '/api/memory-health') { await maybeReloadConfig(config); return json(200, await getMemoryHealth(config, renderMarkdown)); }
      if (url.pathname === '/api/cleanup') { await maybeReloadConfig(config); return json(200, await getCleanup(config, url.searchParams.get('workspace'), renderMarkdown)); }
      if (url.pathname === '/api/optimizer/settings') {
        await maybeReloadConfig(config);
        const [{ settings, configRevision }, providers, state] = await Promise.all([
          optimizerConfigState(config),
          detectOptimizerProviders(config),
          optimizer.getState(),
        ]);
        return json(200, { settings, configRevision, providers, ...state });
      }
      if (url.pathname === '/api/optimizer/status') { return json(200, await optimizer.getState()); }
      if (url.pathname === '/api/embeddings') { await maybeReloadConfig(config); return json(200, await embeddingStatus(config)); }
      if (url.pathname === '/api/harnesses') return json(200, await getHarnessStatus(config));
      if (url.pathname === '/api/recovery') return json(200, await getRecoveryStatus(config));
      if (url.pathname === '/api/note-usage') {
        await maybeReloadConfig(config);
        const targetPath = url.searchParams.get('path');
        return json(200, await getNoteUsage(config, await catalog(config), targetPath !== null ? { targetPath } : {}));
      }
      if (url.pathname === '/api/note') {
        await maybeReloadConfig(config);
        const notePath = url.searchParams.get('path');
        if (!notePath) return json(400, { error: 'A note path is required' });
        const note = await readNote(config, notePath);
        note.deleteBlockedReason = protectedDeletionReason(note.path);
        return json(200, { note, html: renderMarkdown(note.content, note.path, await catalog(config)) });
      }
      if (url.pathname === '/api/search') {
        await maybeReloadConfig(config);
        const scope = url.searchParams.get('scope') ?? 'all';
        if (!['all', 'active'].includes(scope)) return json(400, {error: 'Search scope must be all or active.'});
        const mode = url.searchParams.get('mode') || 'hybrid';
        if (!['lexical', 'hybrid'].includes(mode)) return json(400, {error: 'Search mode must be lexical or hybrid.'});
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const result = await search(config, url.searchParams.get('q') || '', {all: true, includeInactive: scope === 'all', mode, signal: controller.signal, workspace: url.searchParams.get('workspace') || '', owner: url.searchParams.get('owner') || '', review: url.searchParams.get('review') || '', offset: url.searchParams.get('offset') || 0, limit: url.searchParams.get('limit') || 50});
        if (!res.destroyed) return json(200, result);
        return;
      }
      return json(404, { error: 'Not found' });
    } catch (error) {
      if (res.destroyed) return;
      return json(Number.isInteger(error.status) ? error.status : 400, { error: error.message || 'Unable to load resource' });
    }
  });
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address !== 'string') {
      allowedHosts.clear();
      allowedHosts.add(`127.0.0.1:${address.port}`);
      allowedHosts.add(`localhost:${address.port}`);
    }
  });
  const closeEvents = () => {
    optimizer.cancelRun();
    events.close();
  };
  server.on('close', closeEvents);
  const originalClose = server.close.bind(server);
  server.close = callback => {
    closeEvents();
    return originalClose(callback);
  };
  server.requestTimeout = 90000;
  server.headersTimeout = 15000;
  return server;
}

let isEntrypoint = false;
if (process.argv[1]) {
  try { isEntrypoint = realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url)); }
  catch { /* Imported with a missing or non-file argv entry. */ }
}
if (isEntrypoint) {
  const requestedConfig = path.resolve(process.argv[2] || process.env.AXIOM_CONFIG || process.env.SHARED_BRAIN_CONFIG || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.config'), 'Axiom', 'config.json'));
  let configPath;
  try { configPath = realpathSync.native(requestedConfig); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    configPath = path.join(realpathSync.native(path.dirname(requestedConfig)), path.basename(requestedConfig));
  }
  const identity = createHash('sha256').update(configPath.toLowerCase()).digest('hex');
  const state = path.join(path.dirname(configPath), '.state', `runtime-${identity.slice(0, 16).toUpperCase()}`);
  mkdirSync(state, { recursive: true });
  // Retain bounded diagnostics even when the server is launched without a console.
  const log = path.join(state, 'server.log');
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      const line = `${new Date().toISOString()} ${format(...args).replace(/\r?\n/g, '\r\n')}\r\n`;
      try {
        try { if (statSync(log).size + Buffer.byteLength(line) > 1024 * 1024) writeFileSync(log, ''); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        appendFileSync(log, Buffer.from(line).subarray(0, 1024 * 1024));
      } catch (error) { original(`Could not write server log: ${error.message}`); }
      original(...args);
    };
  }
  process.on('warning', warning => console.warn(warning.stack || warning.message));
  process.on('uncaughtException', error => {
    console.error(error.stack || error.message);
    process.exit(1);
  });
  process.on('unhandledRejection', error => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
  // libuv uses FILE_FLAG_FIRST_PIPE_INSTANCE; the kernel releases it on exit.
  let guard = null;
  if (process.platform === 'win32') {
    guard = net.createServer(socket => socket.destroy());
    await new Promise((resolve, reject) => {
      guard.once('error', reject);
      guard.listen(`\\\\.\\pipe\\axiom-${identity}`, resolve);
    });
  }
  writeFileSync(path.join(state, 'server.pid'), `${process.pid}\r\n`);
  const config = await loadConfig(configPath);
  const server = createServer(config, identity.slice(0, 16).toUpperCase());
  let shutdownHandler = null;
  let shutdownRequested = false;
  server.once('axiom-shutdown', () => {
    shutdownRequested = true;
    shutdownHandler?.('API');
  });
  // Velopack replaces a packaged install by renaming its folder; stale code must not keep serving.
  const installMarker = new URL('../sq.version', import.meta.url);
  if (existsSync(installMarker)) watchFile(installMarker, { persistent: false, interval: 2000, bigint: true }, (now, before) => {
    if (now.ino !== before.ino) shutdownHandler ? shutdownHandler('install replaced') : process.exit(0);
  });
  // The HTTP socket also rejects a conflicting listener on the configured port.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', resolve);
  });
  const save = async () => {
    const result = await backup(config);
    console.log(`Backup: ${result.snapshot} (${result.files} files)`);
  };
  try { await save(); } catch (error) { console.error(`STARTUP BACKUP FAILED: ${error.message}`); }
  const interval = setInterval(() => save().catch(error => console.error(`BACKUP FAILED: ${error.message}`)), 24 * 60 * 60 * 1000).unref();
  let shuttingDown = false;
  const shutdown = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Axiom shutting down on ${signal}`);
    const fallback = setTimeout(() => process.exit(0), 3000);
    fallback.unref?.();
    clearInterval(interval);
    server.closeAllConnections?.();
    server.close(() => {
      const finish = () => process.exit(0);
      if (guard) {
        try { guard.close(finish); } catch { finish(); }
      } else {
        finish();
      }
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  shutdownHandler = shutdown;
  if (shutdownRequested) shutdown('API');
  console.log(`Axiom: http://127.0.0.1:${config.port}`);
}
