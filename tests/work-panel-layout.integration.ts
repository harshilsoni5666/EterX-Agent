import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';
import {
  defaultLayout, isDefaultPanelLayout, moveSection, readPanelLayout, sectionLabels, syncWorkPanelOverflows, toggleSection,
} from '../src/components/chat/work-panel-layout';
import { resolveWorkPanelUsage } from '../src/components/chat/work-panel-usage';

const defaults = Object.keys(sectionLabels);
assert.deepEqual(readPanelLayout(''), defaultLayout);
assert.deepEqual(defaultLayout.hidden, ['machineLoad']);
for (const required of ['environment', 'linkedWork', 'machineLoad', 'machines']) {
  assert.ok(required in sectionLabels, `Missing Work Panel section ${required}`);
}
for (const removed of ['terminals', 'sideChats']) {
  assert.ok(!(removed in sectionLabels), `Unexpected Work Panel section ${removed}`);
}
assert.equal(isDefaultPanelLayout(defaultLayout), true);
assert.equal(isDefaultPanelLayout(toggleSection(defaultLayout, 'machineLoad')), false);
assert.equal(isDefaultPanelLayout(moveSection(defaultLayout, 'sources', 'editor', true)), false);
assert.deepEqual(readPanelLayout('{broken'), defaultLayout);
assert.deepEqual(readPanelLayout('null'), defaultLayout);

const saved = readPanelLayout(JSON.stringify({
  order: ['branch', 'branch', 'removed', 'sources'],
  hidden: ['schedule', 'schedule', 'removed'],
}));
assert.deepEqual(saved.order, ['branch', 'sources', ...defaults.filter(id => id !== 'branch' && id !== 'sources')]);
assert.deepEqual(saved.hidden, ['schedule']);

const hidden = toggleSection(saved, 'changes');
const moved = moveSection(hidden, 'sources', 'agents', true);
assert.equal(moved.order.indexOf('sources'), moved.order.indexOf('agents') + 1);
assert.deepEqual(moved.order.filter(id => id !== 'sources'), saved.order.filter(id => id !== 'sources'));
assert.deepEqual(moved.hidden, ['schedule', 'changes']);
const restored = toggleSection(moved, 'changes');
assert.deepEqual(restored.order, moved.order);
assert.deepEqual(restored.hidden, ['schedule']);
assert.deepEqual(readPanelLayout(JSON.stringify(restored)), restored);
assert.equal(moveSection(saved, 'branch', 'branch', false), saved);
assert.deepEqual(moveSection(restored, 'sources', 'environment', false), saved);
assert.deepEqual(defaultLayout.order, defaults);

// Verify batched overflow measurement for fade labels and agent titles.
function fakeNode(props: {
  scrollWidth?: number;
  clientWidth?: number;
  overflow?: string;
  clipped?: string;
  child?: ReturnType<typeof fakeNode>;
}) {
  const dataset: Record<string, string> = {};
  if (props.overflow) dataset.overflow = props.overflow;
  if (props.clipped) dataset.clipped = props.clipped;
  const styles = new Map<string, string>();
  return {
    scrollWidth: props.scrollWidth ?? 0,
    clientWidth: props.clientWidth ?? 0,
    dataset,
    style: {
      getPropertyValue: (key: string) => styles.get(key) || '',
      setProperty: (key: string, value: string) => { styles.set(key, value); },
    },
    querySelector: (selector: string) => (selector === '[data-work-agent-text]' ? props.child ?? null : null),
  };
}

const shortLabel = fakeNode({ scrollWidth: 80, clientWidth: 160, overflow: 'true' });
const longLabel = fakeNode({ scrollWidth: 240, clientWidth: 160 });
const clippedText = fakeNode({ scrollWidth: 210 });
const clippedBox = fakeNode({ clientWidth: 150, child: clippedText });
const fittingText = fakeNode({ scrollWidth: 90 });
const fittingBox = fakeNode({ clientWidth: 150, child: fittingText });

