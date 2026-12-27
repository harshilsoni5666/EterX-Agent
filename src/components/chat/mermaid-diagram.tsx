'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DiagramType, MathResolver } from 'pele/lazy';
import { ChevronDown, Copy, Download, Maximize2, Minimize2, MoreHorizontal } from 'lucide-react';
import { safeCopyPngToClipboard, safeCopyTextToClipboard } from '../ui/copy-button';
import { Tooltip } from '../ui/tooltip';

type PeleModule = typeof import('pele/lazy');
type DomPurifyModule = typeof import('dompurify');
type PurifierInstance = ReturnType<DomPurifyModule['default']>;
type DiagramThemeName = 'light' | 'dark';

const MERMAID_FONT_FAMILY = '"Segoe UI", -apple-system, BlinkMacSystemFont, Arial, sans-serif';

// Mermaid configuration is global. Keep initialization and rendering together
// so concurrent replies cannot change a diagram's theme midway through work.
let mermaidRenderQueue: Promise<void> = Promise.resolve();

let peleCorePromise: Promise<PeleModule | null> | null = null;
const peleDiagramLoads = new Map<DiagramType, Promise<boolean>>();
let purifierPromise: Promise<PurifierInstance | null> | null = null;
let katexMathPromise: Promise<MathResolver | null> | null = null;

function loadPeleCore(): Promise<PeleModule | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  peleCorePromise ??= import('pele/lazy').catch(() => {
    peleCorePromise = null;
    return null;
  });
  return peleCorePromise;
}

function loadPeleDiagramType(pele: PeleModule, type: DiagramType): Promise<boolean> {
  let pending = peleDiagramLoads.get(type);
  if (!pending) {
    pending = pele.load(type).then(
      (ok) => Boolean(ok),
      () => {
        peleDiagramLoads.delete(type);
        return false;
      },
    );
    peleDiagramLoads.set(type, pending);
  }
  return pending;
}

function detectPeleDiagramType(pele: PeleModule, source: string): DiagramType | null {
  try {
    return pele.detectType(source);
  } catch {
    return null;
  }
}

function loadPurifier(): Promise<PurifierInstance | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  purifierPromise ??= import('dompurify')
    .then((mod) => mod.default(window))
    .catch(() => {
      purifierPromise = null;
      return null;
    });
  return purifierPromise;
}

// Pele has no typesetter, so $$...$$ labels go through KaTeX MathML output.
// It only loads for diagrams that contain math.
function loadMathResolver(): Promise<MathResolver | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  katexMathPromise ??= import('katex').then(
    ({ default: katex }) => {
      const cache = new Map<string, ReturnType<MathResolver>>();
      let probe: HTMLDivElement | null = null;
      return (tex, size) => {
        const key = `${size}:${tex}`;
        if (cache.has(key)) return cache.get(key);
        let markup: ReturnType<MathResolver> = null;
        try {
          if (!probe) {
            probe = document.createElement('div');
            probe.style.cssText =
              'position:absolute;left:-9999px;visibility:hidden;display:inline-block;white-space:nowrap';
            document.body.append(probe);
          }
          probe.style.fontSize = `${size}px`;
          probe.innerHTML = katex.renderToString(tex, {
            displayMode: true,
            output: 'mathml',
            throwOnError: true,
            trust: false,
            strict: 'ignore',
            maxSize: 20,
            maxExpand: 1000,
          });
          const expression = probe.querySelector('math');
          expression?.querySelector('annotation')?.remove();
          if (expression) {
            const { width, height } = expression.getBoundingClientRect();
            markup = { html: expression.outerHTML, width, height };
          }
        } catch {
          // Unsupported TeX stays readable as its source.
        }
        cache.set(key, markup);
        return markup;
      };
    },
    () => {
      katexMathPromise = null;
      return null;
    },
  );
  return katexMathPromise;
}

const KATEX_MATHML_TAGS = new Set([
  'math',
  'menclose',
  'mfrac',
  'mi',
  'mlabeledtr',
  'mn',
  'mo',
  'mover',
  'mpadded',
  'mphantom',
  'mroot',
  'mrow',
  'mspace',
  'msqrt',
  'mstyle',
  'msub',
  'msubsup',
  'msup',
  'mtable',
  'mtd',
  'mtext',
  'mtr',
  'munder',
  'munderover',
]);

