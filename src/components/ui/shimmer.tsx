// @refresh reset
import React, { useLayoutEffect, useRef } from 'react';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';

// Share observation across active labels. Nothing runs per frame in React,
// and completed labels do not keep observers or compositor hints alive.
type ShimmerEntry = {
  visible: boolean;
  cycleMs?: number;
  width?: number;
  isActivity?: boolean;
};

const shimmerLabels = new Map<HTMLElement, ShimmerEntry>();
const measuredOwners = new WeakMap<HTMLElement, HTMLElement>();
let shimmerVisibility: IntersectionObserver | null = null;
let shimmerSizes: ResizeObserver | null = null;
let stopAppVisibility: (() => void) | null = null;

const ACTIVITY_DEFAULT_DURATION_MS = 1500;

export function computeActivityShimmerMetrics(width: number): { bandPx: number; durationMs: number } {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 140;
  // Scale the highlight width to short labels so the glint glides letter by
  // letter instead of flashing the entire word, while capping wide headings.
  const bandPx = Math.round(Math.min(80, Math.max(18, safeWidth * 0.45)) * 100) / 100;
  const durationMs = Math.round(Math.min(2200, Math.max(1250, 1120 + safeWidth * 2.2)));
  return { bandPx, durationMs };
}

function getSubtreeAnimations(element: HTMLElement): Animation[] {
  return typeof element.getAnimations === 'function' ? element.getAnimations({ subtree: true }) : [];
}

function isActivityAnimationName(name: string | undefined) {
  return name === 'eterx-activity-shimmer-sweep' || name === 'eterx-activity-shimmer-counter';
}

function isTrackedShimmerAnimationName(name: string | undefined) {
  return (
    name === 'tw-shimmer' ||
    name === 'eterx-shimmer-band' ||
    name === 'eterx-shimmer-copy' ||
    isActivityAnimationName(name)
  );
}

function applyActivityShimmerWidth(element: HTMLElement, width: number) {
  if (!Number.isFinite(width) || width <= 0) return;
  const state = shimmerLabels.get(element);
  if (!state) return;
  if (state.width !== undefined && Math.abs(width - state.width) < 0.5) return;

  const prevCycleMs = state.cycleMs;
  const { bandPx, durationMs } = computeActivityShimmerMetrics(width);

  let progress: number | null = null;
  if (prevCycleMs && prevCycleMs > 0 && prevCycleMs !== durationMs) {
    for (const animation of getSubtreeAnimations(element)) {
      const name = (animation as CSSAnimation).animationName;
      if (!isActivityAnimationName(name)) continue;
      const currentTime = typeof animation.currentTime === 'number' ? animation.currentTime : null;
      if (currentTime !== null && Number.isFinite(currentTime)) {
        progress = (((currentTime % prevCycleMs) + prevCycleMs) % prevCycleMs) / prevCycleMs;
        break;
      }
    }
  }

  state.width = width;
  state.cycleMs = durationMs;
  element.style.setProperty('--activity-shimmer-width', `${Math.round(width * 100) / 100}px`);
  element.style.setProperty('--activity-shimmer-band', `${bandPx}px`);
  element.style.setProperty('--activity-shimmer-duration', `${durationMs}ms`);

  if (progress !== null) {
    // Keep mask and counter layers aligned at the same progress when duration scales.
    const nextTime = progress * durationMs;
    for (const animation of getSubtreeAnimations(element)) {
      const name = (animation as CSSAnimation).animationName;
      if (isActivityAnimationName(name)) animation.currentTime = nextTime;
    }
  }
}

function updateShimmerVisibility(element: HTMLElement) {
  const state = shimmerLabels.get(element);
  if (!state) return;
  const visible = state.visible && isAppVisible();
  element.dataset.shimmerVisible = visible ? 'true' : 'false';
  if (visible && state.cycleMs !== undefined) {
    // Resuming a label follows the current live cycle instead of replaying it.
    const phase = performance.now() % state.cycleMs;
    for (const animation of getSubtreeAnimations(element)) {
      const name = (animation as CSSAnimation).animationName;
      if (isTrackedShimmerAnimationName(name)) animation.currentTime = phase;
    }
  }
}

