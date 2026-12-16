// Machine-specific absolute paths make agent memory non-portable across
// machines and harnesses. This detector feeds the agent write guard and the
// cleanup review; it never mutates content.
import {FRONTMATTER_RE as FRONTMATTER} from './frontmatter.mjs';
// Scheme needs 2+ chars: one-letter "schemes" are Windows drives (C://work).
const URL_TOKEN = /[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s"'<>`]+/g;
// UNC first so \\?\C:\... reports once as UNC instead of twice.
const PATTERNS = [
  ['unc', /\\\\[^\s"'<>`]+/g],
  ['windows-drive', /\b[A-Za-z]:[\\/][^\s"'<>`]+/g],
  ['posix', /\/(?:Users|home|workspace|workspaces|tmp|var\/tmp|opt|srv)\/[^\s"'<>`]+/g],
  ['home', /~\/[^\s"'<>`]+/g],
];
const TRAILING = /[.,;:!?]+$/;
const intersects = (a, b) => a[0] < b[1] && b[0] < a[1];
const suggestion = 'Replace with a vault-relative path, project alias, or repo role resolved via locate; record source evidence in the single-line source: frontmatter field.';

// Exempt: every `source:` line in the top-level frontmatter block (single-line
// values; YAML block-scalar continuation lines stay detectable) and URLs.
function exemptRanges(content) {
  const ranges = [];
  const front = content.match(FRONTMATTER);
  if (front) {
    const base = front[0].indexOf('\n') + 1;
    for (const match of front[1].matchAll(/^source:\s.*$/gm)) {
      ranges.push([base + match.index, base + match.index + match[0].length]);
    }
  }
  for (const match of content.matchAll(URL_TOKEN)) ranges.push([match.index, match.index + match[0].length]);
  return ranges;
}

export function findPortablePathIssues(content) {
  if (typeof content !== 'string' || !content) return [];
  const exempt = exemptRanges(content);
  const issues = [], taken = [];
  for (const [kind, pattern] of PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const raw = match[0].replace(TRAILING, '');
      const range = [match.index, match.index + raw.length];
      if (raw.length < 3 || exempt.some(span => intersects(range, span)) || taken.some(span => intersects(range, span))) continue;
      taken.push(range);
      issues.push({path: raw, kind, offset: match.index,
        line: 1 + (content.slice(0, match.index).match(/\n/g) || []).length, suggestion});
    }
  }
  return issues.sort((a, b) => a.offset - b.offset);
}
