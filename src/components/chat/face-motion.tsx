'use client';

import React, { createContext, useContext, useLayoutEffect, useRef } from 'react';

type FaceValue = number | string;
type FaceTarget = Record<string, FaceValue | FaceValue[]>;
type FaceTiming = {
  duration?: number;
  delay?: number;
  repeat?: number;
  times?: number[];
  ease?: string | readonly number[];
};
type FaceTransition = FaceTiming & { [property: string]: unknown };
type FaceAnimationProps = { animate: FaceTarget; transition?: FaceTransition };

export const FaceMotionEnabled = createContext(true);

// Keep the face's independent keyframe tracks on the browser animation
// timeline. In particular, blinking must retain its own offsets and duration
// while gaze, breathing, and highlights continue at their original pace.
const transformProperties = ['x', 'y', 'scale', 'scaleX', 'scaleY', 'rotate'];
const isTransform = (property: string) => transformProperties.includes(property);
const cssValue = (property: string, value: FaceValue): string | number => {
  switch (property) {
    case 'x': return `translateX(${typeof value === 'number' ? `${value}px` : value})`;
    case 'y': return `translateY(${typeof value === 'number' ? `${value}px` : value})`;
    case 'rotate': return `rotate(${typeof value === 'number' ? `${value}deg` : value})`;
    case 'scale': case 'scaleX': case 'scaleY': return `${property}(${value})`;
    case 'width': return typeof value === 'number' ? `${value}px` : value;
    default: return value;
  }
};
const cssEasing = (ease: FaceTiming['ease']): string => {
  if (Array.isArray(ease)) return `cubic-bezier(${ease.join(',')})`;
  switch (ease) {
    case 'easeInOut': return 'ease-in-out';
    case 'easeIn': return 'ease-in';
    case 'easeOut': return 'ease-out';
    default: return typeof ease === 'string' ? ease : 'ease-in-out';
  }
};

type Track = { animation: Animation; signature: string };

// Static values belong in the underlying style. An additive animation with
// zero duration and fill:both still participates in the effect stack.
function facePose(animate: FaceTarget, transition: FaceTransition, enabled: boolean) {
  const style: Record<string, string | number> = {};
  const targets: FaceTarget = {};
  const transforms = transformProperties.filter(key => key in animate);
  const moving = (value: FaceValue | FaceValue[]) => enabled && Array.isArray(value) && value.length > 1;
  const transformAt = (index: number) => transforms.map(key => {
    const value = animate[key];
    return cssValue(key, Array.isArray(value) ? value[index] ?? value[0] : value);
  }).join(' ');
  if (transforms.length) {
    const animated = transforms.filter(key => moving(animate[key]));
    const count = animated.length ? (animate[animated[0]] as FaceValue[]).length : 0;
    if (!count) {
      style.transform = transformAt(0);
    } else if (animated.every(key => !transition[key] && (animate[key] as FaceValue[]).length === count)) {
      // A single replacement track can be composited directly. Only group
      // transforms with identical easing, duration and keyframe offsets.
      targets.transform = Array.from({ length: count }, (_, index) => transformAt(index));
    } else {
      // Blink, scale and rotation can have independent clocks.
      style.transform = 'none';
      for (const key of transforms) targets[key] = animate[key];
    }
  }
  for (const key of Object.keys(animate)) {
    if (isTransform(key)) continue;
    const value = animate[key];
    if (moving(value)) targets[key] = value;
    else style[key] = cssValue(key, Array.isArray(value) ? value[0] : value);
  }
  return { style, targets };
}

function useFaceAnimation(animate: FaceTarget, transition: FaceTransition = {}) {
  const ref = useRef<HTMLElement | SVGSVGElement | null>(null);
  const tracks = useRef(new Map<string, Track>());
  const enabled = useContext(FaceMotionEnabled);
  const { style, targets } = facePose(animate, transition, enabled);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const current = tracks.current;
    for (const [property, track] of current) {
      if (!(property in targets)) {
        track.animation.cancel();
        current.delete(property);
      }
    }
    for (const property of Object.keys(targets)) {
      const value = targets[property];
      const override = transition[property];
      const timing: FaceTiming = typeof override === 'object' && override !== null
        ? { ...transition, ...override }
        : transition;
      const signature = JSON.stringify([value, timing]);
      const existing = current.get(property);
      // Parent renders and ambient gaze changes must not restart every blink
      // or create another set of infinite animations.
      if (existing?.signature === signature) continue;

      const values = Array.isArray(value) ? value : [value];
      const animated = values.length > 1;
      const propertyName = isTransform(property) ? 'transform' : property;
      const offsets = timing.times?.length === values.length ? timing.times : undefined;
      const easing = cssEasing(timing.ease);
      const keyframes: Keyframe[] = values.map((entry, index) => ({
        [propertyName]: cssValue(property, entry),
        ...(offsets ? { offset: offsets[index] } : {}),
        easing,
      }));
      const duration = animated ? (timing.duration ?? 0.3) * 1000 : 0;
      const delay = animated ? (timing.delay ?? 0) * 1000 : 0;
      const iterations = animated ? (timing.repeat === Infinity ? Infinity : (timing.repeat ?? 0) + 1) : 1;
      const fill: FillMode = 'both';
      const composite: CompositeOperationOrAuto = isTransform(property) ? 'add' : 'replace';
      const options: KeyframeEffectOptions = { duration, delay, iterations, fill, composite };
      if (existing) {
        const effect = existing.animation.effect as KeyframeEffect;
        effect.setKeyframes(keyframes);
        effect.updateTiming({ duration, delay, iterations, fill });
        existing.animation.currentTime = 0;
        existing.animation.play();
        existing.signature = signature;
      } else {
        current.set(property, { animation: element.animate(keyframes, options), signature });
      }
    }
  });

  useLayoutEffect(() => {
    const current = tracks.current;
    return () => {
      current.forEach(track => track.animation.cancel());
      current.clear();
    };
  }, []);

  return { ref, pose: style };
}

function FaceDiv({ animate, transition, style, ...props }: React.HTMLAttributes<HTMLDivElement> & FaceAnimationProps) {
  const { ref, pose } = useFaceAnimation(animate, transition);
  return <div {...props} ref={ref as React.Ref<HTMLDivElement>} style={{ ...style, ...pose }} />;
}

function FaceSurface({ enabled, ...props }: React.ComponentProps<typeof FaceDiv> & { enabled: boolean }) {
  return (
    <FaceMotionEnabled.Provider value={enabled}>
      <FaceDiv {...props} />
    </FaceMotionEnabled.Provider>
  );
}

function FaceSpan({ animate, transition, style, ...props }: React.HTMLAttributes<HTMLSpanElement> & FaceAnimationProps) {
  const { ref, pose } = useFaceAnimation(animate, transition);
  return <span {...props} ref={ref as React.Ref<HTMLSpanElement>} style={{ ...style, ...pose }} />;
}

function FaceSvg({ animate, transition, style, ...props }: React.SVGProps<SVGSVGElement> & FaceAnimationProps) {
  const { ref, pose } = useFaceAnimation(animate, transition);
  return <svg {...props} ref={ref as React.Ref<SVGSVGElement>} style={{ ...style, transformBox: 'fill-box', transformOrigin: '50% 50%', ...pose }} />;
}

export const FaceMotion = { surface: FaceSurface, div: FaceDiv, span: FaceSpan, svg: FaceSvg };