function resumeShimmers() { shimmerLabels.forEach((_, element) => updateShimmerVisibility(element)); }

function observeShimmer(element: HTMLElement, defaultCycleMs?: number, isActivity = false) {
  if (!shimmerLabels.size) {
    shimmerVisibility = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const state = shimmerLabels.get(target);
        if (!state) continue;
        state.visible = entry.isIntersecting;
        updateShimmerVisibility(target);
      }
    });
    shimmerSizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      for (const entry of entries) {
        const observed = entry.target as HTMLElement;
        if (entry.contentRect.width <= 0) continue;
        const target = shimmerLabels.has(observed)
          ? observed
          : measuredOwners.get(observed) ?? observed.closest<HTMLElement>('.eterx-activity-shimmer, .shimmer');
        const state = target ? shimmerLabels.get(target) : undefined;
        if (!target || !state) continue;
        if (state.isActivity) {
          applyActivityShimmerWidth(target, entry.contentRect.width);
          continue;
        }
        target.style.setProperty('--shimmer-width', `${entry.contentRect.width}px`);
        target.dataset.shimmerReady = 'true';
      }
    });
    stopAppVisibility = subscribeAppVisibility(resumeShimmers);
  }
  let cycleMs = defaultCycleMs;
  if (!isActivity && defaultCycleMs !== undefined) {
    // Follow the rendered duration, including scoped heading styles, on resume.
    const cssDuration = getComputedStyle(element).getPropertyValue('--shimmer-duration').trim();
    const cssDurationMs = Number.parseFloat(cssDuration) * (cssDuration.endsWith('ms') ? 1 : 1000);
    if (Number.isFinite(cssDurationMs) && cssDurationMs > 0) cycleMs = cssDurationMs;
  }
  shimmerLabels.set(element, { visible: !shimmerVisibility, cycleMs, isActivity });

  let measuredTarget: HTMLElement | null = null;
  if (isActivity) {
    measuredTarget = element.querySelector<HTMLElement>('.eterx-activity-shimmer-overlay') ?? element;
    measuredOwners.set(measuredTarget, element);
    const initialWidth = typeof measuredTarget.getBoundingClientRect === 'function'
      ? measuredTarget.getBoundingClientRect().width
      : 0;
    if (initialWidth > 0) applyActivityShimmerWidth(element, initialWidth);
  } else if (element.classList.contains('eterx-shimmer-composite')) {
    measuredTarget = element.querySelector<HTMLElement>('.eterx-shimmer-base') ?? element;
    measuredOwners.set(measuredTarget, element);
  }

  updateShimmerVisibility(element);
  shimmerVisibility?.observe(element);
  if (measuredTarget) shimmerSizes?.observe(measuredTarget);
  return () => {
    shimmerVisibility?.unobserve(element);
    if (measuredTarget) {
      shimmerSizes?.unobserve(measuredTarget);
      measuredOwners.delete(measuredTarget);
    }
    shimmerLabels.delete(element);
    element.removeAttribute('data-shimmer-visible');
    element.removeAttribute('data-shimmer-ready');
    if (isActivity) {
      element.style.removeProperty('--activity-shimmer-width');
      element.style.removeProperty('--activity-shimmer-band');
      element.style.removeProperty('--activity-shimmer-duration');
    }
    if (!shimmerLabels.size) {
      shimmerVisibility?.disconnect(); shimmerVisibility = null;
      shimmerSizes?.disconnect(); shimmerSizes = null;
      stopAppVisibility?.(); stopAppVisibility = null;
    }
  };
}

export function observeActivityShimmer(element: HTMLSpanElement | null) {
  if (element) return observeShimmer(element, ACTIVITY_DEFAULT_DURATION_MS, true);
}