syncWorkPanelOverflows({
  querySelectorAll: ((selector: string) => {
    if (selector === '[data-work-panel-fade]') return [shortLabel, longLabel];
    if (selector === '[data-work-agent-title]') return [clippedBox, fittingBox];
    return [];
  }) as unknown as ParentNode['querySelectorAll'],
});

assert.equal(shortLabel.dataset.overflow, undefined);
assert.equal(longLabel.dataset.overflow, 'true');
assert.equal(clippedBox.dataset.clipped, 'true');
assert.equal(clippedBox.style.getPropertyValue('--work-agent-travel'), '60px');
assert.equal(clippedBox.style.getPropertyValue('--work-agent-travel-time'), '1200ms');
assert.equal(fittingBox.dataset.clipped, 'false');
assert.equal(fittingBox.style.getPropertyValue('--work-agent-travel'), '0px');

// Verify CSS contracts for top-anchored layout, invisible scrollbar, 3-task cap, and single-row fade.
const rootDir = process.cwd();
const workPanelCss = postcss.parse(fs.readFileSync(path.join(rootDir, 'src/app/work-panel.css'), 'utf8'));
const scheduledCss = postcss.parse(fs.readFileSync(path.join(rootDir, 'src/components/chat/scheduled-work.module.css'), 'utf8'));
const scheduledTsx = fs.readFileSync(path.join(rootDir, 'src/components/chat/scheduled-work.tsx'), 'utf8');

const findRule = (root: postcss.Root, selector: string) => {
  const decls: Record<string, string> = {};
  root.walkRules(rule => {
    if (rule.selectors.some(item => item.trim() === selector)) {
      rule.walkDecls(decl => { decls[decl.prop] = decl.value; });
    }
  });
  return decls;
};

const panelRule = findRule(workPanelCss, '.eterx-work-panel');
assert.equal(panelRule['inset-block-start'], '12px');
assert.equal(panelRule.translate, undefined);

const scrollRule = findRule(workPanelCss, '.eterx-work-panel-scroll');
assert.match(scrollRule['scrollbar-width'] || '', /^none/);
const webkitScrollRule = findRule(workPanelCss, '.eterx-work-panel-scroll::-webkit-scrollbar');
assert.match(webkitScrollRule.display || '', /^none/);

const fadeRule = findRule(workPanelCss, '.eterx-work-panel-label[data-overflow="true"]');
assert.equal(fadeRule['text-overflow'], 'clip');
assert.match(fadeRule['mask-image'] || '', /linear-gradient/);

const tasksScrollRule = findRule(scheduledCss, '.tasksScroll');
assert.equal(tasksScrollRule['max-block-size'], '96px');
assert.equal(findRule(scheduledCss, '.tasks')['scrollbar-width'], undefined);
assert.match(scheduledTsx, /eterx-work-panel-scroll/);
assert.match(scheduledTsx, /data-work-panel-fade/);

