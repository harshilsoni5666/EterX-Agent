'use client';

import * as Menu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronDown, GripVertical, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { defaultHiddenSections, isDefaultPanelLayout, moveSection, readPanelLayout, sectionLabels, toggleSection, type PanelLayout, type PanelSection } from './work-panel-layout';

const key = 'eterx_work_panel_layout';
const subscribe = (notify: () => void) => subscribeAppStorageKeys([key], notify);
const snapshot = () => appStorage.getItem(key) || '';
const save = (layout: PanelLayout) => appStorage.setItem(key, JSON.stringify(layout));
export const resetWorkPanelLayout = () => appStorage.removeItem(key);

export function usePanelScrollEdges<ScrollEl extends HTMLElement = HTMLDivElement, ContentEl extends HTMLElement = HTMLDivElement>(enabled = true) {
  const scrollRef = useRef<ScrollEl>(null);
  const contentRef = useRef<ContentEl>(null);
  const [edges, setEdges] = useState('none');
  const sync = useCallback(() => {
    const list = scrollRef.current;
    if (!list) return;
    const overflow = list.scrollHeight - list.clientHeight;
    setEdges(overflow <= 2 ? 'none' : list.scrollTop <= 1 ? 'start' : list.scrollTop >= overflow - 1 ? 'end' : 'middle');
  }, []);
  useLayoutEffect(() => {
    if (!enabled) { setEdges('none'); return; }
    if (!scrollRef.current || !contentRef.current) return;
    const observer = new ResizeObserver(sync);
    observer.observe(scrollRef.current);
    observer.observe(contentRef.current);
    sync();
    return () => observer.disconnect();
  }, [enabled, sync]);
  return { scrollRef, contentRef, edges, sync };
}

export function useWorkPanelLayout() {
  const raw = useSyncExternalStore(subscribe, snapshot, () => '');
  return useMemo(() => {
    const parsed = readPanelLayout(raw);
    if (!raw) return parsed;
    try {
      const saved = JSON.parse(raw);
      const savedOrder = Array.isArray(saved?.order) ? saved.order : [];
      // Treat newly introduced opt-in sections as hidden for pre-existing saved layouts
      // until the user explicitly toggles them in Customize Work Panel.
      const extraHidden = defaultHiddenSections.filter(id => !savedOrder.includes(id) && !parsed.hidden.includes(id));
      return extraHidden.length ? { ...parsed, hidden: [...parsed.hidden, ...extraHidden] } : parsed;
    } catch {
      return parsed;
    }
  }, [raw]);
}

export function visibleWorkPanelSections(
  layout: PanelLayout,
  { showUsage = true, showMachineLoad = true } = {},
) {
  return layout.order.filter(id =>
    (id !== 'usage' || showUsage)
    && (id !== 'machineLoad' || showMachineLoad)
    && (id !== 'environment' || showMachineLoad));
}

/** Menu body that shows and hides Work Panel items. Shared between right-click and Settings. */
export function WorkPanelItemsMenuItems({ layout, showUsage = true, showMachineLoad = true }: {
  layout: PanelLayout;
  showUsage?: boolean;
  showMachineLoad?: boolean;
}) {
  const items = visibleWorkPanelSections(layout, { showUsage, showMachineLoad });
  const isDefault = isDefaultPanelLayout(layout);
  return (
    <>
      <Menu.Label>Show in Work Panel</Menu.Label>
      {items.map(id => (
        <Menu.CheckboxItem key={id} checked={!layout.hidden.includes(id)}
          onSelect={event => event.preventDefault()} onCheckedChange={() => save(toggleSection(layout, id))}>
          <span><Menu.ItemIndicator><Check size={14} aria-hidden="true" /></Menu.ItemIndicator></span>
          {sectionLabels[id]}
        </Menu.CheckboxItem>
      ))}
      <Menu.Separator />
      <Menu.Item disabled={isDefault} onSelect={resetWorkPanelLayout}>
        <span><RotateCcw size={13} aria-hidden="true" /></span>
        Reset to default
      </Menu.Item>
    </>
  );
}

/** Dropdown button used in Settings -> Appearance, reusing the right-click menu items. */
export function WorkPanelItemsControl({ showUsage = true, showMachineLoad = true, triggerClassName }: {
  showUsage?: boolean;
  showMachineLoad?: boolean;
  triggerClassName?: string;
}) {
  const layout = useWorkPanelLayout();
  const items = visibleWorkPanelSections(layout, { showUsage, showMachineLoad });
  const enabled = items.filter(id => !layout.hidden.includes(id)).length;
  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <button
          type="button"
          className={triggerClassName}
          aria-label={`Work Panel items: ${enabled} of ${items.length} on`}
        >
          <span className="min-w-0 truncate">{enabled} of {items.length} on</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="eterx-work-panel-options"
          data-settings-floating="true"
          aria-label="Customize Work Panel"
          align="end"
          collisionPadding={12}
          sideOffset={6}
          style={{ zIndex: 100055, maxBlockSize: 'min(420px, var(--radix-dropdown-menu-content-available-height))' }}
          onKeyDown={event => event.stopPropagation()}
          onContextMenu={event => event.preventDefault()}
        >
          <WorkPanelItemsMenuItems layout={layout} showUsage={showUsage} showMachineLoad={showMachineLoad} />
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function WorkPanelMenu({ point, layout, showUsage = true, showMachineLoad = true, onClose }: {
  point: { x: number; y: number; anchor: HTMLElement };
  layout: PanelLayout;
  showUsage?: boolean;
  showMachineLoad?: boolean;
  onClose: () => void;
}) {
  const zoom = document.body.currentCSSZoom || 1;
  return createPortal(
    <Menu.Root open modal={false} onOpenChange={open => { if (!open) onClose(); }}>
      <Menu.Trigger tabIndex={-1} aria-hidden="true" style={{
        position: 'fixed', left: point.x / zoom, top: point.y / zoom, width: 1, height: 1, opacity: 0, pointerEvents: 'none',
      }} />
      <Menu.Content className="eterx-work-panel-options" aria-label="Customize Work Panel"
        align="start" collisionPadding={8} sideOffset={3}
        style={{ maxBlockSize: 'min(460px, var(--radix-dropdown-menu-content-available-height))' }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (document.activeElement === document.body || document.activeElement?.closest('.eterx-work-panel-options')) {
            point.anchor.focus({ preventScroll: true });
          }
        }}
        onKeyDown={event => event.stopPropagation()}
        onContextMenu={event => event.preventDefault()}>
        <WorkPanelItemsMenuItems layout={layout} showUsage={showUsage} showMachineLoad={showMachineLoad} />
      </Menu.Content>
    </Menu.Root>, document.body,
  );
}

