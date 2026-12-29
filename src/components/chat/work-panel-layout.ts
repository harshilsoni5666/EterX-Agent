export const sectionLabels = {
  environment: 'Machine',
  sources: 'Sources',
  editor: 'Open in editor',
  actions: 'Git actions',
  changes: 'Changes',
  scripts: 'Project scripts',
  branch: 'Branch and worktree',
  repositories: 'Repositories',
  linkedWork: 'Linked PRs & issues',
  servers: 'Local servers',
  machines: 'Machines',
  plan: 'Task plan',
  schedule: 'Scheduled work',
  agents: 'Sub-agents',
  usage: 'Usage limits',
  context: 'Context window',
  machineLoad: 'Machine load',
};

export type PanelSection = keyof typeof sectionLabels;
export type PanelLayout = { order: PanelSection[]; hidden: PanelSection[] };

export const defaultHiddenSections: readonly PanelSection[] = ['machineLoad'];
const sections = Object.keys(sectionLabels) as PanelSection[];
export const defaultLayout: PanelLayout = { order: sections, hidden: [...defaultHiddenSections] };

function knownSections(value: unknown): PanelSection[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is PanelSection => sections.includes(id)))]
    : [];
}

export function readPanelLayout(raw: string): PanelLayout {
  if (!raw) return defaultLayout;
  try {
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return defaultLayout;
    const order = knownSections(saved.order);
    return {
      order: [...order, ...sections.filter(id => !order.includes(id))],
      hidden: knownSections(saved.hidden),
    };
  } catch {
    return defaultLayout;
  }
}

// Move relative to the visible target while retaining the order of absent sections.
export function moveSection(layout: PanelLayout, id: PanelSection, target: PanelSection, after: boolean): PanelLayout {
  if (id === target) return layout;
  const order = layout.order.filter(item => item !== id);
  order.splice(order.indexOf(target) + Number(after), 0, id);
  return { ...layout, order };
}

export function toggleSection(layout: PanelLayout, id: PanelSection): PanelLayout {
  const hidden = layout.hidden.includes(id) ? layout.hidden.filter(item => item !== id) : [...layout.hidden, id];
  return { ...layout, hidden };
}

export function isDefaultPanelLayout(layout: PanelLayout): boolean {
  if (layout.order.length !== defaultLayout.order.length) return false;
  for (let i = 0; i < layout.order.length; i++) {
    if (layout.order[i] !== defaultLayout.order[i]) return false;
  }
  if (layout.hidden.length !== defaultLayout.hidden.length) return false;
  return defaultLayout.hidden.every(id => layout.hidden.includes(id));
}

/**
 * Syncs overflow fade attributes across Work Panel labels and agent titles
 * in a single read-then-write pass to avoid per-row ResizeObservers.
 */
export function syncWorkPanelOverflows(container: Pick<ParentNode, 'querySelectorAll'> | null | undefined) {
  if (!container) return;
  const labels = Array.from(container.querySelectorAll<HTMLElement>('[data-work-panel-fade]'));
  const labelStates = labels.map(element => [element, element.scrollWidth > element.clientWidth + 1] as const);

  const agentBoxes = Array.from(container.querySelectorAll<HTMLElement>('[data-work-agent-title]'));
  const agentStates = agentBoxes.map(box => {
    const text = box.querySelector<HTMLElement>('[data-work-agent-text]');
    const distance = text ? Math.max(0, text.scrollWidth - box.clientWidth) : 0;
    return [box, distance, distance > 2] as const;
  });

  for (const [element, overflow] of labelStates) {
    if (overflow) {
      if (element.dataset.overflow !== 'true') element.dataset.overflow = 'true';
    } else if ('overflow' in element.dataset) {
      delete element.dataset.overflow;
    }
  }

  for (const [box, distance, clipped] of agentStates) {
    const travel = `${distance}px`;
    const travelTime = `${Math.max(360, distance * 20)}ms`;
    if (box.style.getPropertyValue('--work-agent-travel') !== travel) {
      box.style.setProperty('--work-agent-travel', travel);
    }
    if (box.style.getPropertyValue('--work-agent-travel-time') !== travelTime) {
      box.style.setProperty('--work-agent-travel-time', travelTime);
    }
    const nextClipped = clipped ? 'true' : 'false';
    if (box.dataset.clipped !== nextClipped) box.dataset.clipped = nextClipped;
  }
}
