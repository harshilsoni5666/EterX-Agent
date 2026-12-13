import assert from 'node:assert/strict';
import {
  defaultLayout, moveSection, readPanelLayout, sectionLabels, toggleSection,
} from '../src/components/chat/work-panel-layout';

const defaults = Object.keys(sectionLabels);
assert.deepEqual(readPanelLayout(''), defaultLayout);
assert.deepEqual(readPanelLayout('{broken'), defaultLayout);
assert.deepEqual(readPanelLayout('null'), defaultLayout);

const saved = readPanelLayout(JSON.stringify({
  order: ['branch', 'branch', 'removed', 'sources'],
  hidden: ['schedule', 'schedule', 'removed'],
}));
assert.deepEqual(saved.order, ['branch', ...defaults.filter(id => id !== 'branch')]);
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
assert.deepEqual(moveSection(restored, 'sources', 'actions', false), saved);
assert.deepEqual(defaultLayout.order, defaults);
console.log('Work Panel layout integration checks passed.');
