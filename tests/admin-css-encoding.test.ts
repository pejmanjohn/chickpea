import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { PUBLIC_ASSET_PATHS } from '../src/assets/public-assets.ts';

// Cloudflare's static assets serve a stylesheet as `text/css` with no charset,
// and Chrome then reads its bytes as windows-1252: `content: "›"` drew "â€º".
// Comments may hold any character; a mis-read comment is still a comment.
test('served stylesheets are ASCII outside comments, so no charset is needed to read them', () => {
  const stylesheets = PUBLIC_ASSET_PATHS.filter((path) => path.endsWith('.css'));
  assert.ok(stylesheets.length > 0);
  for (const path of stylesheets) {
    const css = readFileSync(`assets/${path}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const offending = [...new Set([...css].filter((character) => character.charCodeAt(0) > 0x7e))];
    assert.deepEqual(offending, [], `${path}: write each of these as a CSS escape, such as "\\203A" for "›"`);
  }
});
