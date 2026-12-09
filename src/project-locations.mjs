import path from 'node:path';

const oneLine = (value, max) => typeof value === 'string' && value.trim() && value.trim().length <= max && !/[\r\n\0]/.test(value);
const list = (value, label) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => !oneLine(item, 120)) || new Set(value.map(item => item.trim().toLowerCase())).size !== value.length) throw new Error(`Project ${label} must be unique non-empty strings.`);
  return value.map(item => item.trim());
};
export const locationKey = value => value.trim().toLowerCase().replace(/[\s_-]+/g, '');

export function projectLocations(project) {
  if (project.locations === undefined) return [project.root, ...(project.additionalRoots || [])].map((location, index) => ({path: location, role: 'repository', preferred: index === 0, aliases: []}));
  return project.locations.map(location => ({path: location.path, role: location.role, preferred: location.preferred === true, aliases: [...(location.aliases || [])]}));
}

export function validateProjectLocations(projects) {
  const ids = new Set(projects.map(project => project.id));
  for (const project of projects) {
    project.aliases = list(project.aliases, 'aliases');
    project.relatedProjects = list(project.relatedProjects, 'related projects');
    if (project.relatedProjects.some(id => !ids.has(id) || id === project.id)) throw new Error('Related projects must reference other configured project IDs.');
    if (project.locations === undefined) continue;
    if (!Array.isArray(project.locations) || project.locations.length === 0 || project.locations.length > 100) throw new Error('Project locations must contain between 1 and 100 entries.');
    const paths = new Set();
    let preferred = 0;
    project.locations = project.locations.map(location => {
      if (!location || typeof location !== 'object' || Array.isArray(location) || !path.isAbsolute(location.path || '') || !oneLine(location.role, 60) || (location.preferred !== undefined && typeof location.preferred !== 'boolean')) throw new Error('Invalid project location. Supply an absolute path, role and optional preferred flag.');
      const resolved = path.resolve(location.path), key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (paths.has(key)) throw new Error('Project location paths must be unique.');
      paths.add(key);
      if (location.preferred) preferred++;
      return {path: resolved, role: location.role.trim(), preferred: location.preferred === true, aliases: list(location.aliases, 'location aliases')};
    });
    const roots = new Set([project.root, ...(project.additionalRoots || [])].map(root => {
      const resolved = path.resolve(root);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }));
    if ([...paths].some(root => !roots.has(root))) throw new Error('Every project location must also be a workspace root.');
    if (preferred > 1) throw new Error('Only one project location can be preferred.');

  }
}

export function applyProjectLocations(project, metadata) {
  if (metadata.aliases !== undefined) project.aliases = metadata.aliases;
  if (metadata.relatedProjects !== undefined) project.relatedProjects = metadata.relatedProjects;
  if (metadata.locations !== undefined) {
    if (!Array.isArray(metadata.locations) || metadata.locations.length === 0) throw new Error('Project locations must contain at least one entry.');
    project.locations = metadata.locations;
    const preferred = project.locations.find(location => location?.preferred) || project.locations[0];
    if (preferred?.path) {
      project.root = preferred.path;
      project.additionalRoots = project.locations.filter(location => location !== preferred).map(location => location.path).filter(Boolean);
    }
    validateProjectLocations([{...project, aliases: [], relatedProjects: []}]);
  }

}
function projectNames(project) {
  return [project.id, project.name || '', ...(project.aliases || [])].filter(Boolean);
}
function matches(value, candidates) {
  const key = locationKey(value || '');
  return key ? candidates.find(candidate => locationKey(candidate) === key) || candidates.find(candidate => locationKey(candidate) && key.includes(locationKey(candidate))) : undefined;
}

export function locateProjects(config, {project, query, role, cwd} = {}) {
  const projects = config.projects || [];
  const requested = project || query || '';
  const roles = [...new Set(projects.flatMap(item => projectLocations(item).map(location => location.role)))];
  let inferredRole = role;
  if (!inferredRole && requested) inferredRole = roles.find(candidate => locationKey(requested).includes(locationKey(candidate)));
  let selected;
  if (project) selected = projects.filter(item => projectNames(item).some(name => locationKey(name) === locationKey(project)));
  else if (query) {
    const projectQuery = inferredRole ? query.toLowerCase().replace(inferredRole.toLowerCase(), '') : query;
    selected = projects.filter(item => matches(projectQuery, projectNames(item)) || projectLocations(item).some(location => matches(projectQuery, location.aliases)));
    if (!selected.length && inferredRole) selected = projects;
  } else if (cwd) {
    const directory = path.resolve(cwd);
    selected = projects.filter(item => [item.root, ...(item.additionalRoots || [])].some(root => {
      const rel = path.relative(path.resolve(root), directory);
      return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
    }));
  } else selected = projects;
  if (!selected.length) return [];
  const related = new Set(selected.map(item => item.id));
  for (const item of selected) for (const id of item.relatedProjects || []) related.add(id);
  for (const item of projects) if ((item.relatedProjects || []).some(id => related.has(id))) related.add(item.id);
  const candidates = projects.filter(item => related.has(item.id));
  const wantedRole = locationKey(inferredRole || '');
  return candidates.flatMap(item => projectLocations(item)
    .filter(location => !wantedRole || locationKey(location.role) === wantedRole)
    .map(location => ({
      project: item.id,
      name: item.name || item.id,
      path: location.path,
      role: location.role,
      preferred: location.preferred,
      aliases: [...(item.aliases || []), ...location.aliases],
      related: !selected.some(chosen => chosen.id === item.id),
    })))
    .sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.project.localeCompare(b.project) || a.role.localeCompare(b.role) || a.path.localeCompare(b.path));
}
