import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  focusComposerTextarea,
  hasActiveModalOverlay,
  hasExternalTextSelection,
  isProtectedFocusTarget,
  readChatComposerAutoFocusEnabled,
  shouldAutoFocusComposer,
  type ChatComposerAutoFocusVisibility,
} from '../src/lib/composer-focus';

const baseVisibility: ChatComposerAutoFocusVisibility = {
  startupReady: true,
  activeView: 'chat',
  documentVisible: true,
  isUsageOpen: false,
  isSettingsOpen: false,
  cmdPaletteOpen: false,
  feedbackOpen: false,
  isEditingChatTitle: false,
  headerSearchOpen: false,
  headerMenuOpen: false,
  chatActionMenuOpen: false,
  githubDropdownOpen: false,
  hasTopbarMenu: false,
  hasFocusQuestion: false,
  sideWorkspaceExpanded: false,
};

assert.equal(readChatComposerAutoFocusEnabled(baseVisibility), true);

const visibilityBlockers: Array<[keyof ChatComposerAutoFocusVisibility, unknown]> = [
  ['startupReady', false],
  ['activeView', 'projects'],
  ['documentVisible', false],
  ['isUsageOpen', true],
  ['isSettingsOpen', true],
  ['cmdPaletteOpen', true],
  ['feedbackOpen', true],
  ['isEditingChatTitle', true],
  ['headerSearchOpen', true],
  ['headerMenuOpen', true],
  ['chatActionMenuOpen', true],
  ['githubDropdownOpen', true],
  ['hasTopbarMenu', true],
  ['hasFocusQuestion', true],
  ['sideWorkspaceExpanded', true],
];

for (const [key, value] of visibilityBlockers) {
  assert.equal(
    readChatComposerAutoFocusEnabled({ ...baseVisibility, [key]: value }),
    false,
    `expected ${key}=${String(value)} to suppress main composer auto-focus`,
  );
}

assert.equal(
  shouldAutoFocusComposer({
    autoFocusRequest: 3,
    lastHandledRequest: 2,
    autoFocusEnabled: true,
    workspaceVisible: true,
    liveState: 'idle',
    dictationPhase: 'idle',
    hasOpenPopover: false,
  }),
  true,
);

assert.equal(
  shouldAutoFocusComposer({
    autoFocusRequest: 2,
    lastHandledRequest: 2,
    autoFocusEnabled: true,
    workspaceVisible: true,
    liveState: 'idle',
    dictationPhase: 'idle',
    hasOpenPopover: false,
  }),
  false,
);

assert.equal(
  shouldAutoFocusComposer({
    autoFocusRequest: 4,
    lastHandledRequest: 3,
    autoFocusEnabled: true,
    workspaceVisible: true,
    liveState: 'connected',
    dictationPhase: 'idle',
    hasOpenPopover: false,
  }),
  false,
);

assert.equal(
  shouldAutoFocusComposer({
    autoFocusRequest: 4,
    lastHandledRequest: 3,
    autoFocusEnabled: true,
    workspaceVisible: true,
    liveState: 'idle',
    dictationPhase: 'recording',
    hasOpenPopover: false,
  }),
  false,
);

assert.equal(
  shouldAutoFocusComposer({
    autoFocusRequest: 4,
    lastHandledRequest: 3,
    autoFocusEnabled: true,
    workspaceVisible: true,
    liveState: 'idle',
    dictationPhase: 'idle',
    hasOpenPopover: true,
  }),
  false,
);

const fakeComposer = { tagName: 'TEXTAREA' } as unknown as HTMLTextAreaElement;
const fakeSidebarButton = {
  tagName: 'BUTTON',
  isContentEditable: false,
  closest: () => null,
} as unknown as Element;
const fakeInput = { tagName: 'INPUT' } as unknown as Element;
const fakeMonacoChild = {
  tagName: 'DIV',
  isContentEditable: false,
  closest: (selector: string) => (selector.includes('.monaco-editor') ? ({} as Element) : null),
} as unknown as Element;
const fakeTerminalChild = {
  tagName: 'TEXTAREA',
  closest: () => null,
} as unknown as Element;
const fakeEditable = {
  tagName: 'DIV',
  isContentEditable: true,
  closest: () => null,
} as unknown as Element;

