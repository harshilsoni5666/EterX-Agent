import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';

const root = process.cwd();
const layoutSource = fs.readFileSync(path.join(root, 'src/app/layout.tsx'), 'utf8');
const stylesheetImports = [...layoutSource.matchAll(/import\s+['"]\.\/([^'"]+\.css)['"]/g)]
  .map(match => `src/app/${match[1]}`)
  .filter(file => fs.existsSync(path.join(root, file)));

function selectorSpecificity(selector: string): [number, number, number] {
  const normalized = selector.replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, token => {
    if (token.startsWith('::before') || token.startsWith('::after') || token.startsWith('::-')) {
      return ' TYPE ';
    }
    if (token.startsWith(':where(')) return ' ';
    if (token.startsWith(':not(') || token.startsWith(':is(') || token.startsWith(':has(')) {
      return ` ${token.slice(token.indexOf('(') + 1, -1)} `;
    }
    return ' CLASS ';
  });
  const ids = (normalized.match(/#[a-zA-Z_-][\w-]*/g) || []).length;
  const classesAndAttrs =
    (normalized.match(/\.[a-zA-Z_-][\w-]*/g) || []).length
    + (normalized.match(/\[[^\]]+\]/g) || []).length
    + (normalized.match(/\bCLASS\b/g) || []).length;
  const types =
    (normalized.match(/\bTYPE\b/g) || []).length
    + (normalized.replace(/[.#\[:*>+~(),]/g, ' ').match(/\b(body|span|div|button|svg|ul|li)\b/g) || []).length;
  return [ids, classesAndAttrs, types];
}

function compareRank(
  a: { spec: [number, number, number]; order: number },
  b: { spec: [number, number, number]; order: number },
): number {
  for (let i = 0; i < 3; i += 1) {
    if (b.spec[i] !== a.spec[i]) return b.spec[i] - a.spec[i];
  }
  return b.order - a.order;
}

type RankedDecl = {
  prop: string;
  value: string;
  important: boolean;
  selector: string;
  spec: [number, number, number];
  order: number;
};

const declsForSubject = (subjectPattern: RegExp): RankedDecl[] => {
  const out: RankedDecl[] = [];
  let order = 0;
  for (const relativeFile of stylesheetImports) {
    const parsed = postcss.parse(fs.readFileSync(path.join(root, relativeFile), 'utf8'));
    parsed.walkRules(rule => {
      if (!rule.selector || /picker|popout/.test(rule.selector)) return;
      for (const singleSelector of postcss.list.comma(rule.selector)) {
        if (/::before|::after|::-/.test(singleSelector)) continue;
        const segments = singleSelector.trim().split(/[\s>+~]+/);
        const subject = segments[segments.length - 1] || '';
        if (!subjectPattern.test(subject)) continue;
        const spec = selectorSpecificity(singleSelector);
        const currentOrder = order++;
        rule.walkDecls(decl => {
          out.push({
            prop: decl.prop,
            value: decl.value,
            important: decl.important,
            selector: singleSelector,
            spec,
            order: currentOrder,
          });
        });
      }
    });
  }
  return out;
};

const winningImportantValue = (decls: RankedDecl[], prop: string, filter?: (decl: RankedDecl) => boolean): string => {
  const matches = decls
    .filter(d => d.prop === prop && d.important && (!filter || filter(d)))
    .sort(compareRank);
  assert.ok(matches.length > 0, `expected an !important rule for ${prop}`);
  return matches[0].value;
};

const modelSelectorDecls = declsForSubject(/\.eterx-model-selector(?![\w-])/);
const baseModelSelectorFilter = (d: RankedDecl) =>
  !d.selector.includes('[data-composer-controls="hidden"]')
  || d.selector.includes(':not([data-composer-controls="hidden"])');

assert.equal(winningImportantValue(modelSelectorDecls, 'width', baseModelSelectorFilter), 'fit-content');
assert.equal(winningImportantValue(modelSelectorDecls, 'flex', baseModelSelectorFilter), '0 1 auto');
assert.equal(winningImportantValue(modelSelectorDecls, 'min-width', baseModelSelectorFilter), '0');
assert.equal(winningImportantValue(modelSelectorDecls, 'max-width', baseModelSelectorFilter), '100%');
assert.equal(
  winningImportantValue(modelSelectorDecls, 'margin-left', d => d.selector.includes('[data-rail-layout="minimal"]')),
  'auto',
);
assert.equal(
  winningImportantValue(modelSelectorDecls, 'margin-left', d => d.selector.includes(':not(:has(.eterx-context-usage-trigger))')),
  'auto',
);

const modelButtonDecls = declsForSubject(/\.eterx-model-button(?![\w-])/);
const modelButtonMatch = (d: RankedDecl) =>
  d.selector.includes('.eterx-model-button')
  && !d.selector.includes(':hover')
  && !d.selector.includes('[data-open="true"]')
  && !d.selector.includes(':focus-visible')
  && !d.selector.includes(':disabled');

assert.equal(winningImportantValue(modelButtonDecls, 'width', modelButtonMatch), 'fit-content');
assert.equal(winningImportantValue(modelButtonDecls, 'max-width', modelButtonMatch), '100%');
assert.equal(winningImportantValue(modelButtonDecls, 'min-width', modelButtonMatch), '0');
assert.equal(winningImportantValue(modelButtonDecls, 'justify-content', modelButtonMatch), 'flex-start');
assert.equal(winningImportantValue(modelButtonDecls, 'padding', modelButtonMatch), '0 7px 0 8px');

const chatInputSource = fs.readFileSync(path.join(root, 'src/components/layout/chat-input.tsx'), 'utf8');
const modelButtonClassMatch = chatInputSource.match(/className=(?:\{`(eterx-model-button[^`]+)`\}|"(eterx-model-button[^"]+)")/);
const modelButtonClassLine = modelButtonClassMatch?.[1] ?? modelButtonClassMatch?.[2] ?? '';
const modelButtonTokens = new Set(modelButtonClassLine.split(/\s+/));
assert.ok(modelButtonTokens.has('w-fit'), 'model button must size to its content');
assert.ok(modelButtonTokens.has('max-w-full'), 'model button must clamp cleanly at container edges');
assert.ok(modelButtonTokens.has('justify-start'), 'model button must not spread content across a fixed width');
assert.equal(modelButtonTokens.has('w-full'), false, 'model button must not force full container width');
assert.equal(modelButtonClassLine.includes('max-w-[160px]'), false, 'compressed model button must not cap at 160px');
assert.ok(chatInputSource.includes('modelContent.scrollLeft = 0;'), 'layout pass must reset scrollLeft when space returns');
assert.ok(
  chatInputSource.includes('composerPermissions.defaultToFullAccess'),
  'layout effect must react when permission toggle frees or uses rail space',
);

const selectModelMatch = chatInputSource.match(
  /const selectChatModelOption = useCallback\(([\s\S]*?)\n\s*\}, \[getEffectiveThinkingLevel/,
);
assert.ok(selectModelMatch?.[1], 'selectChatModelOption handler must be present in chat-input.tsx');
assert.equal(
  selectModelMatch[1].includes('setShowModelMenu(false)'),
  false,
  'selecting a model must keep the model picker open so thinking effort can be adjusted immediately',
);
assert.ok(
  chatInputSource.includes('const resolvedCapabilities = resolveModelThinkingCapabilities(target.provider, target.modelName, target.capabilities);')
    && chatInputSource.includes('resolvedCapabilities?.defaultLevel'),
  'model selection must fall back to documented default thinking level when live capabilities omit one',
);

const pickerSource = fs.readFileSync(path.join(root, 'src/components/layout/chat-model-picker.tsx'), 'utf8');
assert.ok(
  pickerSource.includes('resetKey={query}'),
  'model picker scroll pane must not reset scroll when switching selected models in search results',
);
const quickJumpBlock = pickerSource.match(/if \(jumpModifier && !event\.altKey[\s\S]*?return;\s*\}/);
const modelClickBlock = pickerSource.match(/data-model-choice[\s\S]*?onSelectModel\(model\);\s*\}\}>/);
assert.ok(quickJumpBlock?.[0] && modelClickBlock?.[0], 'model picker selection handlers must be present');
assert.equal(
  quickJumpBlock[0].includes('focusTrigger()') || modelClickBlock[0].includes('focusTrigger()'),
  false,
  'model selection and quick-jump must keep focus inside the open picker dialog',
);

console.log('Composer model rail adaptive sizing checks passed.');
