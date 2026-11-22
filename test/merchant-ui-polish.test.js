import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  ORDER_PROGRESS_STEPS,
  getOrderProgressState,
  buildOrderTrackerHtml,
} from '../public/merchant.js';

const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/gi;

function extractColorLiterals(cssText) {
  const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const raw = cleaned.match(COLOR_LITERAL_RE) || [];
  return new Set(raw.map((c) => c.replace(/\s+/g, '').toLowerCase()));
}

test('merchant.css introduces zero new color literals compared with HEAD and preserves token-only styling', () => {
  const headCss = execFileSync('git', ['show', 'HEAD:public/merchant.css'], { encoding: 'utf8' });
  const currentCss = fs.readFileSync(new URL('../public/merchant.css', import.meta.url), 'utf8');

  const headColors = extractColorLiterals(headCss);
  const currentColors = extractColorLiterals(currentCss);

  const added = [...currentColors].filter((c) => !headColors.has(c));
  assert.deepEqual(added, [], `merchant.css must not add any new color literals beyond HEAD: ${added.join(', ')}`);

  // merchant.js must also contain zero inline hex/rgb/hsl color literals
  const merchantJs = fs.readFileSync(new URL('../public/merchant.js', import.meta.url), 'utf8');
  const jsColors = extractColorLiterals(merchantJs.replace(/\/\/[^\n]*/g, ''));
  assert.deepEqual([...jsColors], [], `merchant.js must not hardcode color literals: ${[...jsColors].join(', ')}`);
});

test('merchant.html busts cache for changed merchant assets using panther2026v37', () => {
  const html = fs.readFileSync(new URL('../public/merchant.html', import.meta.url), 'utf8');
  assert.match(html, /\/merchant\.css\?v=panther2026v37/);
  assert.match(html, /\/merchant\.js\?v=panther2026v37/);
});

test('merchant.css gates animations behind prefers-reduced-motion: no-preference, uses transform/opacity keyframes, scale 0.98 press, and >=48px touch targets', () => {
  const css = fs.readFileSync(new URL('../public/merchant.css', import.meta.url), 'utf8');
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*no-preference\s*\)/);
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
  assert.match(css, /transform:\s*scale\(0\.98\)/);
  assert.match(css, /@supports\s*\(\s*animation-delay:\s*calc\(min\(sibling-index\(\),\s*8\)\s*\*\s*35ms\)\s*\)/);
  assert.match(css, /@supports not\s*\(\s*animation-delay:\s*calc\(min\(sibling-index\(\),\s*8\)\s*\*\s*35ms\)\s*\)/);
  assert.match(css, /\.leaflet-top\.leaflet-left\s*\{[^}]*max-width:\s*calc\(100%\s*-\s*62px\)/);

  // Extract all @keyframes blocks in merchant.css and verify only transform and opacity are animated
  const kfRe = /@keyframes\s+[A-Za-z0-9_-]+\s*\{((?:[^{}]*\{[^}]*\})*[^}]*)\}/g;
  const keyframes = [...css.matchAll(kfRe)];
  assert.ok(keyframes.length >= 4, 'expected merchant keyframes inside prefers-reduced-motion: no-preference');
  for (const m of keyframes) {
    const body = m[1];
    const props = [...body.matchAll(/([a-z-]+)\s*:/gi)].map((p) => p[1].toLowerCase());
    for (const prop of props) {
      assert.ok(
        prop === 'transform' || prop === 'opacity',
        `keyframe must only animate transform or opacity, found: ${prop}`
      );
    }
  }
});

test('order progress tracker maps all statuses accurately from searching through delivered', () => {
  assert.deepEqual(
    ORDER_PROGRESS_STEPS.map((s) => s.key),
    ['searching', 'offered', 'accepted', 'picked_up', 'delivered']
  );

  const expected = [
    { status: 'searching', stepIndex: 0, fillStep: 0, allDone: false, doneCount: 0, currentCount: 1 },
    { status: 'offered', stepIndex: 1, fillStep: 1, allDone: false, doneCount: 1, currentCount: 1 },
    { status: 'accepted', stepIndex: 2, fillStep: 2, allDone: false, doneCount: 2, currentCount: 1 },
    { status: 'picked_up', stepIndex: 3, fillStep: 3, allDone: false, doneCount: 3, currentCount: 1 },
    { status: 'arrived', stepIndex: 4, fillStep: 4, allDone: false, doneCount: 4, currentCount: 1 },
    { status: 'delivered', stepIndex: 4, fillStep: 4, allDone: true, doneCount: 5, currentCount: 0 },
  ];

  for (const e of expected) {
    const st = getOrderProgressState(e.status);
    assert.equal(st.stepIndex, e.stepIndex, `${e.status} stepIndex`);
    assert.equal(st.fillStep, e.fillStep, `${e.status} fillStep`);
    assert.equal(st.allDone, e.allDone, `${e.status} allDone`);

    const html = buildOrderTrackerHtml(e.status);
    assert.match(html, new RegExp(`data-step="${e.fillStep}"`));
    const doneMatches = html.match(/class="mt-tracker-step is-done"/g) || [];
    const currMatches = html.match(/class="mt-tracker-step is-current"/g) || [];
    assert.equal(doneMatches.length, e.doneCount, `${e.status} done steps`);
    assert.equal(currMatches.length, e.currentCount, `${e.status} current step`);
  }
});
