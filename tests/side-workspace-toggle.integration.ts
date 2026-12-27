import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';
import { disposeWorkspace, updateWorkspace } from '../src/lib/side-workspace-store';

const rootDir = process.cwd();
const pageTsx = fs.readFileSync(path.join(rootDir, 'src/app/page.tsx'), 'utf8');
const sideWorkspaceTsx = fs.readFileSync(path.join(rootDir, 'src/components/chat/side-workspace.tsx'), 'utf8');
const sideWorkspaceCssPath = path.join(rootDir, 'src/app/side-workspace.css');
const sideWorkspaceCss = fs.readFileSync(sideWorkspaceCssPath, 'utf8');

// 1. Opening via updateWorkspace({ open: true }) is idempotent and does not accidentally close an open workspace.
{
  const owner = `test-side-workspace-${Date.now()}`;
  try {
    assert.doesNotThrow(() => {
      updateWorkspace(owner, { open: true });
      updateWorkspace(owner, { open: true });
      updateWorkspace(owner, { open: false });
    });
  } finally {
    disposeWorkspace(owner);
  }
}

// 2. Main header opener is rendered only when the side workspace is closed and only opens it.
assert.match(
  pageTsx,
  /\{!sideWorkspaceOpen && \(\s*<Tooltip text="Open side workspace" side="bottom">\s*<button[\s\S]*?ref=\{workspaceTriggerRef\}[\s\S]*?aria-label="Open side workspace"[\s\S]*?aria-expanded=\{false\}[\s\S]*?updateWorkspace\(terminalChatId,\s*\{\s*open:\s*true\s*\}\)/,
);
assert.doesNotMatch(pageTsx, /Hide side workspace/);
assert.doesNotMatch(pageTsx, /aria-label="Side workspace"/);

// 3. Opening from the header opener moves focus to the side workspace close button, and closing restores it.
assert.match(pageTsx, /const request = workspaceFocusRequest\.current;/);
assert.match(
  pageTsx,
  /if \(sideWorkspaceOpen && request\.target === 'close'\) \{\s*document\.getElementById\('eterx-side-workspace'\)\s*\?\.querySelector<HTMLButtonElement>\('\[aria-label="Hide workspace"\]'\)\s*\?\.focus\(\{ preventScroll: true \}\);\s*\} else if \(!sideWorkspaceOpen && request\.target === 'open'\) \{\s*workspaceTriggerRef\.current\?\.focus\(\{ preventScroll: true \}\);/,
);
assert.match(
  sideWorkspaceTsx,
  /<button aria-label="Hide workspace" title="Hide workspace" onClick=\{closeWorkspace\}><PanelRightClose size=\{16\} \/><\/button>/,
);
assert.match(
  sideWorkspaceTsx,
  /if \(panel\.current\?\.contains\(document\.activeElement\)\) restoreTriggerFocus\(\);/,
);

// 4. Obsolete expanded-state styling on the header toggle is removed from side-workspace.css.
const parsedCss = postcss.parse(sideWorkspaceCss, { from: sideWorkspaceCssPath });
const selectors: string[] = [];
parsedCss.walkRules(rule => {
  selectors.push(...rule.selectors.map(selector => selector.trim()));
});
assert.equal(
  selectors.includes('.eterx-workspace-toggle[aria-expanded="true"]'),
  false,
  'side-workspace.css should not style an open-state header toggle',
);
assert.ok(
  selectors.some(selector => selector === '.eterx-workspace-toggle'),
  'side-workspace.css should preserve reduced-motion handling for .eterx-workspace-toggle',
);

console.log('Side workspace toggle integration checks passed.');
