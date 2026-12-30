'use client';

import React, { useCallback, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, useIsPresent, useReducedMotion, type TargetAndTransition } from 'framer-motion';
import { updateVerticalScrollFades } from './scroll-fades';
import { useWorkspacePaneVisible } from './workspace-pane-visibility';
import { useAppVisibility } from '../../lib/app-visibility';

type AdaptiveMenuProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart'> & {
  preferredSide?: 'top' | 'bottom';
  portalAlign?: 'center' | 'start';
  heightLimit?: number;
  allowFlip?: boolean;
  matchAnchorWidth?: boolean;
  minPreferredSpace?: number;
  portalAnchorRef?: React.RefObject<HTMLElement | null>;
  menuRef?: React.RefObject<HTMLDivElement | null>;
  fade?: boolean;
  animateFromAnchor?: boolean;
};

const MENU_SCROLL_REGION = '[data-menu-scroll-region]';
const MIN_PREFERRED_SPACE = 144;

/** Fits menus to their pane by default. An explicit portal anchor lets a menu
 * use the viewport and escape clipping and stacking contexts in either chat. */
export function AdaptiveMenu({
  preferredSide = 'bottom', portalAlign = 'center', heightLimit = 480, allowFlip = true, matchAnchorWidth = false,
  minPreferredSpace = MIN_PREFERRED_SPACE, portalAnchorRef, menuRef, fade = false, animateFromAnchor = false, ...props
}: AdaptiveMenuProps) {
  const workspaceVisible = useWorkspacePaneVisible();
  const appVisible = useAppVisibility();
  const isPresent = useIsPresent();
  const reduceMotion = useReducedMotion();
  const anchoredMotion = animateFromAnchor && !!portalAnchorRef;
  // Keep the last on-screen placement during the exit, even if the trigger changes size.
  const trackAnchor = !anchoredMotion || isPresent;
  const ref = useRef<HTMLDivElement>(null);
  const setMenuRef = useCallback((menu: HTMLDivElement | null) => {
    ref.current = menu;
    if (menuRef) menuRef.current = menu;
  }, [menuRef]);

  useLayoutEffect(() => {
    if (!appVisible || !trackAnchor || (portalAnchorRef && !workspaceVisible)) return;
    const menu = ref.current;
    const anchor = portalAnchorRef ? portalAnchorRef.current : menu?.parentElement;
    if (!menu || !anchor) return;
    let frame = 0;
    let anchorFrame = 0;
    let lastAnchorRect: DOMRect | null = null;
    let positionObserver: IntersectionObserver | undefined;
    const moved = (rect: DOMRectReadOnly) => !lastAnchorRect ||
      rect.left !== lastAnchorRect.left || rect.top !== lastAnchorRect.top ||
      rect.width !== lastAnchorRect.width || rect.height !== lastAnchorRect.height;
    const set = (property: string, value: string) => {
      if (menu.style.getPropertyValue(property) !== value || menu.style.getPropertyPriority(property) !== 'important') {
        menu.style.setProperty(property, value, 'important');
      }
    };
    const update = () => {
      frame = 0;
      const viewport = window.visualViewport;
      const pixelRatio = (window.devicePixelRatio || 1) * (viewport?.scale || 1);
      const snapToPixel = (value: number) => Math.round(value * pixelRatio) / pixelRatio;
      let leftEdge = (viewport?.offsetLeft ?? 0) + 12;
      let topEdge = (viewport?.offsetTop ?? 0) + 12;
      let rightEdge = leftEdge + (viewport?.width ?? document.documentElement.clientWidth) - 24;
      let bottomEdge = topEdge + (viewport?.height ?? document.documentElement.clientHeight) - 24;
      const pane = portalAnchorRef ? null : anchor.closest<HTMLElement>('.eterx-conversation-pane');
      if (pane) {
        const bounds = pane.getBoundingClientRect();
        leftEdge = Math.max(leftEdge, bounds.left + 8);
        rightEdge = Math.min(rightEdge, bounds.right - 8);
        topEdge = Math.max(topEdge, bounds.top + 8);
        bottomEdge = Math.min(bottomEdge, bounds.bottom - 8);
      }
      const trigger = anchor.getBoundingClientRect();
      if (portalAnchorRef && moved(trigger) && !anchorFrame) {
        anchorFrame = requestAnimationFrame(followAnchor);
      }
      lastAnchorRect = trigger;

      let scaleX: number;
      let scaleY: number;
      let anchorDirection = 'ltr';
      if (portalAnchorRef) {
        const anchorStyle = window.getComputedStyle(anchor);
        anchorDirection = anchorStyle.direction;
        set('visibility', !anchor.isConnected || !trigger.width || !trigger.height ? 'hidden' : anchorStyle.visibility);
        set('font-family', anchorStyle.fontFamily);
        set('font-size', anchorStyle.fontSize);
        set('line-height', anchorStyle.lineHeight);
        // Fixed portals use viewport coordinates. Deriving zoom from offsetWidth
        // feeds the rounded width back into matchAnchorWidth and can make it oscillate.
        set('position', 'fixed');
        set('right', 'auto');
        set('bottom', 'auto');
        set('margin', '0px');
        set('transform', 'none');
        set('translate', anchoredMotion ? 'var(--adaptive-menu-translate, none)' : 'none');
        scaleX = scaleY = menu.currentCSSZoom || 1;
      } else {
        // Inline menus keep their existing positioned ancestor and centering transform.
        set('translate', '0px 0px');
        const initial = menu.getBoundingClientRect();
        scaleX = initial.width / menu.offsetWidth || 1;
        scaleY = initial.height / menu.offsetHeight || scaleX;
      }

      set('max-width', `${Math.max(0, rightEdge - leftEdge) / scaleX}px`);
      set('min-width', '0px');
      set('min-height', '0px');
      if (matchAnchorWidth) set('width', `${(portalAnchorRef ? snapToPixel(trigger.width) : trigger.width) / scaleX}px`);
      const above = Math.max(0, Math.min(bottomEdge, trigger.top - 8) - topEdge);
      const below = Math.max(0, bottomEdge - Math.max(topEdge, trigger.bottom + 8));
      const preferredSpace = preferredSide === 'bottom' ? below : above;
      const otherSpace = preferredSide === 'bottom' ? above : below;
      // Leave space for the menu header and a few rows. The list can grow
      // within that space without moving the menu to the opposite edge.
      const minimumSpace = Math.min(heightLimit, minPreferredSpace) * (menu.currentCSSZoom || 1);
      const side = !allowFlip || preferredSpace >= minimumSpace || preferredSpace >= otherSpace
        ? preferredSide : preferredSide === 'bottom' ? 'top' : 'bottom';
      const available = side === 'bottom' ? below : above;
      // Own both edges, not only a compensating translation over the caller's
      // old top/bottom classes. A React style update can remove !important;
      // restore it even when the numeric value did not change.
      if (!portalAnchorRef) {
        set('top', side === 'bottom' ? 'calc(100% + 8px)' : 'auto');
        set('bottom', side === 'top' ? 'calc(100% + 8px)' : 'auto');
      }
      set('max-height', `${Math.floor(Math.min(heightLimit, available / scaleY))}px`);
      const rect = menu.getBoundingClientRect();
      let desiredLeft = rect.left;
      if (portalAnchorRef) {
        if (matchAnchorWidth) desiredLeft = trigger.left;
        else if (portalAlign === 'start') desiredLeft = anchorDirection === 'rtl' ? trigger.right - rect.width : trigger.left;
        else desiredLeft = trigger.left + (trigger.width - rect.width) / 2;
      }
      const left = Math.max(leftEdge, Math.min(desiredLeft, rightEdge - rect.width));
      const desiredTop = side === 'bottom' ? trigger.bottom + 8 : trigger.top - 8 - rect.height;
      // A locked side stays attached there. Fit by scrolling, never by sliding
      // the menu above a centered New-chat composer when it grows.
      const top = allowFlip ? Math.max(topEdge, Math.min(desiredTop, bottomEdge - rect.height)) : desiredTop;
      if (portalAnchorRef) {
        set('left', `${snapToPixel(left) / scaleX}px`);
        set('top', `${snapToPixel(top) / scaleY}px`);
      } else {
        set('translate', `${(left - rect.left) / scaleX}px ${(top - rect.top) / scaleY}px`);
      }
      if (menu.dataset.side !== side) menu.dataset.side = side;
      menu.querySelectorAll<HTMLElement>(MENU_SCROLL_REGION).forEach(updateVerticalScrollFades);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const handleScroll = (event: Event) => {
      // Scrolling choices does not move the anchor. Leave their scroll offset
      // alone; only page/ancestor scrolling requires menu repositioning.
      if (event.target instanceof HTMLElement && menu.contains(event.target)) {
        if (event.target.matches(MENU_SCROLL_REGION)) updateVerticalScrollFades(event.target);
        return;
      }
      schedule();
    };
    // A portal can move with a sibling or a transformed ancestor without
    // resizing. Follow actual movement frame by frame, then let the browser
    // watch a tight rectangle around the resting trigger. A menu left open
    // should not read layout and computed styles at display refresh rate.
    const followAnchor = () => {
      anchorFrame = 0;
      const rect = anchor.getBoundingClientRect();
      if (moved(rect)) {
        if (frame) cancelAnimationFrame(frame);
        update();
        return;
      }
      positionObserver?.disconnect();
      if (!rect.width || !rect.height || typeof IntersectionObserver === 'undefined') return;
      const { clientWidth, clientHeight } = document.documentElement;
      const edges = [rect.top, clientWidth - rect.right, clientHeight - rect.bottom, rect.left];
      const observer = new IntersectionObserver(() => {
        if (positionObserver === observer && moved(anchor.getBoundingClientRect())) schedule();
      }, { rootMargin: edges.map(edge => `${-Math.floor(edge)}px`).join(' '), threshold: [0, 1] });
      positionObserver = observer;
      observer.observe(anchor);
    };
    const onMotion = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(anchor)) schedule();
    };
    const motionEvents = ['transitionstart', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel'];
    const onViewportResize = () => {
      if (portalAnchorRef && !anchorFrame) anchorFrame = requestAnimationFrame(followAnchor);
      schedule();
    };
    update();
    const resize = new ResizeObserver(schedule);
    resize.observe(menu);
    const mutations = new MutationObserver(schedule);
    mutations.observe(menu, { childList: true, subtree: true, characterData: true });
    // Watch layout changes such as composer growth, sidebar resizing, and panels.
    for (let element: HTMLElement | null = anchor; element; element = element.parentElement) {
      resize.observe(element);
      if (portalAnchorRef) mutations.observe(element, {
        attributes: true, attributeFilter: ['class', 'style', 'hidden', 'dir'], childList: true,
      });
    }
    if (portalAnchorRef) for (const type of motionEvents) document.addEventListener(type, onMotion, true);
    window.addEventListener('resize', onViewportResize);
    window.addEventListener('scroll', handleScroll, true);
    window.visualViewport?.addEventListener('resize', onViewportResize);
    window.visualViewport?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(anchorFrame);
      positionObserver?.disconnect();
      positionObserver = undefined;
      resize.disconnect();
      mutations.disconnect();
      if (portalAnchorRef) for (const type of motionEvents) document.removeEventListener(type, onMotion, true);
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('scroll', handleScroll, true);
      window.visualViewport?.removeEventListener('resize', onViewportResize);
      window.visualViewport?.removeEventListener('scroll', schedule);
    };
  }, [allowFlip, anchoredMotion, appVisible, heightLimit, matchAnchorWidth, minPreferredSpace, portalAlign, portalAnchorRef, preferredSide, trackAnchor, workspaceVisible]);

  useLayoutEffect(() => {
    if (!portalAnchorRef || !workspaceVisible || !isPresent) return;
    const menu = ref.current;
    const anchor = portalAnchorRef.current;
    if (!menu || !anchor) return;
    // Portals follow the page in DOM tab order. Enter the menu when it opens
    // from its trigger, and restore focus only if it still owns focus on exit.
    if (anchor.contains(document.activeElement)) {
      const target = menu.querySelector<HTMLElement>('[data-menu-autofocus]:not(:disabled)')
        ?? menu.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled), [tabindex="0"]');
      target?.focus({ preventScroll: true });
    }
    return () => {
      if (anchor.isConnected && !anchor.closest('[inert]') && menu.contains(document.activeElement)) {
        anchor.querySelector<HTMLElement>('button, [tabindex="0"]')?.focus({ preventScroll: true });
      }
    };
  }, [isPresent, portalAnchorRef, workspaceVisible]);

  const concealed: TargetAndTransition = anchoredMotion ? { opacity: 0, '--adaptive-menu-offset': '4px' } : { opacity: 0 };
  const visible: TargetAndTransition = anchoredMotion ? { opacity: 1, '--adaptive-menu-offset': '0px' } : { opacity: 1 };
  const menu = fade || anchoredMotion
    ? <motion.div
        {...props}
        ref={setMenuRef}
        data-adaptive-menu="true"
        inert={!isPresent || props.inert}
        aria-hidden={!isPresent || props['aria-hidden']}
        initial={anchoredMotion && reduceMotion ? false : concealed}
        animate={visible}
        exit={anchoredMotion ? { ...concealed, transition: { duration: reduceMotion ? 0 : 0.09, ease: 'easeIn' } } : concealed}
        transition={{ duration: reduceMotion ? 0 : anchoredMotion ? 0.13 : 0.15, ease: 'easeOut' }}
      />
    : <div {...props} ref={setMenuRef} data-adaptive-menu="true" />;

  if (!portalAnchorRef) return menu;
  if (!workspaceVisible || typeof document === 'undefined') return null;
  return createPortal(
    <div className="eterx-composer-shell eterx-composer-menu-portal">{menu}</div>,
    document.body,
  );
}
