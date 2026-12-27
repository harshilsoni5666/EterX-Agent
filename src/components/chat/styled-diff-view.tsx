'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import {
  CodeView,
  type CodeViewHandle,
  type CodeViewProps,
  type CodeViewReactOptions,
} from '@pierre/diffs/react';
import type { Ref } from 'react';
import { DIFF_SURFACE_THEME_UNSAFE_CSS } from '../../lib/diff/diff-rendering';
import { DiffWorkerPoolProvider } from './diff-worker-pool';

export type StyledDiffCodeViewOptions<LAnnotation = undefined> = CodeViewReactOptions<
  LAnnotation,
  undefined
>;

export type StyledDiffCodeViewProps<LAnnotation = undefined> = CodeViewProps<
  LAnnotation,
  undefined
> & {
  viewerRef?: Ref<CodeViewHandle<LAnnotation, undefined>>;
  unsafeCSSExtra?: string;
};

/**
 * Single styled adapter around `@pierre/diffs/react`'s `CodeView`.
 * Centralizes Shadow DOM palette/contrast tokens and the split-wrap layout fix.
 */
export function StyledDiffCodeView<LAnnotation = undefined>({
  viewerRef,
  options,
  unsafeCSSExtra,
  ...props
}: StyledDiffCodeViewProps<LAnnotation>) {
  const unsafeCSS = [DIFF_SURFACE_THEME_UNSAFE_CSS, options?.unsafeCSS, unsafeCSSExtra]
    .filter(Boolean)
    .join('\n');

  return (
    <DiffWorkerPoolProvider>
      <CodeView<LAnnotation, undefined>
        {...props}
        {...(viewerRef ? { ref: viewerRef } : {})}
        options={{
          ...options,
          unsafeCSS,
        }}
      />
    </DiffWorkerPoolProvider>
  );
}