assert.equal(isProtectedFocusTarget(fakeSidebarButton, fakeComposer), false);
assert.equal(isProtectedFocusTarget(fakeComposer, fakeComposer), false);
assert.equal(isProtectedFocusTarget(fakeInput, fakeComposer), true);
assert.equal(isProtectedFocusTarget(fakeMonacoChild, fakeComposer), true);
assert.equal(isProtectedFocusTarget(fakeTerminalChild, fakeComposer), true);
assert.equal(isProtectedFocusTarget(fakeEditable, fakeComposer), true);

assert.equal(
  hasActiveModalOverlay({
    querySelector: () => ({} as Element),
  } as unknown as Document),
  true,
);
assert.equal(
  hasActiveModalOverlay({
    querySelector: () => null,
  } as unknown as Document),
  false,
);

const composerContainer = {
  contains: (node: Node | null) => node === ('inside' as unknown as Node),
} as unknown as Element;
assert.equal(
  hasExternalTextSelection(
    { isCollapsed: false, toString: () => 'copied text', anchorNode: 'outside' as unknown as Node },
    composerContainer,
  ),
  true,
);
assert.equal(
  hasExternalTextSelection(
    { isCollapsed: false, toString: () => 'inside draft', anchorNode: 'inside' as unknown as Node },
    composerContainer,
  ),
  false,
);
assert.equal(
  hasExternalTextSelection(
    { isCollapsed: true, toString: () => 'ignored', anchorNode: 'outside' as unknown as Node },
    composerContainer,
  ),
  false,
);

let focusedWithOptions: FocusOptions | undefined;
let selectionRange: [number, number] = [0, 0];
const focusableTextarea = {
  tagName: 'TEXTAREA',
  isConnected: true,
  disabled: false,
  readOnly: false,
  value: 'Restored draft',
  get selectionStart() {
    return selectionRange[0];
  },
  get selectionEnd() {
    return selectionRange[1];
  },
  closest: () => null,
  parentElement: composerContainer,
  ownerDocument: null,
  focus: (options?: FocusOptions) => {
    focusedWithOptions = options;
  },
  setSelectionRange: (start: number, end: number) => {
    selectionRange = [start, end];
  },
} as unknown as HTMLTextAreaElement;

const mockDoc = {
  hidden: false,
  activeElement: fakeSidebarButton,
  querySelector: () => null,
  defaultView: {
    getSelection: () => null,
  },
} as unknown as Document;

assert.equal(focusComposerTextarea(focusableTextarea, mockDoc, mockDoc.defaultView), true);
assert.deepEqual(focusedWithOptions, { preventScroll: true });
assert.deepEqual(selectionRange, ['Restored draft'.length, 'Restored draft'.length]);

// Active inert container or open dialog prevents stealing focus.
const inertTextarea = {
  ...focusableTextarea,
  closest: (selector: string) => (selector.includes('[inert]') ? ({} as Element) : null),
} as unknown as HTMLTextAreaElement;
assert.equal(focusComposerTextarea(inertTextarea, mockDoc, mockDoc.defaultView), false);

const root = process.cwd();
const sidebarSource = fs.readFileSync(path.join(root, 'src/components/layout/sidebar.tsx'), 'utf8');
assert.ok(
  sidebarSource.includes('loadChat(target.chatId, { focusComposer: false })') &&
    sidebarSource.includes('createNewChat(target.projectPath ?? undefined, { focusComposer: false })'),
  'Focus sidebar triage navigation must not pull focus away during triage',
);

const pageSource = fs.readFileSync(path.join(root, 'src/app/page.tsx'), 'utf8');
assert.ok(
  pageSource.includes('readChatComposerAutoFocusEnabled(') &&
    pageSource.includes('autoFocusRequest={composerFocusRequest}') &&
    pageSource.includes('loadChat(id, { focusComposer: false })'),
  'Main page must pass explicit auto-focus coordination props and opt out non-composer terminal/dev openings',
);

console.log('Composer auto-focus integration checks passed.');
