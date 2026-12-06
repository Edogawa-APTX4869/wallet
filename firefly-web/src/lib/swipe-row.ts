/**
 * Pure touch-swipe gesture calculations for mobile transaction rows.
 * Right swipe (+dx) reveals Edit; Left swipe (-dx) reveals Delete.
 */
export type SwipeAction = "edit" | "delete" | null;

export interface SwipeEvaluation {
  /** Clamped horizontal offset in pixels for visual translation. */
  offsetX: number;
  /** Whether the gesture is horizontal enough to lock out vertical scroll. */
  isHorizontal: boolean;
  /** Which action is armed once past the trigger threshold. */
  armedAction: SwipeAction;
}

export const SWIPE_MAX_OFFSET = 88;
export const SWIPE_TRIGGER_THRESHOLD = 64;
export const SWIPE_LOCK_SLOP = 10;

export function computeSwipeAction(
  dx: number,
  dy: number,
  options: {
    canEdit: boolean;
    canDelete: boolean;
    maxOffset?: number;
    threshold?: number;
  },
): SwipeEvaluation {
  const maxOffset = options.maxOffset ?? SWIPE_MAX_OFFSET;
  const threshold = options.threshold ?? SWIPE_TRIGGER_THRESHOLD;

  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  // Ignore vertical scrolling or tiny taps
  if (absX < SWIPE_LOCK_SLOP || absY > absX * 0.85) {
    return { offsetX: 0, isHorizontal: false, armedAction: null };
  }

  // Right swipe (dx > 0) -> Edit
  if (dx > 0) {
    if (!options.canEdit) {
      return { offsetX: 0, isHorizontal: true, armedAction: null };
    }
    const clamped = Math.min(maxOffset, dx);
    return {
      offsetX: clamped,
      isHorizontal: true,
      armedAction: clamped >= threshold ? "edit" : null,
    };
  }

  // Left swipe (dx < 0) -> Delete
  if (!options.canDelete) {
    return { offsetX: 0, isHorizontal: true, armedAction: null };
  }
  const clamped = Math.max(-maxOffset, dx);
  return {
    offsetX: clamped,
    isHorizontal: true,
    armedAction: Math.abs(clamped) >= threshold ? "delete" : null,
  };
}