const KATEX_MATHML_ATTRIBUTES = new Set([
  'accent',
  'accentunder',
  'columnalign',
  'columnlines',
  'columnspacing',
  'depth',
  'displaystyle',
  'fence',
  'largeop',
  'linebreak',
  'linethickness',
  'lspace',
  'mathbackground',
  'mathcolor',
  'mathsize',
  'mathvariant',
  'maxsize',
  'minsize',
  'notation',
  'rowlines',
  'rowspacing',
  'rspace',
  'scriptlevel',
  'separator',
  'stretchy',
  'voffset',
]);

function createSvgSanitizer(purifier: PurifierInstance, withMath: boolean): (svg: string) => Node {
  if (!withMath) {
    return (svg: string) =>
      purifier.sanitize(svg, {
        FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
        FORBID_TAGS: ['a', 'image', 'foreignObject', 'style'],
        USE_PROFILES: { svg: true, svgFilters: true },
        RETURN_DOM_FRAGMENT: true,
      }) as unknown as Node;
  }
  return (svg: string) =>
    purifier.sanitize(svg, {
      ADD_TAGS: ['foreignObject', ...KATEX_MATHML_TAGS],
      ADD_ATTR: (attribute: string, tagName: string) =>
        KATEX_MATHML_TAGS.has(tagName) && KATEX_MATHML_ATTRIBUTES.has(attribute),
      HTML_INTEGRATION_POINTS: { foreignobject: true },
      FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
      FORBID_TAGS: ['a', 'img', 'image', 'script', 'style'],
      USE_PROFILES: { svg: true, svgFilters: true, html: true },
      RETURN_DOM_FRAGMENT: true,
    } as any) as unknown as Node;
}

// Pele colors diagrams through these CSS variables, which standalone SVG/PNG exports cannot inherit.
const PELE_COLOR_VARIABLES = [
  '--pele-bg',
  '--pele-fg',
  '--pele-muted',
  '--pele-line',
  '--pele-surface',
  '--pele-surface-alt',
  '--pele-border',
  '--pele-accent',
  '--pele-critical',
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
];

type MermaidPalette = {
  background: string;
  text: string;
  mutedText: string;
  nodeFill: string;
  nodeStroke: string;
  nodeFillVariants: string[];
  nodeStrokeVariants: string[];
  clusterFill: string;
  clusterStroke: string;
  edge: string;
  labelBackground: string;
  noteFill: string;
  noteStroke: string;
};

const MERMAID_PALETTES: Record<DiagramThemeName, MermaidPalette> = {
  light: {
    background: '#FFFFFF',
    text: '#1F1F1D',
    mutedText: '#55514A',
    nodeFill: '#F6F4EF',
    nodeStroke: '#C8C1B5',
    nodeFillVariants: ['#F4F7FB', '#F7F3EA', '#F1F8F3', '#F6F0F6', '#EEF6F7', '#FAF4EE'],
    nodeStrokeVariants: ['#B9C9DA', '#D7C7A9', '#B7D0BE', '#D0BDD2', '#AECBD0', '#D8BEAA'],
    clusterFill: '#FAF9F6',
    clusterStroke: '#DDD7CE',
    edge: '#74706A',
    labelBackground: '#FFFFFF',
    noteFill: '#FFF7E8',
    noteStroke: '#DEC99D',
  },
  dark: {
    background: '#151515',
    text: '#F0EDE8',
    mutedText: '#C8C1B8',
    nodeFill: '#242321',
    nodeStroke: '#555047',
    nodeFillVariants: ['#242B32', '#2B2822', '#223028', '#2C2630', '#223033', '#302722'],
    nodeStrokeVariants: ['#526577', '#6A5A41', '#4D6655', '#66536B', '#4C6870', '#6A5547'],
    clusterFill: '#1B1A18',
    clusterStroke: '#403D37',
    edge: '#B0AAA1',
    labelBackground: '#151515',
    noteFill: '#2A251B',
    noteStroke: '#6E5A33',
  },
};

export function getCurrentTheme(): DiagramThemeName {
  if (typeof document === 'undefined') return 'light';
  const root = document.documentElement;
  const theme = root.getAttribute('data-theme');
  if (theme === 'light' || theme === 'dark') return theme;
  if (root.classList.contains('light')) return 'light';
  if (root.classList.contains('dark')) return 'dark';
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function useResolvedTheme(): DiagramThemeName {
  const [theme, setTheme] = useState<DiagramThemeName>(() => getCurrentTheme());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const syncTheme = () => setTheme(getCurrentTheme());
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => observer.disconnect();
  }, []);

  return theme;
}

