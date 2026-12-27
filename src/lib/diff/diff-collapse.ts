/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

export function areAllDiffFilesCollapsed(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): boolean {
  return fileKeys.length > 0 && fileKeys.every((fileKey) => collapsedFileKeys.has(fileKey));
}

/** Expands or collapses all of `fileKeys`; every other file keeps its fold. */
export function toggleAllDiffFiles(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  const collapse = !areAllDiffFilesCollapsed(fileKeys, collapsedFileKeys);
  const next = new Set(collapsedFileKeys);
  for (const fileKey of fileKeys) {
    if (collapse) next.add(fileKey);
    else next.delete(fileKey);
  }
  return next;
}

/**
 * Keeps user-chosen folds while applying defaults to newly appearing files.
 */
export function withNewFilesFolded(
  stored: ReadonlySet<string> | undefined,
  known: ReadonlySet<string> | undefined,
  defaults: ReadonlySet<string>,
): ReadonlySet<string> {
  if (stored === undefined) return defaults;
  const added = [...defaults].filter((fileKey) => !known?.has(fileKey));
  return added.length === 0 ? stored : new Set([...stored, ...added]);
}
