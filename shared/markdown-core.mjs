// Shared markdown render core used by both the server renderer (src/server.mjs)
// and the browser preview (client/src/markdown-preview.mjs), plus the analysis
// paths that must agree with rendered anchors (search evidence, embedding chunks).
import MarkdownIt from 'markdown-it';

export const headingSlug = text =>
  String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '') || 'section';

// Browser-safe stand-ins for node:path.posix on '/'-separated note paths.
function posixNormalize(p) {
  const parts = String(p || '').split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function posixDirname(p) {
  const idx = String(p || '').lastIndexOf('/');
  return idx <= 0 ? '' : String(p || '').slice(0, idx);
}

const noteIndexes = new WeakMap();
function noteIndex(notes) {
  let index = noteIndexes.get(notes);
  if (index) return index;
  index = {paths: new Map(), aliases: new Map()};
  const add = (map, key, note) => map.set(key, map.has(key) ? null : note);
  for (const note of notes) {
    const fullPath = note.path.replace(/\.md$/i, '').toLowerCase();
    const basename = note.path.split('/').pop().replace(/\.md$/i, '').toLowerCase();
    const title = (note.title || basename).toLowerCase();
    add(index.paths, fullPath, note);
    add(index.aliases, basename, note);
    if (title !== basename) add(index.aliases, title, note);
  }
  noteIndexes.set(notes, index);
  return index;
}

export function resolveNote(target, current, notes) {
  const clean = String(target || '').split('#')[0].split('?')[0].replace(/\\/g, '/');
  let decoded;
  try { decoded = decodeURIComponent(clean); } catch { return null; }
  if (!decoded || /^[a-z][a-z\d+.-]*:/i.test(decoded) || decoded.startsWith('//')) return null;
  const withoutExt = decoded.replace(/\.md$/i, '');
  const dir = posixDirname(current || '');
  const relative = posixNormalize(dir ? `${dir}/${withoutExt}` : withoutExt);
  const root = posixNormalize(withoutExt.replace(/^\//, ''));
  const index = noteIndex(notes);
  const match = index.paths.get((decoded.startsWith('/') ? root : relative).toLowerCase());
  if (match) return match;
  const rootMatch = index.paths.get(root.toLowerCase());
  if (rootMatch) return rootMatch;
  return index.aliases.get(root.toLowerCase()) || null;
}

export function noteHref(note, target, wiki = false) {
  const fragment = target.includes('#') ? target.slice(target.indexOf('#') + 1) : '';
  let decoded = fragment;
  try { decoded = decodeURIComponent(fragment); } catch {}
  return '/?note=' + encodeURIComponent(note.path) + (fragment ? '#' + encodeURIComponent(wiki ? headingSlug(decoded) : decoded) : '');
}

export function isSafeHref(href) {
  const trimmed = String(href || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/?') || trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('//')) return false;
  const schemeMatch = /^([a-z][a-z\d+.-]*):/i.exec(trimmed);
  if (!schemeMatch) return true;
  return ['http', 'https', 'mailto'].includes(schemeMatch[1].toLowerCase());
}

// Joins inline child tokens the way heading anchors and excerpts display them.
export function inlineText(children) {
  return (children || []).map(child =>
    ['text', 'code_inline', 'image'].includes(child.type) ? child.content :
    ['softbreak', 'hardbreak'].includes(child.type) ? ' ' : '').join('');
}

export function headingText(tokens, i) {
  return inlineText(tokens[i + 1]?.children);
}

// Walks parsed tokens with the same dedup counter the heading_ids render rule
// uses, so analysis paths and rendered id attributes cannot drift apart.
export function collectHeadingAnchors(tokens, used = new Map()) {
  const headings = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'heading_open') continue;
    const text = headingText(tokens, i);
    const base = headingSlug(text);
    const count = used.get(base) || 0;
    used.set(base, count + 1);
    headings.push({index: i, line: token.map[0] + 1, endLine: token.map[1], text, anchor: count ? `${base}-${count + 1}` : base});
  }
  return headings;
}

// Builds a MarkdownIt instance with the shared wikilink/link/image/heading rules.
// `collectGraph` lets the server count backlink targets and unresolved links;
// `taskCheckboxes` enables the client-only `- [x]` list-item rule.
export function createMarkdownRenderer({collectGraph = false, taskCheckboxes = false} = {}) {
  const md = new MarkdownIt({html: false, linkify: false, breaks: false});
  md.inline.ruler.before('link', 'wikilink', (state, silent) => {
    const start = state.pos;
    if (state.src.slice(start, start + 2) !== '[[') return false;
    const end = state.src.indexOf(']]', start + 2);
    if (end < 0) return false;
    const [target, ...label] = state.src.slice(start + 2, end).split('|');
    if (!target.trim()) return false;
    if (!silent) {
      const {current = '', notes = [], graph = null} = state.env || {};
      const trimmed = target.trim();
      const note = trimmed.startsWith('#')
        ? notes.find(item => item.path === current) || {path: current}
        : resolveNote(trimmed, current, notes);
      if (collectGraph && graph && trimmed.split('#')[0].split('?')[0] && !/^[a-z][a-z\d+.-]*:/i.test(trimmed) && !trimmed.startsWith('//')) {
        if (note && note.path !== current) graph.targets.add(note.path);
        else if (!note) graph.unresolvedCount++;
      }
      if (note) {
        const open = state.push('link_open', 'a', 1);
        open.attrSet('href', noteHref(note, trimmed, true));
      }
      const text = state.push('text', '', 0);
      text.content = label.join('|').trim() || trimmed;
      if (note) state.push('link_close', 'a', -1);
    }
    state.pos = end + 2;
    return true;
  });
  const originalLink = md.renderer.rules.link_open || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') || '';
    const {current = '', notes = [], graph = null} = env || {};
    if (!href.startsWith('/?note=') && /\.md(?:[?#]|$)/i.test(href) && !/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith('//')) {
      const note = resolveNote(href, current, notes);
      if (collectGraph && graph) {
        if (note && note.path !== current) graph.targets.add(note.path);
        else if (!note) graph.unresolvedCount++;
      }
      token.attrSet('href', note ? noteHref(note, href) : '#');
    } else if (!isSafeHref(href)) {
      token.attrSet('href', '#');
    }
    return originalLink(tokens, idx, options, env, self);
  };
  // Remote and embedded content is not loaded by the reader.
  md.renderer.rules.image = (tokens, idx) => md.utils.escapeHtml(tokens[idx].content || 'Image');
  md.core.ruler.push('heading_ids', state => {
    const used = state.env?.used || new Map();
    for (const heading of collectHeadingAnchors(state.tokens, used)) state.tokens[heading.index].attrSet('id', heading.anchor);
  });
  if (taskCheckboxes) {
    md.core.ruler.push('task_checkboxes', state => {
      const tokens = state.tokens;
      for (let i = 2; i < tokens.length; i++) {
        if (tokens[i].type !== 'inline' || tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
        const children = tokens[i].children;
        if (!children?.length || children[0].type !== 'text') continue;
        const match = /^\[([ xX])\]\s+/.exec(children[0].content);
        if (!match) continue;
        const checked = match[1].toLowerCase() === 'x';
        children[0].content = children[0].content.slice(match[0].length);
        const box = new state.Token('html_inline', '', 0);
        box.content = `<input type="checkbox" class="task-list-checkbox"${checked ? ' checked' : ''} disabled> `;
        children.unshift(box);
      }
    });
  }
  return md;
}
