import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncSidebarTitleOverflows } from '../src/lib/sidebar-navigation';

const rootDir = process.cwd();
const css = fs.readFileSync(path.join(rootDir, 'src/components/layout/sidebar-navigation.module.css'), 'utf8');
const sidebarTsx = fs.readFileSync(path.join(rootDir, 'src/components/layout/sidebar.tsx'), 'utf8');
const sidebarNavTsx = fs.readFileSync(path.join(rootDir, 'src/components/layout/sidebar-navigation.tsx'), 'utf8');

// 1. Batched overflow synchronization sets data-overflow only when titles overflow beyond subpixel tolerance.
{
  const readOrder: string[] = [];
  const writeOrder: string[] = [];
  const makeTitle = (name: string, scrollWidth: number, clientWidth: number, initialOverflow?: string) => {
    const dataset: Record<string, string | undefined> = {};
    if (initialOverflow !== undefined) dataset.overflow = initialOverflow;
    const targetDataset = new Proxy(dataset, {
      set(obj, prop, value) {
        writeOrder.push(`${name}:set:${String(prop)}=${String(value)}`);
        obj[prop as string] = String(value);
        return true;
      },
      deleteProperty(obj, prop) {
        writeOrder.push(`${name}:del:${String(prop)}`);
        delete obj[prop as string];
        return true;
      },
    });
    return {
      get scrollWidth() {
        readOrder.push(`${name}:scrollWidth`);
        return scrollWidth;
      },
      get clientWidth() {
        readOrder.push(`${name}:clientWidth`);
        return clientWidth;
      },
      dataset: targetDataset,
    };
  };

  const shortTitle = makeTitle('short', 120, 220, 'true');
  const subpixelFitTitle = makeTitle('subpixel', 221, 220, 'true');
  const longTitle = makeTitle('long', 260, 220);

  syncSidebarTitleOverflows({
    querySelectorAll: () => [shortTitle, subpixelFitTitle, longTitle] as unknown as NodeListOf<HTMLElement>,
  });

  assert.equal(shortTitle.dataset.overflow, undefined);
  assert.equal(subpixelFitTitle.dataset.overflow, undefined);
  assert.equal(longTitle.dataset.overflow, 'true');
  assert.equal(readOrder.length, 6);
  assert.equal(writeOrder.length, 3);
}

// 2. Normal chat and project rows do not reserve layout space for hover-only trailing actions.
assert.match(css, /\.chatActions\s*\{[\s\S]*?position:\s*absolute;/);
assert.match(css, /\.projectActions\s*\{[\s\S]*?position:\s*absolute;/);
assert.doesNotMatch(css, /\.chatSlot\s*\{[\s\S]*?grid-area/);

// 3. Row hover and action reveal avoid bare :focus-within so mouse-clicked rows collapse cleanly on pointer leave.
assert.match(css, /\.chatRow:is\(:hover,\s*:focus-visible,\s*:has\(:focus-visible\),\s*\[data-menu-open='true'\]\)/);
assert.match(css, /\.projectRow:is\(:hover,\s*:has\(:focus-visible\),\s*:has\(\.rowAction\[data-state='open'\]\)\)/);
assert.doesNotMatch(css, /\.chatRow:is\(:hover,\s*:focus-within/);

// 4. Both overflowing idle titles and hover-revealed buttons use smooth fade masks, including archived single-action and RTL cases.
assert.match(css, /\.chatTitle\[data-overflow='true'\]/);
assert.match(css, /\.projectTitleText\[data-overflow='true'\]/);
assert.match(css, /\.chatRow:has\(\.chatActions\):not\(:has\(:global\(\.eterx-sidebar-chat-input\)\)\)\s+\.chatContent/);
assert.match(css, /--chat-mask-x:\s*-80px;/);
assert.match(css, /--chat-mask-x:\s*-52px;/);
assert.match(css, /:dir\(rtl\)/);

// 5. Normal row markup renders chatContent/chatTitleWrap, omits actions during editing/select mode, and syncs overflow in normal mode.
assert.match(sidebarTsx, /className=\{sidebarStyles\.chatContent\}/);
assert.match(sidebarTsx, /className=\{sidebarStyles\.chatTitleWrap\}/);
assert.match(sidebarTsx, /!isSelectMode && editingChatRow !== rowKey && \(\s*<div className=\{sidebarStyles\.chatActions\}>/);
assert.match(sidebarTsx, /useSidebarTitleOverflowSync\(\s*chatListRef,\s*!focusMode && isOpen/);
assert.match(sidebarNavTsx, /className=\{styles\.projectActions\}/);
assert.match(sidebarNavTsx, /data-sidebar-chat-title=""\s+className=\{styles\.projectTitleText\}/);

console.log('Sidebar navigation layout integration checks passed.');