// Verify subscription-only usage selection and provider/account isolation.
const usageSources = {
  subscription: {
    available: true,
    status: 'connected' as const,
    activeAccountId: 'codex-1',
    accounts: [
      {
        id: 'codex-1',
        label: 'A1',
        email: null,
        status: 'connected' as const,
        usage: { status: 'completed' as const, observedAt: 1, windows: [{ id: 'c1', kind: 'session' as const, label: 'Codex 5h', usedPercent: 25 }] },
      },
      {
        id: 'codex-2',
        label: 'A2',
        email: null,
        status: 'connected' as const,
        usage: null,
      },
    ],
    authorizing: false,
    authorizingAccountId: null,
    canCancel: false,
    accountAction: null,
    models: [],
    catalogReady: true,
    catalogRevision: 1,
    refreshing: false,
    catalogError: null,
    usage: { status: 'completed' as const, observedAt: 1, windows: [{ id: 'c1', kind: 'session' as const, label: 'Codex 5h', usedPercent: 25 }] },
    planWelcomePending: false,
    error: null,
  },
  antigravity: {
    revision: '1:1',
    usageRevision: '1:1',
    supported: true,
    version: '1.5.0',
    binaryPath: '',
    cliChecked: true,
    managedCli: true,
    cliUpdateVersion: null,
    connected: true,
    activeAccountId: 'ag-1',
    accounts: [
      {
        id: 'ag-1',
        label: 'AG1',
        connected: true,
        runningTurns: 0,
        lastTurn: null,
        limits: { status: 'ready' as const, checkedAt: 1, windows: [{ id: 'ag-w', kind: 'weekly' as const, label: 'AG Weekly', usedPercent: 40 }] },
      },
    ],
    models: [],
    capabilities: { image: true, audio: false, embeddedContext: false },
    activity: null,
    activityAccountId: null,
    download: null,
    authorizationUrl: null,
    error: null,
  },
  native: {
    revision: '1:1',
    usageRevision: 1,
    providers: {
      cursor: {
        activeAccountId: 'cur-api',
        accounts: [{ id: 'cur-api', label: 'Key', connected: true, method: 'api-key' as const, runningTurns: 0, limits: [{ label: 'Ignored', usedPercent: 10, resetsAt: null }] }],
        models: [],
        version: '1.5.0',
        binaryPath: '',
        cliChecked: true,
        canInstallCli: false,
        cliUpdateVersion: null,
        activity: null,
      },
      'grok-build': {
        activeAccountId: null,
        accounts: [],
        models: [],
        version: null,
        binaryPath: '',
        cliChecked: true,
        canInstallCli: false,
        cliUpdateVersion: null,
        activity: null,
      },
      'claude-code': {
        activeAccountId: 'cc-1',
        accounts: [{ id: 'cc-1', label: 'CC1', connected: true, method: 'browser' as const, runningTurns: 0, limits: [{ label: '5-hour session', usedPercent: 60, resetsAt: null }] }],
        models: [],
        version: '1.0.0',
        binaryPath: '',
        cliChecked: true,
        canInstallCli: false,
        cliUpdateVersion: null,
        activity: null,
      },
    },
  },
};

assert.deepEqual(resolveWorkPanelUsage(undefined, usageSources), { isSubscription: false, accountId: null });
assert.deepEqual(resolveWorkPanelUsage('openai', usageSources), { isSubscription: false, accountId: null });
assert.deepEqual(resolveWorkPanelUsage('cursor', usageSources), { isSubscription: false, accountId: null });
assert.equal(resolveWorkPanelUsage('codex', usageSources).windows?.[0]?.id, 'c1');
assert.equal(resolveWorkPanelUsage('codex', {
  ...usageSources,
  subscription: { ...usageSources.subscription, activeAccountId: 'codex-2' },
}).windows, undefined);
assert.equal(resolveWorkPanelUsage('antigravity', usageSources).windows?.[0]?.id, 'ag-w');
assert.equal(resolveWorkPanelUsage('claude-code', usageSources).windows?.[0]?.kind, 'session');

const sectionsTsx = fs.readFileSync(path.join(rootDir, 'src/components/chat/work-panel-sections.tsx'), 'utf8');
const workPanelTsx = fs.readFileSync(path.join(rootDir, 'src/components/chat/work-panel.tsx'), 'utf8');
const settingsPanelTsx = fs.readFileSync(path.join(rootDir, 'src/components/layout/settings-panel.tsx'), 'utf8');
assert.match(sectionsTsx, /id !== 'usage' \|\| showUsage/);
assert.match(sectionsTsx, /WorkPanelItemsMenuItems/);
assert.match(sectionsTsx, /WorkPanelItemsControl/);
assert.match(settingsPanelTsx, /<WorkPanelItemsControl/);
assert.match(workPanelTsx, /showUsage=\{usage\.isSubscription\}/);

console.log('Work Panel layout integration checks passed.');
