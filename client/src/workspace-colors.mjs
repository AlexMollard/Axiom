// Shared by the 2D and 3D graphs so a workspace has the same colour in both.
const workspacePalette = [
  '#dd8f68',
  '#8aa3ab',
  '#97b18d',
  '#c9a87c',
  '#a992b3',
  '#c88a8a',
  '#89a79d',
  '#b49a84',
];

export function workspaceColor(id) {
  if (!id || id === 'global') return '#dd8f68';
  if (id === 'personal') return '#89a79d';
  if (id === '__unmapped') return '#949492';
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return workspacePalette[hash % workspacePalette.length];
}
