import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/server.mjs';
import { renderLocalMarkdown } from '../client/src/markdown-preview.mjs';

test('server and client renderers produce the same anchors and links for one note', () => {
  const notes = [
    {path: 'Home.md', title: 'Home'},
    {path: 'folder/Topic.md', title: 'Topic'},
  ];
  const md = [
    '---',
    'title: ignored',
    '---',
    '## Install',
    '## Install',
    '[[Topic#Install]] and [rel](folder/Topic.md#install) and [ext](https://example.com) and [bad](javascript:alert(1))',
    '![alt text](https://example.com/pic.png)',
  ].join('\n');
  const serverHtml = renderMarkdown(md, 'Home.md', notes);
  const clientHtml = renderLocalMarkdown(md, 'Home.md', notes);
  assert.match(clientHtml, /id="install"/);
  assert.match(clientHtml, /id="install-2"/);
  // markdown-it refuses javascript: links at parse time, so both sides keep it literal.
  assert.match(clientHtml, /\[bad\]\(javascript:alert\(1\)\)/);
  assert.equal(clientHtml, serverHtml);
});
