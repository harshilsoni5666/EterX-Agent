'use client';

import { useEffect, useState } from 'react';
import {
  Aperture, AppWindow, Archive, AudioLines, Blocks, BookOpen, Boxes, Braces, ChartLine, CircuitBoard,
  Cloud, Compass, Cpu, Database, DraftingCompass, FileText, Film, FlaskConical, FolderTree, Globe,
  HardDrive, Layers, LayoutDashboard, Map, MapPin, Network, NotebookPen, Package, Palette,
  PanelsTopLeft, PenTool, Pipette, Route, Server, Smartphone, SquareTerminal, Table2, WavesHorizontal, Workflow, Wrench, type LucideIcon,
} from 'lucide-react';

export const workspaceGlyphs = {
  aperture: { icon: Aperture, label: 'Photo' },
  app: { icon: AppWindow, label: 'App' },
  archive: { icon: Archive, label: 'Archive' },
  audio: { icon: AudioLines, label: 'Audio' },
  blocks: { icon: Blocks, label: 'Modules' },
  book: { icon: BookOpen, label: 'Docs' },
  boxes: { icon: Boxes, label: 'Packages' },
  code: { icon: Braces, label: 'Code' },
  chart: { icon: ChartLine, label: 'Analytics' },
  circuit: { icon: CircuitBoard, label: 'Circuit' },
  cloud: { icon: Cloud, label: 'Cloud' },
  compass: { icon: Compass, label: 'Compass' },
  cpu: { icon: Cpu, label: 'Hardware' },
  database: { icon: Database, label: 'Database' },
  design: { icon: DraftingCompass, label: 'Design' },
  document: { icon: FileText, label: 'Document' },
  film: { icon: Film, label: 'Video' },
  flask: { icon: FlaskConical, label: 'Lab' },
  folders: { icon: FolderTree, label: 'Files' },
  globe: { icon: Globe, label: 'Web' },
  drive: { icon: HardDrive, label: 'Storage' },
  layers: { icon: Layers, label: 'Layers' },
  dashboard: { icon: LayoutDashboard, label: 'Dashboard' },
  map: { icon: Map, label: 'Map' },
  pin: { icon: MapPin, label: 'Location' },
  network: { icon: Network, label: 'Network' },
  notebook: { icon: NotebookPen, label: 'Notes' },
  package: { icon: Package, label: 'Package' },
  palette: { icon: Palette, label: 'Palette' },
  layout: { icon: PanelsTopLeft, label: 'Layout' },
  pen: { icon: PenTool, label: 'Vector' },
  pipette: { icon: Pipette, label: 'Color' },
  route: { icon: Route, label: 'Routes' },
  server: { icon: Server, label: 'Server' },
  phone: { icon: Smartphone, label: 'Mobile' },
  terminal: { icon: SquareTerminal, label: 'Terminal' },
  table: { icon: Table2, label: 'Tables' },
  waves: { icon: WavesHorizontal, label: 'Water' },
  workflow: { icon: Workflow, label: 'Workflow' },
  wrench: { icon: Wrench, label: 'Tools' },
} as const;

export type WorkspaceGlyph = keyof typeof workspaceGlyphs;

export function isWorkspaceGlyph(value: unknown): value is WorkspaceGlyph {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(workspaceGlyphs, value);
}

export const DEFAULT_WORKSPACE_GLYPH = 'FolderClosed';

type WorkspaceGlyphLibrary = Readonly<Record<string, LucideIcon>>;
let loadedLibrary: WorkspaceGlyphLibrary | null = null;
let libraryRequest: Promise<WorkspaceGlyphLibrary> | null = null;

function loadWorkspaceGlyphLibrary() {
  libraryRequest ??= import('lucide-react').then(({ icons }) => {
    loadedLibrary = icons;
    return icons;
  }).catch((error: unknown) => {
    libraryRequest = null;
    throw error;
  });
  return libraryRequest;
}

export function useWorkspaceGlyphLibrary() {
  const [library, setLibrary] = useState(loadedLibrary);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void loadWorkspaceGlyphLibrary().then(
      icons => { if (!cancelled) setLibrary(icons); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [attempt]);

  function retry() {
    setFailed(false);
    setAttempt(current => current + 1);
  }

  return { library, failed, retry };
}

export function labelWorkspaceGlyph(name: string) {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

export function lookupWorkspaceGlyph(library: WorkspaceGlyphLibrary | null, name?: string) {
  return name && library && Object.hasOwn(library, name) ? library[name] : undefined;
}
