'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from '@pierre/diffs';
import type { CodeViewHandle, CodeViewProps } from '@pierre/diffs/react';
import { useState, type ReactNode, type Ref } from 'react';
import { fnv1a32, resolveFileDiffPath, resolveFileDiffPreviousPath } from '../../lib/diff/diff-rendering';
import {
  buildDiffReviewComment,
  restoreDiffReviewCommentRange,
} from '../../lib/diff/review-comment-context';
import {
  addReviewComment,
  nextReviewCommentId,
  removeReviewComment,
  useReviewComments,
} from '../../lib/review-comments-store';
import { DiffCommentAnnotation } from './diff-comment-annotation';
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from './styled-diff-view';

interface DiffCommentAnnotationEntry {
  id: string;
  kind: 'draft' | 'comment';
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
  imagePath?: string;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableDiffViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === 'deletions' ? 'deletions' : 'additions';
}

function appendAnnotationEntry(
  annotations: ReadonlyArray<DiffCommentLineAnnotation>,
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): DiffCommentLineAnnotation[] {
  const side = annotationSide(range);
  const index = annotations.findIndex(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (index < 0) {
    return [...annotations, { side, lineNumber: range.end, metadata: { entries: [entry] } }];
  }
  return annotations.map((annotation, idx) =>
    idx === index
      ? { ...annotation, metadata: { entries: [...annotation.metadata.entries, entry] } }
      : annotation,
  );
}

export interface AnnotatableDiffFileEntry {
  fileDiff: FileDiffMetadata;
  filePath: string;
  fileKey: string;
  fileVersion: number;
  collapsed: boolean;
}

interface AnnotatableDiffViewProps {
  owner: string;
  codeViewKey: string;
  files: ReadonlyArray<AnnotatableDiffFileEntry>;
  sectionId: string;
  sectionTitle: string;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableDiffViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>['onScroll'];
  className?: string;
  unsafeCSSExtra?: string;
  renderHeaderPrefix?: (fileDiff: FileDiffMetadata, fileKey: string, collapsed: boolean) => ReactNode;
  renderHeaderFilenameSuffix?: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode;
  onFileCollapsedChange?: (fileKey: string, collapsed: boolean) => void;
  imagePreviewPath?: (fileDiff: FileDiffMetadata) => string | null;
  renderImagePreview?: (path: string) => ReactNode;
}

export function AnnotatableDiffView({
  owner,
  codeViewKey,
  files,
  sectionId,
  sectionTitle,
  options,
  viewerRef,
  onScroll,
  className,
  unsafeCSSExtra,
  renderHeaderPrefix,
  renderHeaderFilenameSuffix,
  renderHeaderMetadata,
  onFileCollapsedChange,
  imagePreviewPath,
  renderImagePreview,
}: AnnotatableDiffViewProps) {
  const reviewComments = useReviewComments(owner);
  const [selectedLines, setSelectedLines] = useState<{ id: string; range: SelectedLineRange } | null>(
    null,
  );
  const [draft, setDraft] = useState<{
    fileKey: string;
    filePath: string;
    previousFilePath: string;
    annotation: DiffCommentLineAnnotation;
  } | null>(null);
  const [draftText, setDraftText] = useState('');

  const filesByKey = new Map(files.map((file) => [file.fileKey, file]));
  if (draft !== null && !filesByKey.has(draft.fileKey)) {
    setDraft(null);
    setDraftText('');
    setSelectedLines(null);
  }

  const normalizeKey = (value: string) => value.replace(/\\/g, '/').toLowerCase();

  const items: CodeViewDiffItem<DiffCommentAnnotationGroup>[] = files.map(
    ({ fileDiff, filePath, fileKey, fileVersion, collapsed }) => {
      const normalizedFilePath = normalizeKey(filePath);
      const persisted = reviewComments
        .filter(
          (comment) =>
            comment.sectionId === sectionId &&
            normalizeKey(comment.filePath) === normalizedFilePath,
        )
        .reduce<DiffCommentLineAnnotation[]>((annotations, comment) => {
          const range = restoreDiffReviewCommentRange(fileDiff, comment);
          if (!range) return annotations;
          return appendAnnotationEntry(annotations, range, {
            id: comment.id,
            kind: 'comment',
            range,
            rangeLabel: comment.rangeLabel,
            text: comment.text,
          });
        }, []);
      const imagePath = imagePreviewPath?.(fileDiff) ?? null;
      const annotations: DiffCommentLineAnnotation[] = [
        ...persisted,
        ...(draft?.fileKey === fileKey ? [draft.annotation] : []),
        ...(imagePath !== null
          ? [{ side: 'additions' as const, lineNumber: 0, metadata: { entries: [], imagePath } }]
          : []),
      ];
      return {
        id: fileKey,
        type: 'diff',
        fileDiff,
        annotations,
        collapsed,
        version: fnv1a32(
          `${fileVersion}:${collapsed ? '1' : '0'}:${imagePath ?? ''}:${annotations
            .flatMap((annotation) =>
              annotation.metadata.entries.map(
                (entry) => `${entry.id}:${entry.rangeLabel}:${entry.text}`,
              ),
            )
            .join(':')}`,
        ),
      };
    },
  );

  const removeEntry = (entryId: string) => {
    setSelectedLines(null);
    if (draft?.annotation.metadata.entries.some((entry) => entry.id === entryId)) {
      setDraft(null);
      setDraftText('');
    } else {
      removeReviewComment(owner, entryId);
    }
  };

  const submitEntry = (entryId: string, text: string) => {
    const entry = draft?.annotation.metadata.entries.find((candidate) => candidate.id === entryId);
    const file = draft ? filesByKey.get(draft.fileKey) : undefined;
    if (!entry || !file) return;
    const comment = buildDiffReviewComment({
      id: entry.id,
      sectionId,
      sectionTitle,
      filePath: file.filePath,
      fileDiff: file.fileDiff,
      range: entry.range,
      text,
    });
    if (comment) addReviewComment(owner, comment);
    setSelectedLines(null);
    setDraft(null);
    setDraftText('');
  };

  const beginComment = (
    range: SelectedLineRange | null,
    context: { item: CodeViewItem<DiffCommentAnnotationGroup> },
  ) => {
    if (!range || context.item.type !== 'diff') return;
    const item = context.item;
    const id = nextReviewCommentId();
    const matched = filesByKey.get(item.id);
    const filePath = matched?.filePath || resolveFileDiffPath(item.fileDiff);
    const preview = buildDiffReviewComment({
      id,
      sectionId,
      sectionTitle,
      filePath,
      fileDiff: item.fileDiff,
      range,
      text: '',
    });
    if (!preview) return;
    const selection = preview.selection ?? range;
    setDraftText('');
    setDraft({
      fileKey: item.id,
      filePath,
      previousFilePath: resolveFileDiffPreviousPath(item.fileDiff),
      annotation: {
        side: annotationSide(selection),
        lineNumber: selection.end,
        metadata: {
          entries: [{ id, kind: 'draft', range: selection, rangeLabel: preview.rangeLabel, text: '' }],
        },
      },
    });
  };

  return (
    <StyledDiffCodeView<DiffCommentAnnotationGroup>
      key={codeViewKey}
      {...(viewerRef ? { viewerRef } : {})}
      {...(onScroll ? { onScroll } : {})}
      {...(className ? { className } : {})}
      {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
      items={items}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      options={{
        ...options,
        enableGutterUtility: draft === null,
        enableLineSelection: draft === null,
        onGutterUtilityClick: (range, context) => beginComment(range, context),
        ...(onFileCollapsedChange
          ? {
              onItemCollapsedChange: (_item, nextItem) =>
                onFileCollapsedChange(nextItem.id, nextItem.collapsed === true),
            }
          : {}),
      }}
      {...(renderHeaderPrefix
        ? {
            renderHeaderPrefix: (item) =>
              item.type === 'diff'
                ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
                : null,
          }
        : {})}
      {...(renderHeaderFilenameSuffix
        ? {
            renderHeaderFilenameSuffix: (item) =>
              item.type === 'diff' ? renderHeaderFilenameSuffix(item.fileDiff) : null,
          }
        : {})}
      {...(renderHeaderMetadata
        ? {
            renderHeaderMetadata: (item) =>
              item.type === 'diff' ? renderHeaderMetadata(item.fileDiff) : null,
          }
        : {})}
      renderAnnotation={(...[annotation]) => {
        const meta = annotation.metadata;
        if (meta.imagePath !== undefined) {
          return renderImagePreview?.(meta.imagePath) ?? null;
        }
        return (
          <div className="eterx-diff-comment-stack">
            {meta.entries.map((entry) => (
              <DiffCommentAnnotation
                key={entry.id}
                kind={entry.kind}
                rangeLabel={entry.rangeLabel}
                text={entry.kind === 'draft' ? draftText : entry.text}
                onTextChange={setDraftText}
                onCancel={() => removeEntry(entry.id)}
                onComment={(text) => submitEntry(entry.id, text)}
                onDelete={() => removeEntry(entry.id)}
              />
            ))}
          </div>
        );
      }}
    />
  );
}