type DropTarget = { row: HTMLElement; after: boolean };
type Drag = {
  pointerId: number;
  row: HTMLElement;
  y: number;
  frame: number;
  target?: DropTarget;
};

function clearDrag(drag: Drag) {
  cancelAnimationFrame(drag.frame);
  delete drag.row.dataset.dragging;
  if (drag.target) delete drag.target.row.dataset.drop;
}

function updateDrop(drag: Drag, viewport: HTMLElement) {
  drag.frame = 0;
  if (!drag.row.isConnected || !drag.row.parentElement) return;
  const bounds = viewport.getBoundingClientRect();
  const direction = drag.y < bounds.top + 24 ? -1 : drag.y > bounds.bottom - 24 ? 1 : 0;
  if (direction && (direction < 0 ? viewport.scrollTop > 0 : viewport.scrollTop + viewport.clientHeight < viewport.scrollHeight - 1)) {
    viewport.scrollTop += direction * 6;
    drag.frame = requestAnimationFrame(() => updateDrop(drag, viewport));
  }

  const rows = Array.from(drag.row.parentElement.querySelectorAll<HTMLElement>(':scope > [data-section]'));
  const before = rows.find(row => {
    const rect = row.getBoundingClientRect();
    return drag.y < (rect.top + rect.bottom) / 2;
  });
  const row = before ?? rows[rows.length - 1];
  const after = !before;
  if (drag.target?.row === row && drag.target.after === after) return;
  if (drag.target) delete drag.target.row.dataset.drop;
  drag.target = { row, after };
  row.dataset.drop = after ? 'after' : 'before';
}

export function WorkPanelSections({ layout, sections }: {
  layout: PanelLayout;
  sections: Record<PanelSection, ReactNode>;
}) {
  const drag = useRef<Drag | null>(null);
  const visible = layout.order.filter(id => sections[id] && !layout.hidden.includes(id));
  const cancel = useCallback(() => {
    if (drag.current) clearDrag(drag.current);
    drag.current = null;
  }, []);
  const visibleKey = visible.join(',');
  useEffect(() => {
    window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('blur', cancel); cancel(); };
  }, [cancel, visibleKey]);

  if (!visible.length) {
    return layout.hidden.length > 0
      ? <p className="eterx-work-panel-empty-hint">Sections hidden · Right-click to customize</p>
      : null;
  }
  return <>{visible.map((id, index) => (
    <div className="eterx-work-panel-item" key={id} data-section={id}>
      {visible.length > 1 && <button type="button" className="eterx-work-panel-grip"
        aria-label={'Move ' + sectionLabels[id]} title="Drag to reorder or use the up and down arrow keys"
        onKeyDown={event => {
          if (event.key === 'Escape' && drag.current) {
            event.stopPropagation();
            cancel();
            return;
          }
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          event.stopPropagation();
          const down = event.key === 'ArrowDown';
          const target = visible[index + (down ? 1 : -1)];
          if (!target || drag.current) return;
          const handle = event.currentTarget;
          save(moveSection(layout, id, target, down));
          requestAnimationFrame(() => {
            handle.focus({ preventScroll: true });
            handle.scrollIntoView({ block: 'nearest' });
          });
        }}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          const handle = event.currentTarget;
          handle.focus({ preventScroll: true });
          handle.setPointerCapture(event.pointerId);
          const row = handle.parentElement!;
          row.dataset.dragging = 'true';
          drag.current = { pointerId: event.pointerId, row, y: event.clientY, frame: 0 };
        }}
        onPointerMove={event => {
          const active = drag.current;
          if (!active || active.pointerId !== event.pointerId) return;
          active.y = event.clientY;
          if (active.frame) return;
          const viewport = active.row.closest<HTMLElement>('.eterx-work-panel-scroll')!;
          active.frame = requestAnimationFrame(() => updateDrop(active, viewport));
        }}
        onPointerUp={event => {
          const active = drag.current;
          if (!active || active.pointerId !== event.pointerId) return;
          if (active.frame) {
            cancelAnimationFrame(active.frame);
            active.y = event.clientY;
            updateDrop(active, active.row.closest<HTMLElement>('.eterx-work-panel-scroll')!);
          }
          const target = active.target;
          cancel();
          if (target) save(moveSection(layout, id, target.row.dataset.section as PanelSection, target.after));
        }}
        onPointerCancel={cancel} onLostPointerCapture={cancel}>
        <GripVertical size={12} aria-hidden="true" />
      </button>}
      {sections[id]}
    </div>
  ))}</>;
}
