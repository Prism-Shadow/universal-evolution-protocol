type TourPlacement = 'top' | 'bottom' | 'left' | 'right';

export interface TourSize {
  width: number;
  height: number;
}

export interface TourRect extends TourSize {
  left: number;
  top: number;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

export function expandSpotlightRect(
  rect: TourRect,
  viewport: TourSize,
  pad = 8,
): TourRect {
  const left = clamp(rect.left - pad, 4, Math.max(4, viewport.width - 4));
  const top = clamp(rect.top - pad, 4, Math.max(4, viewport.height - 4));
  const right = clamp(rect.left + rect.width + pad, left, Math.max(left, viewport.width - 4));
  const bottom = clamp(rect.top + rect.height + pad, top, Math.max(top, viewport.height - 4));
  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function spotlightPath(
  viewport: TourSize,
  hole: TourRect | null,
  radius = 16,
): string {
  const w = Math.max(1, viewport.width);
  const h = Math.max(1, viewport.height);
  const outer = `M 0 0 H ${w} V ${h} H 0 Z`;
  if (!hole || hole.width <= 0 || hole.height <= 0) return outer;
  const x = hole.left;
  const y = hole.top;
  const hw = hole.width;
  const hh = hole.height;
  const r = Math.max(0, Math.min(radius, hw / 2, hh / 2));
  const inner = [
    `M ${x + r} ${y}`,
    `H ${x + hw - r}`,
    `A ${r} ${r} 0 0 1 ${x + hw} ${y + r}`,
    `V ${y + hh - r}`,
    `A ${r} ${r} 0 0 1 ${x + hw - r} ${y + hh}`,
    `H ${x + r}`,
    `A ${r} ${r} 0 0 1 ${x} ${y + hh - r}`,
    `V ${y + r}`,
    `A ${r} ${r} 0 0 1 ${x + r} ${y}`,
    'Z',
  ].join(' ');
  return `${outer} ${inner}`;
}

export interface TourPopoverLayout {
  left: number;
  top: number;
  placement: TourPlacement | 'center';
  arrowOffset: number;
  maxHeight: number;
}

const PLACEMENT_ORDER: Record<TourPlacement, readonly TourPlacement[]> = {
  top: ['top', 'bottom', 'right', 'left'],
  bottom: ['bottom', 'top', 'right', 'left'],
  left: ['left', 'right', 'bottom', 'top'],
  right: ['right', 'left', 'bottom', 'top'],
};

export function computeTourPopoverLayout(
  hole: TourRect | null,
  popover: TourSize,
  viewport: TourSize,
  preferred: TourPlacement = 'bottom',
): TourPopoverLayout {
  const gap = 16;
  const margin = 12;
  const availableHeight = viewport.height - 2 * margin;
  const maxLeft = Math.max(margin, viewport.width - popover.width - margin);
  const maxTop = Math.max(margin, viewport.height - Math.min(popover.height, availableHeight) - margin);

  if (!hole || hole.width <= 0 || hole.height <= 0) {
    return {
      left: clamp((viewport.width - popover.width) / 2, margin, maxLeft),
      top: clamp((viewport.height - popover.height) / 2, margin, maxTop),
      placement: 'center',
      maxHeight: availableHeight,
      arrowOffset: popover.width / 2,
    };
  }

  const cx = hole.left + hole.width / 2;
  const cy = hole.top + hole.height / 2;

  const spaces: Record<TourPlacement, number> = {
    top: hole.top - gap - margin,
    bottom: viewport.height - (hole.top + hole.height) - gap - margin,
    left: hole.left - gap - margin,
    right: viewport.width - (hole.left + hole.width) - gap - margin,
  };

  const fits = (side: TourPlacement): boolean =>
    side === 'top' || side === 'bottom'
      ? spaces[side] >= popover.height
      : spaces[side] >= popover.width;

  const order = PLACEMENT_ORDER[preferred];
  // A short screen may have no room beside the node. Scroll the card on the
  // taller side instead of clamping it over the very control being explained.
  const chosen = order.find(fits) ?? (spaces.top > spaces.bottom ? 'top' : 'bottom');
  const vertical = chosen === 'top' || chosen === 'bottom';
  const maxHeight = vertical ? Math.max(1, spaces[chosen]) : availableHeight;
  const height = Math.min(popover.height, maxHeight);

  let left: number;
  let top: number;
  if (chosen === 'top') {
    left = clamp(cx - popover.width / 2, margin, maxLeft);
    top = clamp(hole.top - gap - height, margin, maxTop);
  } else if (chosen === 'bottom') {
    left = clamp(cx - popover.width / 2, margin, maxLeft);
    top = hole.top + hole.height + gap;
  } else if (chosen === 'left') {
    left = clamp(hole.left - gap - popover.width, margin, maxLeft);
    top = clamp(cy - height / 2, margin, maxTop);
  } else {
    left = clamp(hole.left + hole.width + gap, margin, maxLeft);
    top = clamp(cy - height / 2, margin, maxTop);
  }

  const arrowPad = 24;
  const arrowOffset =
    chosen === 'top' || chosen === 'bottom'
      ? clamp(cx - left, arrowPad, Math.max(arrowPad, popover.width - arrowPad))
      : clamp(cy - top, arrowPad, Math.max(arrowPad, height - arrowPad));

  return { left, top, placement: chosen, arrowOffset, maxHeight };
}
