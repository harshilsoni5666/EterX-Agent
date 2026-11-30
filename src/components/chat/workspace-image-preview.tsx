'use client';

import { buildFilePreviewUrl } from '../../lib/path-utils';
import { Tooltip } from '../ui/tooltip';
import { RasterImagePreview } from './raster-image-preview';

export function WorkspaceImagePreview({ path, revision = 0, label, onError }: {
  path: string; revision?: string | number; label?: string; onError?: () => void;
}) {
  return <RasterImagePreview key={`${path}:${revision}`} label={label} alt={path.split(/[\\/]/).pop() || 'Image'} onError={onError}
    source={attempt => buildFilePreviewUrl(path) + '&v=' + encodeURIComponent(revision) + '&retry=' + attempt}
    hint={(name, control) => <Tooltip text={name}>{control}</Tooltip>} />;
}
