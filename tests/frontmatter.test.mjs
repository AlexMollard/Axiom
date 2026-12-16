import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveFromEditor, readNote, catalogWithContent } from '../src/memory.mjs';
import { serializeWorkspaceIcons } from '../src/workspace-icons.mjs';
import { splitFrontmatter, bodyOf, blankFrontmatter, jsonFences } from '../src/frontmatter.mjs';
import { applyOptimizationActions } from '../src/optimizer.mjs';

test('splitFrontmatter handles missing frontmatter, CRLF, quotes, duplicates and key casing', () => {
  const none = splitFrontmatter('# Just a note\n');
  assert.equal(none.raw, '');
  assert.equal(none.body, '# Just a note\n');
  assert.deepEqual(Object.keys(none.fields), []);

  const lf = splitFrontmatter('---\ntitle: LF note\n---\nBody');
  const crlf = splitFrontmatter('---\r\ntitle: LF note\r\n---\r\nBody');
  assert.deepEqual(lf.fields, crlf.fields);
  assert.equal(lf.body, crlf.body);

  const quoted = splitFrontmatter('---\ntitle: "Quoted"\nsource: \'Single\'\n---\nBody');
  assert.deepEqual({...quoted.fields}, {title: 'Quoted', source: 'Single'});

  // Last duplicate wins.
  assert.equal(splitFrontmatter('---\nkind: decision\nkind: proposal\n---\n').fields.kind, 'proposal');

  // The vault index is case-sensitive: uppercase keys are not matched at all.
  assert.equal(splitFrontmatter('---\nProject: alpha\n---\n').fields.Project, undefined);
  assert.equal(splitFrontmatter('---\nProject: alpha\n---\n').fields.project, undefined);
  // Knowledge views accept any casing and lowercase it.
  assert.equal(splitFrontmatter('---\nProject: alpha\n---\n', {lowercaseKeys: true}).fields.project, 'alpha');
});

test('bodyOf strips frontmatter and only trims when asked', () => {
  const note = '---\ntitle: x\n---\n\nBody line.\n';
  assert.equal(bodyOf(note), '\nBody line.\n');
  assert.equal(bodyOf(note, {trim: true}), 'Body line.');
  assert.equal(bodyOf('No frontmatter'), 'No frontmatter');
});

test('blankFrontmatter preserves byte length and line numbers', () => {
  const content = '---\ntitle: x\n---\n# Heading\nBody';
  const blanked = blankFrontmatter(content);
  assert.equal(blanked.length, content.length);
  assert.equal(blanked, '   \n        \n   \n# Heading\nBody');
  assert.equal(blanked.split('\n').length, content.split('\n').length);
});

test('jsonFences finds exactly the fenced json blocks', () => {
  assert.deepEqual(jsonFences('```json\n{"a":1}\n```\n'), ['{"a":1}']);
  assert.deepEqual(jsonFences('text\n```json\n{"a":1}\n``` \n```json\n{"b":2}\n```\n'), ['{"a":1}', '{"b":2}']);
  assert.deepEqual(jsonFences('no fences'), []);
});

test('merge with removeSources supersede rewrites source frontmatter and keeps the body', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-frontmatter-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const vault = path.join(root, 'vault');
  await fs.mkdir(path.join(vault, 'Owner'), {recursive: true});
  const repoRoot = path.join(root, 'repo-alpha');
  await fs.mkdir(repoRoot, {recursive: true});
  const configPath = path.join(root, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({vault, backupDir: path.join(root, 'backup'), projects: [{id: 'alpha', name: 'Alpha', root: repoRoot}]}));
  const config = await loadConfig(configPath);
  await saveFromEditor(config, 'Home.md', '# Axiom\n', 'new');
  await saveFromEditor(config, 'Owner/Policies.md', '# Policies\n', 'new');
  await saveFromEditor(config, 'Agents/Workspace icons.md', serializeWorkspaceIcons({alpha: 'code'}), 'new');
  await saveFromEditor(config, 'Agents/Memory/Projects/alpha/dup-a.md', '---\r\ntitle: Dup A\r\n---\r\n# Dup A\r\n\r\nPart one.\r\n', 'new');
  const src = await saveFromEditor(config, 'Agents/Memory/Projects/alpha/dup-b.md', '---\r\ntitle: Dup B\r\nstatus: draft\r\n---\r\n# Dup B\r\n\r\nPart two.\r\n', 'new');

  const byPath = new Map((await catalogWithContent(config)).map(note => [note.path, note]));
  const {counts} = await applyOptimizationActions(config, [{
    type: 'merge',
    targetPath: 'Agents/Memory/Projects/alpha/dup-a.md',
    sourcePaths: [{path: src.path, expectedRevision: src.revision}],
    removeSources: 'supersede',
    reason: 'Consolidate duplicates',
    content: '---\ntitle: Merged\n---\n# Merged\n\nBoth parts.\n',
  }], {byPath, pins: new Set()});
  assert.equal(counts.merged, 1);

  const superseded = await readNote(config, src.path);
  assert.equal(superseded.content,
    '---\r\ntitle: Dup B\r\nstatus: superseded\r\nsuperseded_by: Agents/Memory/Projects/alpha/dup-a.md\r\n---\r\n# Dup B\r\n\r\nPart two.\r\n');
});
