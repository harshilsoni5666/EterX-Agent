import type { PreviewMiniPlayerGeometry } from './preview-mini-player-store';

export interface MiniPlayerObstacleRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface MiniPlayerBounds {
  width: number;
  height: number;
}

export const MINI_PLAYER_MIN_WIDTH = 280;
export const MINI_PLAYER_MIN_HEIGHT = 180;
export const MINI_PLAYER_MAX_WIDTH = 680;
export const MINI_PLAYER_MAX_HEIGHT = 520;
export const MINI_PLAYER_DEFAULT_WIDTH = 368;
export const MINI_PLAYER_DEFAULT_HEIGHT = 246;
export const MINI_PLAYER_MARGIN = 14;

/**
 * Compute default bottom-right anchor above composer dock & away from side workspace.
 */
export function computeDefaultMiniPlayerGeometry(
  container: MiniPlayerBounds,
  obstacles: MiniPlayerObstacleRect[] = [],
  preferredSize?: { width: number; height: number },
): PreviewMiniPlayerGeometry {
  const width = Math.max(
    MINI_PLAYER_MIN_WIDTH,
    Math.min(preferredSize?.width ?? MINI_PLAYER_DEFAULT_WIDTH, container.width - MINI_PLAYER_MARGIN * 2, MINI_PLAYER_MAX_WIDTH),
  );
  const height = Math.max(
    MINI_PLAYER_MIN_HEIGHT,
    Math.min(preferredSize?.height ?? MINI_PLAYER_DEFAULT_HEIGHT, container.height - MINI_PLAYER_MARGIN * 2, MINI_PLAYER_MAX_HEIGHT),
  );

  // Place above bottom composer obstacle if present
  const bottomObstacleTop = obstacles
    .filter((o) => o.bottom >= container.height - 220 && o.top > container.height * 0.45)
    .reduce((minTop, o) => Math.min(minTop, o.top), container.height - MINI_PLAYER_MARGIN);

  const rightObstacleLeft = obstacles
    .filter((o) => o.right >= container.width - 120 && o.left > container.width * 0.45 && o.top < bottomObstacleTop)
    .reduce((minLeft, o) => Math.min(minLeft, o.left), container.width - MINI_PLAYER_MARGIN);

  const x = Math.max(MINI_PLAYER_MARGIN, rightObstacleLeft - width - MINI_PLAYER_MARGIN);
  const y = Math.max(MINI_PLAYER_MARGIN, bottomObstacleTop - height - MINI_PLAYER_MARGIN);

  return clampMiniPlayerGeometry({ x, y, width, height }, container, obstacles);
}

/**
 * Clamp floating mini player within pane bounds and push away from blocking
 * composer dock / side panel rectangles.
 */
export function clampMiniPlayerGeometry(
  geo: PreviewMiniPlayerGeometry,
  container: MiniPlayerBounds,
  obstacles: MiniPlayerObstacleRect[] = [],
): PreviewMiniPlayerGeometry {
  const maxW = Math.max(MINI_PLAYER_MIN_WIDTH, Math.min(MINI_PLAYER_MAX_WIDTH, container.width - MINI_PLAYER_MARGIN * 2));
  const maxH = Math.max(MINI_PLAYER_MIN_HEIGHT, Math.min(MINI_PLAYER_MAX_HEIGHT, container.height - MINI_PLAYER_MARGIN * 2));

  const width = Math.max(MINI_PLAYER_MIN_WIDTH, Math.min(maxW, Math.round(geo.width)));
  const height = Math.max(MINI_PLAYER_MIN_HEIGHT, Math.min(maxH, Math.round(geo.height)));

  let x = Math.max(MINI_PLAYER_MARGIN, Math.min(container.width - width - MINI_PLAYER_MARGIN, Math.round(geo.x)));
  let y = Math.max(MINI_PLAYER_MARGIN, Math.min(container.height - height - MINI_PLAYER_MARGIN, Math.round(geo.y)));

  for (const obs of obstacles) {
    const overlapsX = x < obs.right && x + width > obs.left;
    const overlapsY = y < obs.bottom && y + height > obs.top;
    if (!overlapsX || !overlapsY) continue;

    // Push above obstacle (composer dock) or left of obstacle (side work panel)
    const pushUp = obs.top - MINI_PLAYER_MARGIN - height;
    const pushLeft = obs.left - MINI_PLAYER_MARGIN - width;

    const upDist = pushUp >= MINI_PLAYER_MARGIN ? y - pushUp : Number.POSITIVE_INFINITY;
    const leftDist = pushLeft >= MINI_PLAYER_MARGIN ? x - pushLeft : Number.POSITIVE_INFINITY;

    if (upDist <= leftDist && Number.isFinite(upDist)) {
      y = pushUp;
    } else if (Number.isFinite(leftDist)) {
      x = pushLeft;
    }
  }

  x = Math.max(MINI_PLAYER_MARGIN, Math.min(container.width - width - MINI_PLAYER_MARGIN, x));
  y = Math.max(MINI_PLAYER_MARGIN, Math.min(container.height - height - MINI_PLAYER_MARGIN, y));

  return { x, y, width, height };
}