const downloadTextFile = (content: string, filename: string, type: string) => {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

const downloadBlob = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

const getSvgViewBoxSize = (svg: string) => {
  const viewBoxMatch = svg.match(/\sviewBox=["']([^"']+)["']/i);
  if (viewBoxMatch) {
    const [, , width, height] = viewBoxMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map((value) => Number(value));
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  const widthMatch = svg.match(/\swidth=["'](\d+(?:\.\d+)?)/i);
  const heightMatch = svg.match(/\sheight=["'](\d+(?:\.\d+)?)/i);
  const width = widthMatch ? Number(widthMatch[1]) : 0;
  const height = heightMatch ? Number(heightMatch[1]) : 0;
  return {
    width: Number.isFinite(width) && width > 0 ? width : 720,
    height: Number.isFinite(height) && height > 0 ? height : 460,
  };
};

const getMermaidDisplayWidth = ({ width, height }: { width: number; height: number }) => {
  const safeWidth = Math.max(1, width || 720);
  const safeHeight = Math.max(1, height || 460);
  const aspect = safeWidth / safeHeight;

  if (safeWidth <= 420 && safeHeight <= 340) return Math.min(440, Math.max(280, safeWidth + 24));
  if (aspect < 0.5) return Math.min(430, Math.max(300, safeWidth * 1.08));
  if (aspect < 0.9) return Math.min(500, Math.max(340, safeWidth * 1.04));
  if (safeWidth >= 900) return 620;
  return Math.min(600, Math.max(380, safeWidth));
};

function serializePeleSvgWithTheme(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const computed = getComputedStyle(svg);
  for (const name of PELE_COLOR_VARIABLES) {
    const value = computed.getPropertyValue(name).trim();
    if (value) clone.style.setProperty(name, value);
  }
  clone.style.maxWidth = 'none';
  return new XMLSerializer().serializeToString(clone);
}

const svgToPngBlob = async (svg: string, scale = 2): Promise<Blob> => {
  const { width, height } = getSvgViewBoxSize(svg);
  const background = getCurrentTheme() === 'light' ? '#FFFFFF' : '#151515';
  const exportSvg = svg
    .replace(/<svg\b(?![^>]*\sxmlns=)/i, '<svg xmlns="http://www.w3.org/2000/svg"')
    .replace(/<svg\b([^>]*)>/i, (_match, attrs) => {
      const nextAttrs = String(attrs)
        .replace(/\swidth=["'][^"']*["']/i, '')
        .replace(/\sheight=["'][^"']*["']/i, '');
      const styleMatch = nextAttrs.match(/\sstyle=["']([^"']*)["']/i);
      const attrsWithoutStyle = nextAttrs.replace(/\sstyle=["'][^"']*["']/i, '');
      const mergedStyle = styleMatch ? `${styleMatch[1]};background:${background}` : `background:${background}`;
      return `<svg${attrsWithoutStyle} width="${Math.ceil(width)}" height="${Math.ceil(height)}" style="${mergedStyle}">`;
    });
  const svgBlob = new Blob([exportSvg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);

  try {
    const image = new Image();
    image.decoding = 'async';
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('Unable to rasterize SVG'));
    });
    image.src = url;
    await loaded;

    const rasterWidth = Math.max(1, image.naturalWidth || image.width || width || 1200);
    const rasterHeight = Math.max(1, image.naturalHeight || image.height || height || 800);
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(rasterWidth * scale);
    canvas.height = Math.ceil(rasterHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is not available');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.drawImage(image, 0, 0, rasterWidth, rasterHeight);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('PNG export failed'));
      }, 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
};

export interface MermaidDiagramProps {
  chart: string;
  renderSource?: (source: string) => React.ReactNode;
}

export const MermaidDiagram = ({ chart, renderSource }: MermaidDiagramProps) => {
  const theme = useResolvedTheme();
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const chartId = useMemo(() => `eterx-mermaid-${reactId || Math.random().toString(36).slice(2)}`, [reactId]);
  const [renderMode, setRenderMode] = useState<'loading' | 'pele' | 'mermaid' | 'error'>('loading');
  const [mermaidSvg, setMermaidSvg] = useState('');
  const [popoutSvg, setPopoutSvg] = useState('');
  const [error, setError] = useState('');
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [actionStatus, setActionStatus] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewZoom, setPreviewZoom] = useState(1);
  const [svgSize, setSvgSize] = useState({ width: 460, height: 300 });
  const renderTokenRef = useRef(0);
  const errorTimerRef = useRef<number | null>(null);
  const actionTimerRef = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const peleHostRef = useRef<HTMLDivElement>(null);
  const previewPanelRef = useRef<HTMLDivElement>(null);
  const displayWidth = useMemo(() => getMermaidDisplayWidth(svgSize), [svgSize]);
  const renderedChart = chart;
  const hasDiagram = renderMode === 'pele' || (renderMode === 'mermaid' && Boolean(mermaidSvg));

  // Re-run Mermaid fallback when theme changes; Pele updates automatically via --pele-* CSS variables.
  const mermaidThemeKey = renderMode === 'mermaid' ? theme : 'pele';

  useEffect(() => {
    let cancelled = false;
    let mountedPele: { destroy(): void } | null = null;
    const token = renderTokenRef.current + 1;
    renderTokenRef.current = token;
    if (errorTimerRef.current) {
      window.clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    setError('');
    setMermaidSvg('');
    setRenderMode('loading');
    if (peleHostRef.current) peleHostRef.current.innerHTML = '';

    const runMermaidFallback = () => {
      const renderFallback = async () => {
        try {
          if (cancelled || renderTokenRef.current !== token) return;
          const mermaidModule = await import('mermaid');
          if (cancelled || renderTokenRef.current !== token) return;
          const mermaid = mermaidModule.default;
          const palette = MERMAID_PALETTES[theme];
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'base',
            fontFamily: MERMAID_FONT_FAMILY,
            flowchart: {
              curve: 'basis',
              htmlLabels: false,
              nodeSpacing: 26,
              rankSpacing: 38,
              padding: 10,
            },
            sequence: {
              showSequenceNumbers: false,
              mirrorActors: false,
              actorMargin: 36,
              boxMargin: 8,
              messageMargin: 26,
              diagramMarginX: 16,
              diagramMarginY: 16,
            },
            themeVariables: {
              background: palette.background,
              primaryColor: palette.nodeFill,
              primaryTextColor: palette.text,
              primaryBorderColor: palette.nodeStroke,
              mainBkg: palette.nodeFill,
              nodeBorder: palette.nodeStroke,
              nodeTextColor: palette.text,
              textColor: palette.text,
              titleColor: palette.text,
              labelTextColor: palette.text,
              lineColor: palette.edge,
              defaultLinkColor: palette.edge,
              edgeLabelBackground: palette.labelBackground,
              secondaryColor: palette.nodeFillVariants[1],
              tertiaryColor: palette.clusterFill,
              clusterBkg: palette.clusterFill,
              clusterBorder: palette.clusterStroke,
              actorBkg: palette.nodeFill,
              actorBorder: palette.nodeStroke,
              actorTextColor: palette.text,
              signalColor: palette.edge,
              signalTextColor: palette.text,
              noteBkgColor: palette.noteFill,
              noteBorderColor: palette.noteStroke,
              noteTextColor: palette.text,
              fontSize: '14px',
              fontFamily: MERMAID_FONT_FAMILY,
            },
          });

          await mermaid.parse(chart);
          const result = await mermaid.render(`${chartId}-${theme}-${token}`, chart);
          if (!cancelled && renderTokenRef.current === token) {
            setMermaidSvg(result.svg);
            setSvgSize(getSvgViewBoxSize(result.svg));
            setRenderMode('mermaid');
          }
        } catch (err: any) {
          if (!cancelled && renderTokenRef.current === token) {
            setMermaidSvg('');
            const message = String(err?.message || err || 'Unable to render Mermaid diagram');
            errorTimerRef.current = window.setTimeout(() => {
              if (!cancelled && renderTokenRef.current === token) {
                setError(message);
                setRenderMode('error');
              }
            }, 900);
          }
        }
      };

      mermaidRenderQueue = mermaidRenderQueue.then(renderFallback, renderFallback);
    };

    const renderWithPeleFirst = async () => {
      const trimmed = chart.trim();
      const pele = await loadPeleCore();
      if (cancelled || renderTokenRef.current !== token) return;
      if (!pele) {
        runMermaidFallback();
        return;
      }
      const type = detectPeleDiagramType(pele, trimmed);
      if (!type) {
        runMermaidFallback();
        return;
      }
      const [loaded, purifier, math] = await Promise.all([
        loadPeleDiagramType(pele, type),
        loadPurifier(),
        trimmed.includes('$$') ? loadMathResolver() : Promise.resolve(null),
      ]);
      if (cancelled || renderTokenRef.current !== token) return;
      if (!loaded || !purifier || !peleHostRef.current) {
        runMermaidFallback();
        return;
      }

      let fellBack = false;
      const triggerFallback = () => {
        if (fellBack || cancelled || renderTokenRef.current !== token) return;
        fellBack = true;
        mountedPele?.destroy();
        mountedPele = null;
        if (peleHostRef.current) peleHostRef.current.innerHTML = '';
        runMermaidFallback();
      };

      try {
        mountedPele = pele.mount(peleHostRef.current, trimmed, {
          links: false,
          images: false,
          zoom: false,
          autoDirection: false,
          sanitize: createSvgSanitizer(purifier, Boolean(math)),
          ...(math ? { math } : {}),
          onRender: () => {
            if (cancelled || renderTokenRef.current !== token || fellBack) return;
            const svgEl = peleHostRef.current?.querySelector('svg');
            if (!svgEl) {
              triggerFallback();
              return;
            }
            const raw = svgEl.outerHTML;
            const viewBox = getSvgViewBoxSize(raw);
            setSvgSize(viewBox);
            setError('');
            setRenderMode('pele');
          },
          onError: () => {
            triggerFallback();
          },
        });
      } catch {
        triggerFallback();
      }
    };

    void renderWithPeleFirst();

    return () => {
      cancelled = true;
      mountedPele?.destroy();
      mountedPele = null;
      if (errorTimerRef.current) {
        window.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
    };
  }, [chart, chartId, mermaidThemeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!menuOpen) return;
    const closeMenu = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', closeMenu);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('mousedown', closeMenu);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!previewOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    previewPanelRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPreviewOpen(false);
      } else if (event.key === 'Tab') {
        const controls = previewPanelRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], [tabindex="0"]',
        );
        if (!controls?.length) {
          event.preventDefault();
          return;
        }
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === previewPanelRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === previewPanelRef.current)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', closeOnEscape);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [previewOpen]);

  const flashStatus = (message: string) => {
    setActionStatus(message);
    if (actionTimerRef.current) window.clearTimeout(actionTimerRef.current);
    actionTimerRef.current = window.setTimeout(() => setActionStatus(''), 1800);
  };

  useEffect(() => () => {
    if (actionTimerRef.current) window.clearTimeout(actionTimerRef.current);
  }, []);

  const getExportableSvg = (): string => {
    if (renderMode === 'pele') {
      const svgEl = peleHostRef.current?.querySelector('svg');
      return svgEl ? serializePeleSvgWithTheme(svgEl) : '';
    }
    return mermaidSvg;
  };

  const openPopout = () => {
    const exported = getExportableSvg();
    if (!exported) return;
    setPopoutSvg(exported);
    setPreviewZoom(1);
    setPreviewOpen(true);
  };

  const copyText = async (value: string, label: string) => {
    if (!value) return;
    const ok = await safeCopyTextToClipboard(value);
    if (ok) flashStatus(label);
  };

  const copyPng = async () => {
    const exported = getExportableSvg();
    if (!exported) return;
    const blob = await svgToPngBlob(exported);
    if (await safeCopyPngToClipboard(blob)) {
      flashStatus('Copied PNG');
      return;
    }
    downloadBlob(blob, 'eterx-diagram.png');
    flashStatus('Downloaded PNG');
  };

  const downloadPng = async () => {
    const exported = getExportableSvg();
    if (!exported) return;
    const blob = await svgToPngBlob(exported);
    downloadBlob(blob, 'eterx-diagram.png');
    flashStatus('Downloaded PNG');
  };

  const runAction = async (action: () => void | Promise<void>) => {
    try {
      await action();
    } catch (err: any) {
      flashStatus(String(err?.message || 'Action failed'));
    } finally {
      setMenuOpen(false);
    }
  };

  const canvasStyle = {
    '--eterx-mermaid-display-width': `${displayWidth}px`,
    '--eterx-mermaid-intrinsic-width': `${Math.max(1, svgSize.width)}px`,
  } as React.CSSProperties;

  return (
    <div
      className={`eterx-mermaid-card pele group/mermaid relative my-3.5 mx-auto max-w-full overflow-visible ${expanded ? 'eterx-mermaid-expanded' : ''}`}
      style={canvasStyle}
      data-diagram-engine={renderMode === 'pele' ? 'pele' : renderMode === 'mermaid' ? 'mermaid' : undefined}
      data-diagram-shape={svgSize.height > svgSize.width * 1.4 ? 'tall' : svgSize.width > svgSize.height * 1.7 ? 'wide' : 'balanced'}
    >
      <div
        ref={menuRef}
        data-thread-find-ignore="true"
        className="eterx-mermaid-toolbar absolute right-1 top-1 z-30 flex items-center gap-1 opacity-80 transition-opacity duration-200 group-hover/mermaid:opacity-100 focus-within:opacity-100"
      >
        <Tooltip text="Open large view" side="bottom">
          <button
            type="button"
            className="eterx-mermaid-trigger"
            aria-label="Open large diagram view"
            disabled={!hasDiagram}
            onClick={openPopout}
          >
            <Maximize2 className="h-4 w-4" />
          </button>
        </Tooltip>
        <button
          type="button"
          className="eterx-mermaid-trigger"
          aria-label="Diagram actions"
          aria-expanded={menuOpen}
          title="Diagram actions"
          onClick={() => setMenuOpen((value) => !value)}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
        {menuOpen && (
          <div className="eterx-mermaid-menu absolute right-0 top-10 z-40 w-[230px] overflow-hidden rounded-2xl border border-white/[0.09] bg-[#191817]/96 p-1.5 shadow-none backdrop-blur-xl">
            <button type="button" className="eterx-mermaid-menu-item" disabled={!hasDiagram} onClick={() => runAction(copyPng)}>
              <Copy className="h-4 w-4" />
              <span>Copy image</span>
            </button>
            <button type="button" className="eterx-mermaid-menu-item" onClick={() => runAction(() => copyText(renderedChart, 'Copied code'))}>
              <Copy className="h-4 w-4" />
              <span>Copy Mermaid code</span>
            </button>
            <button type="button" className="eterx-mermaid-menu-item" disabled={!hasDiagram} onClick={() => runAction(() => copyText(getExportableSvg(), 'Copied SVG'))}>
              <Copy className="h-4 w-4" />
              <span>Copy SVG code</span>
            </button>
            <div className="eterx-mermaid-menu-separator" />
            <button type="button" className="eterx-mermaid-menu-item" disabled={!hasDiagram} onClick={() => runAction(downloadPng)}>
              <Download className="h-4 w-4" />
              <span>Download PNG</span>
            </button>
            <button
              type="button"
              className="eterx-mermaid-menu-item"
              disabled={!hasDiagram}
              onClick={() =>
                runAction(() => {
                  const exported = getExportableSvg();
                  if (!exported) return;
                  downloadTextFile(exported, 'eterx-diagram.svg', 'image/svg+xml');
                  flashStatus('Downloaded SVG');
                })
              }
            >
              <Download className="h-4 w-4" />
              <span>Download SVG</span>
            </button>
            <button
              type="button"
              className="eterx-mermaid-menu-item"
              onClick={() =>
                runAction(() => {
                  downloadTextFile(renderedChart, 'eterx-diagram.mmd', 'text/plain');
                  flashStatus('Downloaded code');
                })
              }
            >
              <Download className="h-4 w-4" />
              <span>Download .mmd</span>
            </button>
            <div className="eterx-mermaid-menu-separator" />
            <button type="button" className="eterx-mermaid-menu-item" disabled={!hasDiagram} onClick={() => runAction(openPopout)}>
              <Maximize2 className="h-4 w-4" />
              <span>Open large view</span>
            </button>
            <button type="button" className="eterx-mermaid-menu-item" onClick={() => runAction(() => setExpanded((value) => !value))}>
              {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              <span>{expanded ? 'Fit inline' : 'Expand inline'}</span>
            </button>
            <button type="button" className="eterx-mermaid-menu-item" onClick={() => runAction(() => setShowSource((value) => !value))}>
              <ChevronDown className={`h-4 w-4 transition-transform ${showSource ? 'rotate-180' : ''}`} />
              <span>{showSource ? 'Hide source' : 'Show source'}</span>
            </button>
          </div>
        )}
      </div>
      {actionStatus && (
        <div
          data-thread-find-ignore="true"
          className="eterx-mermaid-toast absolute right-2 top-12 z-20 rounded-full border border-white/[0.08] bg-[#151515]/86 px-3 py-1.5 text-[12px] font-medium text-[#B8B4AC] shadow-none backdrop-blur-md"
        >
          {actionStatus}
        </div>
      )}

      <div className="eterx-mermaid-stage">
        <div
          ref={peleHostRef}
          className="eterx-mermaid-canvas mx-auto"
          style={canvasStyle}
          role="img"
          aria-label="Rendered Mermaid diagram"
          hidden={renderMode !== 'pele'}
        />
        {renderMode === 'mermaid' && mermaidSvg ? (
          <div
            className="eterx-mermaid-canvas mx-auto"
            style={canvasStyle}
            role="img"
            aria-label="Rendered Mermaid diagram"
            dangerouslySetInnerHTML={{ __html: mermaidSvg }}
          />
        ) : renderMode === 'error' && error ? (
          <div className="eterx-mermaid-error" role="status">
            <div className="eterx-mermaid-error-title">Diagram could not be rendered</div>
            <div className="eterx-mermaid-error-message">The Mermaid source is still available for review or correction.</div>
            <button type="button" className="eterx-mermaid-error-action" onClick={() => setShowSource(true)}>
              Show source
            </button>
          </div>
        ) : renderMode === 'loading' ? (
          <div className="eterx-mermaid-skeleton" style={canvasStyle}>
            <div className="eterx-mermaid-skeleton-title" />
            <div className="eterx-mermaid-skeleton-node eterx-mermaid-skeleton-node-a" />
            <div className="eterx-mermaid-skeleton-line" />
            <div className="eterx-mermaid-skeleton-node eterx-mermaid-skeleton-node-b" />
            <div className="eterx-mermaid-skeleton-line" />
            <div className="eterx-mermaid-skeleton-node eterx-mermaid-skeleton-node-c" />
          </div>
        ) : null}
      </div>

      {showSource && renderSource && (
        <div className="eterx-mermaid-source border-t border-white/[0.07]">
          {renderSource(renderedChart)}
        </div>
      )}
      {previewOpen && typeof document !== 'undefined' && createPortal(
        <div
          data-thread-find-ignore="true"
          className="eterx-mermaid-popout"
          role="dialog"
          aria-modal="true"
          aria-label="Large diagram view"
          onClick={() => setPreviewOpen(false)}
        >
          <div ref={previewPanelRef} className="eterx-mermaid-popout-panel" tabIndex={-1} onClick={(event) => event.stopPropagation()}>
            <div className="eterx-mermaid-popout-toolbar">
              <div className="eterx-mermaid-popout-title min-w-0 flex-1 truncate">Diagram preview</div>
              <div className="eterx-mermaid-zoom-controls" aria-label="Diagram zoom controls">
                <button
                  type="button"
                  className="eterx-mermaid-popout-button"
                  disabled={previewZoom <= 1}
                  onClick={() => setPreviewZoom((value) => Math.max(1, value - 0.25))}
                >
                  Zoom out
                </button>
                <span className="eterx-mermaid-zoom-value">{Math.round(previewZoom * 100)}%</span>
                <button
                  type="button"
                  className="eterx-mermaid-popout-button"
                  disabled={previewZoom >= 2}
                  onClick={() => setPreviewZoom((value) => Math.min(2, value + 0.25))}
                >
                  Zoom in
                </button>
                <button type="button" className="eterx-mermaid-popout-button" onClick={() => setPreviewZoom(1)}>Fit</button>
              </div>
              <button type="button" className="eterx-mermaid-popout-button" onClick={() => runAction(copyPng)}>Copy image</button>
              <button type="button" className="eterx-mermaid-popout-button" onClick={() => runAction(downloadPng)}>Download PNG</button>
              <button type="button" className="eterx-mermaid-popout-close" aria-label="Close large diagram view" onClick={() => setPreviewOpen(false)}>Close</button>
            </div>
            <div className="eterx-mermaid-popout-stage eterx-scrollbar">
              <div
                className="eterx-mermaid-popout-canvas pele"
                style={{ width: `${previewZoom * 100}%`, height: `${previewZoom * 100}%` }}
                role="img"
                aria-label="Large Mermaid diagram view"
                dangerouslySetInnerHTML={{ __html: popoutSvg }}
              />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};
