import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';

const root = process.cwd();
const globalsPath = path.join(root, 'src/app/globals.css');
const globalsCss = fs.readFileSync(globalsPath, 'utf8');
const parsedGlobals = postcss.parse(globalsCss, { from: globalsPath });

function isInAtLayer(rule: postcss.Rule): boolean {
  let parent: postcss.Document | postcss.Container | undefined = rule.parent;
  while (parent) {
    if (parent.type === 'atrule' && (parent as postcss.AtRule).name === 'layer') return true;
    parent = parent.parent;
  }
  return false;
}

function collectUnlayeredDecls(rootNode: postcss.Root, selectorMatch: string): Map<string, { value: string; important: boolean }> {
  const result = new Map<string, { value: string; important: boolean }>();
  rootNode.walkRules(rule => {
    if (isInAtLayer(rule)) return;
    const selectors = postcss.list.comma(rule.selector).map(item => item.trim());
    if (!selectors.includes(selectorMatch)) return;
    rule.walkDecls(decl => {
      const existing = result.get(decl.prop);
      if (!existing || decl.important || !existing.important) {
        result.set(decl.prop, { value: decl.value, important: decl.important });
      }
    });
  });
  return result;
}

// 1. Unlayered .eterx-workspace-shell overrides Tailwind's overflow-hidden utility and reserves 1px vertical clearance.
const shellDecls = collectUnlayeredDecls(parsedGlobals, '.eterx-workspace-shell');
assert.equal(shellDecls.get('overflow')?.value, 'visible');
assert.equal(shellDecls.get('padding-top')?.value, 'calc(var(--eterx-shell-topbar-height) + 1px)');
assert.equal(shellDecls.get('padding-bottom')?.value, '1px');

// 2. Open-sidebar @layer base rule also keeps 1px bottom clearance instead of 0.
let openShellBottom: string | undefined;
parsedGlobals.walkRules(rule => {
  if (postcss.list.comma(rule.selector).some(sel => sel.trim() === '.eterx-app-shell[data-sidebar-open="true"] .eterx-workspace-shell')) {
    rule.walkDecls('padding-bottom', decl => {
      openShellBottom = `${decl.value}${decl.important ? ' !important' : ''}`;
    });
  }
});
assert.equal(openShellBottom, '1px !important');

// 3. .eterx-main-panel avoids transform: translateZ(0) so GPU layer snapping does not clip borders at fractional DPI.
const mainPanelDecls = collectUnlayeredDecls(parsedGlobals, '.eterx-main-panel');
assert.equal(mainPanelDecls.get('contain')?.value, 'layout style');
assert.equal(mainPanelDecls.has('transform'), false);

// 4. .eterx-workspace-shell > .eterx-main-panel defines a uniform 4-sided 1px border and symmetric corner radii.
const directPanelDecls = collectUnlayeredDecls(parsedGlobals, '.eterx-workspace-shell > .eterx-main-panel');
assert.equal(directPanelDecls.get('border')?.value, '1px solid var(--eterx-main-panel-border)');
assert.equal(directPanelDecls.get('border')?.important, true);
assert.equal(directPanelDecls.get('min-width')?.value, '0');
assert.equal(directPanelDecls.get('min-height')?.value, '0');
assert.equal(directPanelDecls.get('background-clip')?.value, 'padding-box');
assert.match(
  directPanelDecls.get('border-radius')?.value || '',
  /var\(--eterx-main-panel-left-radius\)\s+var\(--eterx-main-panel-radius\)\s+var\(--eterx-main-panel-radius\)\s+var\(--eterx-main-panel-left-radius\)/,
);

// 5. Duplicate ::after border overlay stays disabled on workspace main panels.
const afterDecls = collectUnlayeredDecls(parsedGlobals, '.eterx-workspace-shell > .eterx-main-panel::after');
assert.equal(afterDecls.get('content')?.value, 'none');
assert.equal(afterDecls.get('display')?.value, 'none');

// 6. .eterx-main-header inherits both top-left and top-right panel radii symmetrically.
const headerProps = new Set<string>();
parsedGlobals.walkRules(rule => {
  if (postcss.list.comma(rule.selector).some(sel => sel.trim() === '.eterx-main-header')) {
    rule.walkDecls(decl => {
      headerProps.add(`${decl.prop}:${decl.value}`);
    });
  }
});
assert.equal(headerProps.has('border-top-left-radius:inherit'), true);
assert.equal(headerProps.has('border-top-right-radius:inherit'), true);

console.log('Main panel border integration checks passed.');