export function ActivityShimmer({ children, className = '', active = true }: {
  children: string;
  className?: string;
  active?: boolean;
}) {
  return (
    <span
      ref={active ? observeActivityShimmer : undefined}
      className={active ? `eterx-activity-shimmer ${className}` : className}
    >
      {children}
      {active && (
        <span className="eterx-activity-shimmer-overlay" aria-hidden="true">
          <span className="eterx-activity-shimmer-mask">
            <span className="eterx-activity-shimmer-counter">
              <span className="eterx-activity-shimmer-copy">{children}</span>
            </span>
          </span>
        </span>
      )}
    </span>
  );
}

function plainShimmerText(children: React.ReactNode): string | null {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (children === null || children === undefined || typeof children === 'boolean') return '';
  if (!Array.isArray(children)) return null;
  const parts = children.map(plainShimmerText);
  return parts.some(part => part === null) ? null : parts.join('');
}

type ShimmerProps = {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  active?: boolean;
  as?: 'span' | 'div' | 'p';
  durationMs?: number;
  angle?: number;
  spread?: string;
  color?: string;
  baseColor?: string;
  textColor?: string;
  surfaceColor?: string;
  once?: boolean;
  reverse?: boolean;
};

type ShimmerStyle = React.CSSProperties & {
  '--shimmer-duration'?: string;
  '--shimmer-angle'?: string;
  '--shimmer-spread'?: string;
  '--shimmer-color'?: string;
  '--shimmer-base'?: string;
  '--shimmer-surface'?: string;
};

/**
 * Local React adaptation of the shadcn-style shimmer CSS utility.
 * Reference: https://www.shadcn-svelte.com/docs/utils/shimmer
 *
 * Call sites can override the palette and timing.
 */
export const Shimmer = React.memo(({
  children,
  className = '',
  style,
  active = true,
  as: Tag = 'span',
  durationMs,
  angle,
  spread,
  color,
  baseColor,
  textColor,
  surfaceColor,
  once = false,
  reverse = false,
}: ShimmerProps) => {
  const elementRef = useRef<HTMLElement | null>(null);
  const plainText = plainShimmerText(children);
  const composite = plainText !== null && !once;
  useLayoutEffect(() => {
    if (!active || !elementRef.current) return;
    return observeShimmer(elementRef.current, once ? undefined : Math.max(1, durationMs ?? 2400));
  }, [active, durationMs, once, composite]);
  const classes = [
    active ? 'shimmer' : '',
    active && composite ? 'eterx-shimmer-composite' : '',
    active && once ? 'shimmer-once' : '',
    active && reverse ? 'shimmer-reverse' : '',
    className,
  ].filter(Boolean).join(' ');

  const shimmerStyle: ShimmerStyle = {
    ...style,
    ...(durationMs !== undefined ? { '--shimmer-duration': `${Math.max(1, durationMs)}ms` } : {}),
    ...(angle !== undefined ? { '--shimmer-angle': `${angle}deg` } : {}),
    ...(spread ? { '--shimmer-spread': spread } : {}),
    ...(color ? { '--shimmer-color': color } : {}),
    ...(baseColor ? { '--shimmer-base': baseColor } : {}),
    ...(surfaceColor ? { '--shimmer-surface': surfaceColor } : {}),
    ...(textColor ? { color: textColor } : {}),
  };

  return <Tag ref={(element: HTMLElement | null) => { elementRef.current = element; }} className={classes} style={shimmerStyle}>
    {active && composite ? <>
      <span className="eterx-shimmer-base">{children}
        <span className="eterx-shimmer-window" aria-hidden="true">
          <span className="eterx-shimmer-band"><span className="eterx-shimmer-copy">{plainText}</span></span>
          <span className="eterx-shimmer-band eterx-shimmer-band-next"><span className="eterx-shimmer-copy">{plainText}</span></span>
        </span>
      </span>
    </> : children}
  </Tag>;
});
