import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');
const DS_CSS_PATH = path.join(ROOT_DIR, 'public', 'ds.css');
const TOKENS_CSS_PATH = path.join(ROOT_DIR, 'public', 'design-tokens.css');
const PREVIEW_HTML_PATH = path.join(ROOT_DIR, 'public', 'ds-preview.html');
const GITIGNORE_PATH = path.join(ROOT_DIR, '.gitignore');

const dsCss = fs.readFileSync(DS_CSS_PATH, 'utf8');
const tokensCss = fs.readFileSync(TOKENS_CSS_PATH, 'utf8');
const previewHtml = fs.readFileSync(PREVIEW_HTML_PATH, 'utf8');
const gitignore = fs.readFileSync(GITIGNORE_PATH, 'utf8');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevelCommas(selectorText) {
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      parts.push(selectorText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = selectorText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function splitCombinatorsOutsideParens(selector) {
  const segments = [];
  let depthParen = 0;
  let depthBracket = 0;
  let current = '';
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);

    if (depthParen === 0 && depthBracket === 0 && /[\s>+~]/.test(ch)) {
      if (current.trim()) {
        segments.push(current.trim());
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function parseCss(css) {
  const clean = stripComments(css);
  const styleRules = [];
  const keyframes = [];

  function walk(src, contextStack = []) {
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (i >= src.length) break;

      const openIdx = src.indexOf('{', i);
      const semiIdx = src.indexOf(';', i);
      if (openIdx === -1) break;
      if (semiIdx !== -1 && semiIdx < openIdx) {
        i = semiIdx + 1;
        continue;
      }

      const header = src.slice(i, openIdx).trim();
      let depth = 1;
      let j = openIdx + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
        j++;
      }
      const inner = src.slice(openIdx + 1, j - 1);

      if (header.startsWith('@keyframes')) {
        keyframes.push({ header, inner, context: [...contextStack] });
      } else if (header.startsWith('@media') || header.startsWith('@supports')) {
        walk(inner, [...contextStack, header]);
      } else if (!header.startsWith('@')) {
        styleRules.push({ selector: header, declarations: inner, context: [...contextStack] });
      }
      i = j;
    }
  }

  walk(clean);
  return { styleRules, keyframes };
}

function extractDeclarations(declBlock) {
  const decls = [];
  for (const part of declBlock.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const prop = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (prop) decls.push({ prop, val });
  }
  return decls;
}

const parsedDs = parseCss(dsCss);

test('ds.css uses strictly .ds-* class selectors (zero :root, global, element, or non-ds selectors)', () => {
  assert.ok(parsedDs.styleRules.length > 0, 'ds.css must define style rules');

  for (const rule of parsedDs.styleRules) {
    const complexSelectors = splitTopLevelCommas(rule.selector);
    assert.ok(complexSelectors.length > 0, `Empty selector in rule: ${rule.selector}`);

    for (const sel of complexSelectors) {
      assert.equal(/:root\b/i.test(sel), false, `Forbidden :root selector found: ${sel}`);
      assert.equal(/#[a-zA-Z0-9_-]+/.test(sel), false, `Forbidden ID selector found: ${sel}`);
      assert.equal(/\*/.test(sel), false, `Forbidden universal * selector found: ${sel}`);

      const segments = splitCombinatorsOutsideParens(sel);
      assert.ok(segments.length > 0, `Empty combinator segment in: ${sel}`);
      for (const seg of segments) {
        assert.match(
          seg,
          /^\.ds-[a-z0-9_-]+/,
          `Every selector segment must start with a .ds-* class, found "${seg}" in "${sel}"`
        );
      }
    }
  }

  for (const kf of parsedDs.keyframes) {
    assert.match(
      kf.header,
      /^@keyframes\s+ds-[a-z0-9-]+$/,
      `Every @keyframes name must start with ds-, found: ${kf.header}`
    );
  }
});

test('ds.css defines zero hardcoded color literals and derives all colors/tokens cleanly', () => {
  const cleanDs = stripComments(dsCss);
  const colorLiteralRe = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(|\boklch\s*\(|\boklab\s*\(/i;
  assert.equal(
    colorLiteralRe.test(cleanDs),
    false,
    `ds.css must contain zero hex/rgb/hsl/oklch color literals (match: ${cleanDs.match(colorLiteralRe)?.[0]})`
  );

  // Guard against named CSS colors too (allow 'none', 'currentColor', 'inherit', 'initial')
  const namedColorRe = /:\s*(?:transparent|white|black|red|blue|green|yellow|gold|orange|purple|pink|gray|grey|silver)\b/i;
  assert.equal(
    namedColorRe.test(cleanDs),
    false,
    `ds.css must avoid hardcoded named colors (match: ${cleanDs.match(namedColorRe)?.[0]})`
  );

  // Verify every var(--...) reference resolves cleanly to design-tokens.css or --ds-* defined in ds.css
  const rootTokenDecls = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const dsLocalDecls = new Set([...cleanDs.matchAll(/(--ds-[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const usedVars = [...cleanDs.matchAll(/var\(\s*(--[a-z0-9-]+)\b/gi)].map((m) => m[1]);

  assert.ok(usedVars.length > 20, 'ds.css should reference existing tokens via var()');
  for (const varName of usedVars) {
    assert.ok(
      rootTokenDecls.has(varName) || dsLocalDecls.has(varName),
      `Unresolved token reference var(${varName}) not found in public/design-tokens.css or public/ds.css`
    );
  }
});

test('ds.css gates all motion inside prefers-reduced-motion: no-preference and animates transform/opacity only', () => {
  const hasReducedMotionNoPref = (ctx) =>
    ctx.some((c) => /prefers-reduced-motion\s*:\s*no-preference/i.test(c));

  assert.ok(parsedDs.keyframes.length >= 2, 'Expected ds.css keyframes for motion showcase');
  for (const kf of parsedDs.keyframes) {
    assert.ok(
      hasReducedMotionNoPref(kf.context),
      `${kf.header} must be wrapped inside @media (prefers-reduced-motion: no-preference)`
    );
    const props = [...kf.inner.matchAll(/([a-z-]+)\s*:/gi)].map((m) => m[1].toLowerCase());
    for (const prop of props) {
      assert.ok(
        prop === 'transform' || prop === 'opacity',
        `${kf.header} may only animate transform/opacity, found "${prop}"`
      );
    }
  }

  for (const rule of parsedDs.styleRules) {
    const decls = extractDeclarations(rule.declarations);
    const hasAnimation = decls.some((d) => d.prop.toLowerCase().startsWith('animation'));
    const hasTransition = decls.some((d) => d.prop.toLowerCase().startsWith('transition'));
    const hasActiveScale = /:active\b/i.test(rule.selector) &&
      decls.some((d) => d.prop.toLowerCase() === 'transform');

    if (hasAnimation || hasTransition || hasActiveScale) {
      assert.ok(
        hasReducedMotionNoPref(rule.context),
        `Motion rule "${rule.selector}" must be inside @media (prefers-reduced-motion: no-preference)`
      );
    }
  }
});

test('ds.css interactive controls meet >= 48px touch target and define :focus-visible rings', () => {
  const touchSelectors = [
    '.ds-btn',
    '.ds-btn--sm',
    '.ds-btn--md',
    '.ds-card--interactive',
    '.ds-list-item',
    '.ds-sheet-close',
    '.ds-toast-close',
  ];

  for (const targetSel of touchSelectors) {
    const matchedRules = parsedDs.styleRules.filter((r) =>
      splitTopLevelCommas(r.selector).includes(targetSel)
    );
    assert.ok(matchedRules.length > 0, `Expected rule for ${targetSel}`);
    const has48Min = matchedRules.some((r) =>
      extractDeclarations(r.declarations).some(
        (d) =>
          (d.prop === 'min-block-size' || d.prop === 'min-height') &&
          /^(var\(--ds-touch-(?:min|lg)\)|var\(--touch-(?:min|jumbo)\)|(?:4[89]|[5-9]\d)px)$/.test(d.val)
      )
    );
    assert.ok(has48Min, `${targetSel} must enforce >= 48px min-block-size / min-height`);
  }

  const focusSelectors = [
    '.ds-btn:focus-visible',
    '.ds-card--interactive:focus-visible',
    '.ds-list-item--interactive:focus-visible',
    '.ds-sheet-close:focus-visible',
    '.ds-toast-close:focus-visible',
  ];
  for (const focusSel of focusSelectors) {
    const found = parsedDs.styleRules.some((r) =>
      splitTopLevelCommas(r.selector).includes(focusSel) && /var\(--border-focus\)/.test(r.declarations)
    );
    assert.ok(found, `${focusSel} must apply accessible focus ring with var(--border-focus)`);
  }
});

test('Phase 1 stays strictly opt-in: existing public/*.html pages are untouched and ds-preview.html is gitignored', () => {
  const publicDir = path.join(ROOT_DIR, 'public');
  const htmlFiles = fs.readdirSync(publicDir).filter((f) => f.endsWith('.html'));
  assert.ok(htmlFiles.length >= 4, 'Expected existing HTML pages in public/');

  for (const file of htmlFiles) {
    if (file === 'ds-preview.html') continue;
    const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
    assert.equal(
      content.includes('ds.css'),
      false,
      `Existing page public/${file} must NOT link ds.css in Phase 1`
    );
  }

  const ignoredLines = gitignore.split(/\r?\n/).map((line) => line.trim());
  assert.ok(
    ignoredLines.includes('public/ds-preview.html'),
    '.gitignore must exclude public/ds-preview.html'
  );

  // Preview page must cover every DS component, use aria-current="step", and avoid inline JS
  const requiredInPreview = [
    'ds-card',
    'ds-card--interactive',
    'ds-btn--primary',
    'ds-btn--secondary',
    'ds-btn--ghost',
    'ds-badge',
    'ds-stat',
    'ds-list',
    'ds-list-item',
    'ds-tracker',
    'aria-current="step"',
    'ds-skeleton',
    'ds-empty',
    'ds-sheet',
    'ds-toast',
    'ds-divider',
  ];
  for (const token of requiredInPreview) {
    assert.ok(previewHtml.includes(token), `public/ds-preview.html must showcase ${token}`);
  }
  assert.equal(/<script\b/i.test(previewHtml), false, 'ds-preview.html should stay pure HTML/CSS with zero scripts');
});
