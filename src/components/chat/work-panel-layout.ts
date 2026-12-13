export const sectionLabels = {
  sources: 'Sources',
  actions: 'Git actions',
  changes: 'Changes',
  branch: 'Branch and worktree',
  servers: 'Local servers',
  plan: 'Task plan',
  schedule: 'Scheduled work',
  agents: 'Sub-agents',
  context: 'Context window',
};

export type PanelSection = keyof typeof sectionLabels;
export type PanelLayout = { order: PanelSection[]; hidden: PanelSection[] };

const sections = Object.keys(sectionLabels) as PanelSection[];
export const defaultLayout: PanelLayout = { order: sections, hidden: [] };

function knownSections(value: unknown): PanelSection[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is PanelSection => sections.includes(id)))]
    : [];
}

export function readPanelLayout(raw: string): PanelLayout {
  if (!raw) return defaultLayout;
  try {
    const saved = JSON.parse(raw);
    const order = knownSections(saved?.order);
    return {
      order: [...order, ...sections.filter(id => !order.includes(id))],
      hidden: knownSections(saved?.hidden),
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
