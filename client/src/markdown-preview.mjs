import {headingSlug, resolveNote, isSafeHref, createMarkdownRenderer} from '../../shared/markdown-core.mjs';

export {headingSlug, resolveNote, isSafeHref};

const sharedMd = createMarkdownRenderer({taskCheckboxes: true});

export function renderLocalMarkdown(content, currentPath, notes = []) {
  const body = String(content || '').replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  return sharedMd.render(body, {current: currentPath, notes, used: new Map()});
}
