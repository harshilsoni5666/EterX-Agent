import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';

const root = process.cwd();
const layoutSource = fs.readFileSync(path.join(root, 'src/app/layout.tsx'), 'utf8');
const stylesheetPaths = [...layoutSource.matchAll(/import '\.\/([^']+\.css)'/g)].map(match =>
  path.join(root, 'src/app', match[1]),
);

assert.ok(stylesheetPaths.length > 0, 'layout.tsx must import application stylesheets');

const composerSurfacesCss = fs.readFileSync(path.join(root, 'src/app/composer-surfaces.css'), 'utf8');
const surfaceRoot = postcss.parse(composerSurfacesCss, {
  from: path.join(root, 'src/app/composer-surfaces.css'),
});

const getThemeVar = (themeSelector: string, prop: string): string | undefined => {
  let value: string | undefined;
  surfaceRoot.walkRules(rule => {
    if (rule.selector.trim() !== themeSelector) return;
    rule.walkDecls(prop, decl => {
      value = decl.value.trim();
    });
  });
  return value;
};

for (const themeSelector of [':root[data-theme="dark"]', ':root[data-theme="light"]']) {
  const restingOutline = getThemeVar(themeSelector, '--composer-input-outline');
  const focusOutline = getThemeVar(themeSelector, '--composer-outline-focus');
  assert.ok(restingOutline, `${themeSelector} must define --composer-input-outline`);
  assert.equal(
    focusOutline,
    'var(--composer-input-outline)',
    `${themeSelector} focus outline must match the resting outline without extra highlight`,
  );
}

// Verify winning cascade declarations from the final composer stylesheet.
const lastIndex = stylesheetPaths.findIndex(file => file.endsWith(`${path.sep}composer-surfaces.css`));
assert.ok(lastIndex >= 0, 'composer-surfaces.css must be imported in layout.tsx');

const findLastMatchingRule = (selectorNeedle: string) => {
  let matched: postcss.Rule | undefined;
  for (const file of stylesheetPaths) {
    const parsed = postcss.parse(fs.readFileSync(file, 'utf8'), { from: file });
    parsed.walkRules(rule => {
      if (rule.selectors.some(sel => sel.trim() === selectorNeedle)) {
        matched = rule;
      }
    });
  }
  return matched;
};

const declMap = (rule: postcss.Rule | undefined) => {
  const out = new Map<string, { value: string; important: boolean }>();
  rule?.walkDecls(decl => {
    out.set(decl.prop, { value: decl.value.trim(), important: decl.important });
  });
  return out;
};

const focusRule = findLastMatchingRule(
  ':root[data-theme] .eterx-composer-shell .eterx-composer-main.eterx-composer-surface:not([data-live="true"]):focus-within',
);
assert.ok(focusRule, 'composer :focus-within normalization rule must exist');
const focusDecls = declMap(focusRule);
assert.deepEqual(focusDecls.get('border-color'), {
  value: 'var(--composer-outline-focus)',
  important: true,
});
assert.deepEqual(focusDecls.get('box-shadow'), {
  value: 'var(--composer-surface-shadow)',
  important: true,
});
assert.deepEqual(focusDecls.get('outline'), {
  value: 'none',
  important: true,
});
assert.deepEqual(focusDecls.get('--tw-ring-shadow'), {
  value: '0 0 transparent',
  important: true,
});

const shellWithoutRailFocus = findLastMatchingRule(
  ':root[data-theme] .eterx-composer-shell:not([data-status-rail="true"]):focus-within',
);
assert.ok(shellWithoutRailFocus, 'shell without status rail :focus-within rule must exist');
assert.deepEqual(declMap(shellWithoutRailFocus).get('box-shadow'), {
  value: 'none',
  important: true,
});

const textareaFocusRule = findLastMatchingRule(
  ':root[data-theme] .eterx-composer-shell .eterx-composer-textarea:is(:focus, :focus-visible)',
);
assert.ok(textareaFocusRule, 'textarea focus normalization rule must exist');
const textareaDecls = declMap(textareaFocusRule);
assert.deepEqual(textareaDecls.get('outline'), { value: 'none', important: true });
assert.deepEqual(textareaDecls.get('box-shadow'), { value: 'none', important: true });
assert.deepEqual(textareaDecls.get('--tw-ring-shadow'), {
  value: '0 0 transparent',
  important: true,
});

console.log('Composer focus boundary checks passed.');
