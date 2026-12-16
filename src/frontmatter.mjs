// One definition of the flat frontmatter format every note-reading module agrees on.
export const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

// Splits a note into frontmatter fields and body. `lowercaseKeys` preserves
// each caller's key-casing contract: the vault index is case-sensitive,
// knowledge views accept any casing and lowercase it.
export function splitFrontmatter(content, {lowercaseKeys = false} = {}) {
  const text = String(content || '');
  const match = FRONTMATTER_RE.exec(text);
  const fields = Object.create(null);
  const fieldPattern = lowercaseKeys ? /^([a-z_]+):\s*(.*?)\s*$/i : /^([a-z_]+):\s*(.*?)\s*$/;
  for (const line of (match?.[1] || '').split(/\r?\n/)) {
    const field = line.match(fieldPattern);
    if (field) fields[lowercaseKeys ? field[1].toLowerCase() : field[1]] = field[2].replace(/^['"]|['"]$/g, '');
  }
  return {raw: match?.[0] || '', fields, body: match ? text.slice(match[0].length) : text};
}

// Strips frontmatter from a note body. Callers that normalize whitespace pass trim.
export function bodyOf(content, {trim = false} = {}) {
  const body = String(content || '').replace(FRONTMATTER_RE, '');
  return trim ? body.trim() : body;
}

// Blanks frontmatter with spaces so byte offsets and line numbers into the
// body stay valid for analysis that walks the original content.
export function blankFrontmatter(content) {
  return String(content || '').replace(FRONTMATTER_RE, match => match.replace(/[^\r\n]/g, ' '));
}

// Fenced ```json blocks a structured owner note may carry (review ledger, workspace icons).
export function jsonFences(content) {
  return [...String(content || '').matchAll(/^```json\s*\r?\n([\s\S]*?)\r?\n```\s*$/gm)].map(match => match[1]);
}
