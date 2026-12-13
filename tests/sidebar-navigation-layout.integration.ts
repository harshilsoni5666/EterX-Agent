import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncSidebarTitleOverflows } from '../src/lib/sidebar-navigation';
import { CHAT_MENU_GAP, CHAT_MENU_INSET, CHAT_SUBMENU_WIDTH, getChatSubmenuPlacement } from '../src/lib/sidebar-pointer';

const rootDir = process.cwd();
const css = fs.readFileSync(path.join(rootDir, 'src/components/layout/sidebar-navigation.module.css'), 'utf8');
const globalsCss = fs.readFileSync(path.join(rootDir, 'src/app/globals.css'), 'utf8');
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
assert.match(css, /--chat-mask-x:\s*-76px;/);
assert.match(css, /--chat-mask-x:\s*-50px;/);
assert.match(css, /:dir\(rtl\)/);

// 5. Normal row markup renders chatContent/chatTitleWrap, omits actions during editing/select mode, and syncs overflow in normal mode.
assert.match(sidebarTsx, /className=\{sidebarStyles\.chatContent\}/);
assert.match(sidebarTsx, /className=\{sidebarStyles\.chatTitleWrap\}/);
assert.match(sidebarTsx, /!isSelectMode && editingChatRow !== rowKey && \(\s*<div className=\{sidebarStyles\.chatActions\}>/);
assert.match(sidebarTsx, /useSidebarTitleOverflowSync\(\s*chatListRef,\s*!focusMode && isOpen/);
assert.match(sidebarNavTsx, /className=\{styles\.projectActions\}/);
assert.match(sidebarNavTsx, /data-sidebar-chat-title=""\s+className=\{styles\.projectTitleText\}/);

// 6. Section open/close chevrons stay visible by default, rotate when collapsed, and favorites option is removed from chat menus.
assert.doesNotMatch(css, /\.sectionHeading:not\(:hover,\s*:focus-visible\)\s+svg/);
assert.match(css, /\.sectionHeading svg\s*\{[\s\S]*?opacity:\s*0\.72;/);
assert.match(css, /\.sectionHeading\[aria-expanded='false'\] svg\s*\{[\s\S]*?rotate:\s*-90deg;/);
assert.doesNotMatch(sidebarTsx, /Add to favorites|Remove from favorites/);
assert.doesNotMatch(sidebarTsx, /toggleFavorite/);

// 7. Enterprise sidebar proportions, aligned project chat inset, and compact Show more pill styling stay consistent.
assert.match(sidebarTsx, /const SIDEBAR_DEFAULT_WIDTH = 276;/);
assert.match(globalsCss, /--eterx-shell-sidebar-width:\s*276px;/);
assert.match(css, /\.projectChats\s*\{[\s\S]*?--sidebar-chat-inset:\s*31px;/);
assert.match(css, /\.showMore\s*\{[\s\S]*?border-radius:\s*7px;[\s\S]*?background:/);

// 8. Normal sidebar working spinner fills its 24px status container cleanly without reverting to the undersized 12px ring.
assert.match(css, /\.chatStatus\s*\{[\s\S]*?min-width:\s*24px;[\s\S]*?min-height:\s*24px;[\s\S]*?justify-content:\s*center;/);
assert.match(sidebarTsx, /<span className=\{sidebarStyles\.chatStatus\} aria-hidden="true">\s*\{isWorking \? <SidebarLoadingSpinner className="size-4" \/>/);
assert.match(sidebarTsx, /function SidebarLoadingSpinner[\s\S]*?<circle[\s\S]*?cx="8"[\s\S]*?cy="8"[\s\S]*?r="6\.5"/);

// 9. Right-click sidebar submenus (Snooze, Pause agent run / Snooze thread, Move to project, Section) open as hover side dropdowns.
{
  const rightFlyout = getChatSubmenuPlacement({ left: 120, right: 336, top: 100, width: 216 }, 180, 220, 1280, 800);
  assert.equal(rightFlyout.side, 'right');
  assert.equal(rightFlyout.left, 336 + CHAT_MENU_GAP);
  assert.equal(rightFlyout.top, 175);
  assert.equal(rightFlyout.width, CHAT_SUBMENU_WIDTH);

  const leftFlyout = getChatSubmenuPlacement({ left: 480, right: 696, top: 100, width: 216 }, 700, 220, 800, 800);
  assert.equal(leftFlyout.side, 'left');
  assert.equal(leftFlyout.left, 480 - CHAT_MENU_GAP - CHAT_SUBMENU_WIDTH);
  assert.equal(leftFlyout.top, 800 - 220 - CHAT_MENU_INSET);

  const stackedFallback = getChatSubmenuPlacement({ left: 100, right: 316, top: 90, width: 216 }, 180, 220, 420, 700);
  assert.equal(stackedFallback.side, 'stacked');
  assert.equal(stackedFallback.top, 90);
}
assert.match(sidebarTsx, /const renderSubmenuTrigger = \([\s\S]*?onPointerEnter=\{event => \{\s*if \(event\.pointerType === 'mouse' && !disabled\) openChatSubmenu\(kind, false\);/);
assert.match(sidebarTsx, /renderSubmenuTrigger\(\s*'snooze'/);
assert.match(sidebarTsx, /renderSubmenuTrigger\(\s*'run-snooze'/);
assert.match(sidebarTsx, /renderSubmenuTrigger\('project'/);
assert.match(sidebarTsx, /renderSubmenuTrigger\('section'/);
assert.doesNotMatch(sidebarTsx, /focusSnoozeSubmenu|snoozeRunId/);

console.log('Sidebar navigation layout integration checks passed.');
