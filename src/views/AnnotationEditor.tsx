// Image annotation editor. Annotations are kept as a list of operations and redrawn over the capture
// on every change, so they stay editable (select, move, resize, delete) until the image is saved.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  IconArrowUpRight,
  IconCheck,
  IconClose,
  IconCursor,
  IconDrop,
  IconEdit,
  IconExpand,
  IconRedo,
  IconSquare,
  IconText,
  IconUndo,
} from '@dendro/components/icons';
import { Button, IconButton, Keys, Toggle } from '@dendro/components/ui';
import { DEFAULT_REDO_SHORTCUT, DEFAULT_UNDO_SHORTCUT } from '../lib/constants';
import { useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import { dataUrl, isTypingTarget, matchesShortcut } from '../lib/util';

type AnnotationTool = 'select' | 'pen' | 'arrow' | 'rect' | 'blur' | 'text';
type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

type Point = { x: number; y: number };
type Bounds = { x: number; y: number; width: number; height: number };

/** One annotation, in image pixel coordinates. */
type AnnotationOp =
  | { type: 'pen'; points: Point[]; color: string; width: number }
  | { type: 'arrow'; from: Point; to: Point; color: string; width: number }
  | { type: 'rect'; from: Point; to: Point; color: string; width: number }
  // `round` sets the corner radius as a share of half the box (0 = square corners, 1 = ellipse).
  | { type: 'blur'; from: Point; to: Point; radius: number; round?: number }
  | { type: 'text'; at: Point; text: string; color: string; fontSize: number };

type TextOp = Extract<AnnotationOp, { type: 'text' }>;

/** Common part of the select-tool gestures, recorded as one undo step when the pointer is released. */
type TransformState = {
  index: number;
  previousOps: AnnotationOp[];
  changed: boolean;
};

type MoveState = TransformState & {
  start: Point;
  original: AnnotationOp;
};

type ResizeState = TransformState & {
  handle: ResizeHandle;
  start: Point;
  original: AnnotationOp;
  originalBounds: Bounds;
};

/** Drag of an arrow's start or end point; arrows have no resize handles. */
type EndpointState = TransformState & {
  endpoint: 'from' | 'to';
};

type AnnotationHistory = {
  ops: AnnotationOp[];
  history: AnnotationOp[][];
  future: AnnotationOp[][];
};

/** Start of a Shift+click line, and the index of the pen stroke it extends, if any. */
type LineAnchor = { point: Point; extend: number | null };

/** Text being typed in the overlay textarea. `left`, `top` and `scale` place it over the canvas. */
type EditingText = {
  opIndex: number | null;
  at: Point;
  text: string;
  color: string;
  fontSize: number;
  left: number;
  top: number;
  scale: number;
};

export type AnnotationSavePayload = {
  pngBase64: string;
  replace: boolean;
  operationCount: number;
};

type AnnotationEditorProps = {
  imageBase64: string;
  title: string;
  /** Initial state of the "replace the original" toggle. */
  replaceDefault?: boolean;
  fullscreen: boolean;
  onFullscreen: () => void;
  onClose: () => void;
  onSave: (payload: AnnotationSavePayload) => Promise<void>;
  /** Shortcuts from the user's settings. */
  undoShortcut?: string;
  redoShortcut?: string;
};

const HISTORY_LIMIT = 50;
const SELECTION_PADDING = 6;
const TEXT_LINE_HEIGHT = 1.25;

const TOOLS: Array<[AnnotationTool, typeof IconCursor, MessageKey]> = [
  ['select', IconCursor, 'editor.select'],
  ['pen', IconEdit, 'editor.draw'],
  ['arrow', IconArrowUpRight, 'editor.arrow'],
  ['rect', IconSquare, 'editor.box'],
  ['blur', IconDrop, 'editor.blur'],
  ['text', IconText, 'editor.text'],
];

// --- Geometry and drawing ---

const textOpLines = (text: string): string[] => text.split('\n');

const textFont = (fontSize: number): string => `700 ${fontSize}px Arial, sans-serif`;

/** Lines of a text annotation and the width of the longest one. Sets the context font as it goes. */
const measureText = (ctx: CanvasRenderingContext2D, op: TextOp) => {
  ctx.font = textFont(op.fontSize);
  const lines = textOpLines(op.text);
  const width = lines.reduce((max, line) => Math.max(max, ctx.measureText(line).width), 0);
  return { lines, width };
};

/** The size slider value (3 to 30) maps to stroke width, blur radius / 2 or font size / 4. */
const clampAnnotationSize = (value: number): number =>
  Math.max(3, Math.min(30, Math.round(value)));

const annotationSizeValue = (op: AnnotationOp): number => {
  if (op.type === 'blur') return clampAnnotationSize(op.radius / 2);
  if (op.type === 'text') return clampAnnotationSize(op.fontSize / 4);
  return clampAnnotationSize(op.width);
};

const annotationWithSize = (op: AnnotationOp, size: number): AnnotationOp => {
  const nextSize = clampAnnotationSize(size);
  if (op.type === 'blur') return { ...op, radius: Math.max(8, nextSize * 2) };
  if (op.type === 'text') return { ...op, fontSize: Math.max(18, nextSize * 4) };
  return { ...op, width: nextSize };
};

/** Blur strength of new blur regions, in pixels. The slider sets their roundness instead. */
const BLUR_STRENGTH = 18;

/** Font size of text for a size slider value. */
const fontSizeFor = (size: number): number => Math.max(18, clampAnnotationSize(size) * 4);

/** Initial shape for a drag with one of the drawing tools. */
const createDraftOp = (
  tool: AnnotationTool,
  point: Point,
  color: string,
  width: number,
  round: number,
): AnnotationOp => {
  if (tool === 'pen') return { type: 'pen', points: [point], color, width };
  if (tool === 'arrow') return { type: 'arrow', from: point, to: point, color, width };
  if (tool === 'blur') return { type: 'blur', from: point, to: point, radius: BLUR_STRENGTH, round };
  return { type: 'rect', from: point, to: point, color, width };
};

/** Same op with another colour; blur regions have none. */
const withColor = (op: AnnotationOp, color: string): AnnotationOp => ('color' in op ? { ...op, color } : op);

/** Pushes `previousOps` onto the undo stack and makes `nextOps` current. */
const withHistory = (
  current: AnnotationHistory,
  nextOps: AnnotationOp[],
  previousOps: AnnotationOp[] = current.ops,
): AnnotationHistory => ({
  ops: nextOps,
  history: [...current.history, previousOps].slice(-HISTORY_LIMIT),
  future: [],
});

const normalizeRect = (from: Point, to: Point) => ({
  x: Math.min(from.x, to.x),
  y: Math.min(from.y, to.y),
  width: Math.abs(to.x - from.x),
  height: Math.abs(to.y - from.y),
});

const pointToSegmentDistance = (point: Point, from: Point, to: Point) => {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(point.x - from.x, point.y - from.y);
  const t = Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / lengthSq));
  return Math.hypot(point.x - (from.x + t * dx), point.y - (from.y + t * dy));
};

const translateAnnotation = (op: AnnotationOp, dx: number, dy: number): AnnotationOp => {
  const movePoint = (point: Point) => ({ x: point.x + dx, y: point.y + dy });
  if (op.type === 'pen') return { ...op, points: op.points.map(movePoint) };
  if (op.type === 'text') return { ...op, at: movePoint(op.at) };
  return { ...op, from: movePoint(op.from), to: movePoint(op.to) };
};

const drawArrowHead = (ctx: CanvasRenderingContext2D, from: Point, to: Point, size: number) => {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - size * Math.cos(angle - Math.PI / 6), to.y - size * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(to.x - size * Math.cos(angle + Math.PI / 6), to.y - size * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
};

const drawAnnotation = (ctx: CanvasRenderingContext2D, op: AnnotationOp) => {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if ('color' in op) {
    ctx.strokeStyle = op.color;
    ctx.fillStyle = op.color;
  }
  if (op.type === 'pen') {
    if (op.points.length < 2) {
      ctx.restore();
      return;
    }
    ctx.lineWidth = op.width;
    ctx.beginPath();
    ctx.moveTo(op.points[0].x, op.points[0].y);
    op.points.slice(1).forEach((point) => ctx.lineTo(point.x, point.y));
    ctx.stroke();
  } else if (op.type === 'rect') {
    ctx.lineWidth = op.width;
    ctx.strokeRect(op.from.x, op.from.y, op.to.x - op.from.x, op.to.y - op.from.y);
  } else if (op.type === 'arrow') {
    ctx.lineWidth = op.width;
    ctx.beginPath();
    ctx.moveTo(op.from.x, op.from.y);
    ctx.lineTo(op.to.x, op.to.y);
    ctx.stroke();
    drawArrowHead(ctx, op.from, op.to, Math.max(14, op.width * 3.8));
  } else if (op.type === 'blur') {
    const rect = normalizeRect(op.from, op.to);
    if (rect.width < 2 || rect.height < 2) {
      ctx.restore();
      return;
    }
    // Copy only the blur region plus room for the blur kernel, not the whole canvas, because this
    // runs on every redraw, including each pointermove.
    const padding = Math.ceil(op.radius * 2);
    const srcX = Math.max(0, Math.floor(rect.x - padding));
    const srcY = Math.max(0, Math.floor(rect.y - padding));
    const srcWidth = Math.min(ctx.canvas.width - srcX, Math.ceil(rect.width + padding * 2));
    const srcHeight = Math.min(ctx.canvas.height - srcY, Math.ceil(rect.height + padding * 2));
    if (srcWidth < 1 || srcHeight < 1) {
      ctx.restore();
      return;
    }
    const snapshot = document.createElement('canvas');
    snapshot.width = srcWidth;
    snapshot.height = srcHeight;
    const snapshotCtx = snapshot.getContext('2d');
    if (!snapshotCtx) {
      ctx.restore();
      return;
    }
    snapshotCtx.drawImage(ctx.canvas, srcX, srcY, srcWidth, srcHeight, 0, 0, srcWidth, srcHeight);
    ctx.beginPath();
    const round = Math.max(0, Math.min(1, op.round ?? 0));
    if (round > 0) {
      // Elliptical corners, as CSS `border-radius` in percent: at 1 the region is an ellipse.
      ctx.roundRect(rect.x, rect.y, rect.width, rect.height, [
        { x: (rect.width / 2) * round, y: (rect.height / 2) * round },
      ]);
    } else {
      ctx.rect(rect.x, rect.y, rect.width, rect.height);
    }
    ctx.clip();
    ctx.filter = `blur(${op.radius}px)`;
    ctx.drawImage(snapshot, srcX, srcY);
    ctx.filter = 'none';
  } else {
    ctx.font = textFont(op.fontSize);
    ctx.lineWidth = Math.max(3, Math.round(op.fontSize / 9));
    ctx.strokeStyle = 'rgba(0,0,0,0.75)';
    ctx.fillStyle = op.color;
    textOpLines(op.text).forEach((line, index) => {
      const y = op.at.y + index * op.fontSize * TEXT_LINE_HEIGHT;
      ctx.strokeText(line, op.at.x, y);
      ctx.fillText(line, op.at.x, y);
    });
  }
  ctx.restore();
};

const annotationBounds = (ctx: CanvasRenderingContext2D, op: AnnotationOp): Bounds => {
  if (op.type === 'pen') {
    const padding = op.width + 8;
    const xs = op.points.map((point) => point.x);
    const ys = op.points.map((point) => point.y);
    return {
      x: Math.min(...xs) - padding,
      y: Math.min(...ys) - padding,
      width: Math.max(...xs) - Math.min(...xs) + padding * 2,
      height: Math.max(...ys) - Math.min(...ys) + padding * 2,
    };
  }
  if (op.type === 'arrow') {
    const padding = op.width + 18;
    return {
      x: Math.min(op.from.x, op.to.x) - padding,
      y: Math.min(op.from.y, op.to.y) - padding,
      width: Math.abs(op.to.x - op.from.x) + padding * 2,
      height: Math.abs(op.to.y - op.from.y) + padding * 2,
    };
  }
  if (op.type === 'rect' || op.type === 'blur') {
    const rect = normalizeRect(op.from, op.to);
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  const { lines, width } = measureText(ctx, op);
  return {
    x: op.at.x - 8,
    y: op.at.y - op.fontSize * 1.15,
    width: width + 16,
    height: op.fontSize * 1.35 + (lines.length - 1) * op.fontSize * TEXT_LINE_HEIGHT,
  };
};

const hitAnnotation = (ctx: CanvasRenderingContext2D, point: Point, op: AnnotationOp) => {
  if (op.type === 'arrow') {
    return pointToSegmentDistance(point, op.from, op.to) <= Math.max(12, op.width + 7);
  }
  if (op.type === 'pen') {
    if (op.points.length < 2) return false;
    return op.points.some((linePoint, index) => {
      const previous = op.points[index - 1];
      return previous ? pointToSegmentDistance(point, previous, linePoint) <= Math.max(10, op.width + 6) : false;
    });
  }
  const bounds = annotationBounds(ctx, op);
  return (
    point.x >= bounds.x &&
    point.x <= bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y <= bounds.y + bounds.height
  );
};

const selectionBounds = (ctx: CanvasRenderingContext2D, op: AnnotationOp): Bounds => {
  const bounds = annotationBounds(ctx, op);
  return {
    x: bounds.x - SELECTION_PADDING,
    y: bounds.y - SELECTION_PADDING,
    width: bounds.width + SELECTION_PADDING * 2,
    height: bounds.height + SELECTION_PADDING * 2,
  };
};

/** Handle size in image pixels, scaled with the image so handles stay usable on large captures. */
const resizeHandleSize = (ctx: CanvasRenderingContext2D): number =>
  Math.max(12, Math.min(24, ctx.canvas.width / 90));

const resizeHandlesForBounds = (bounds: Bounds): Array<{ handle: ResizeHandle; x: number; y: number }> => {
  const midX = bounds.x + bounds.width / 2;
  const midY = bounds.y + bounds.height / 2;
  const right = bounds.x + bounds.width;
  const bottom = bounds.y + bounds.height;
  return [
    { handle: 'nw', x: bounds.x, y: bounds.y },
    { handle: 'n', x: midX, y: bounds.y },
    { handle: 'ne', x: right, y: bounds.y },
    { handle: 'e', x: right, y: midY },
    { handle: 'se', x: right, y: bottom },
    { handle: 's', x: midX, y: bottom },
    { handle: 'sw', x: bounds.x, y: bottom },
    { handle: 'w', x: bounds.x, y: midY },
  ];
};

const hitArrowEndpoint = (ctx: CanvasRenderingContext2D, point: Point, op: AnnotationOp): 'from' | 'to' | null => {
  if (op.type !== 'arrow') return null;
  const hitRadius = resizeHandleSize(ctx) * 1.1;
  if (Math.hypot(point.x - op.from.x, point.y - op.from.y) <= hitRadius) return 'from';
  if (Math.hypot(point.x - op.to.x, point.y - op.to.y) <= hitRadius) return 'to';
  return null;
};

const hitResizeHandle = (ctx: CanvasRenderingContext2D, point: Point, op: AnnotationOp): ResizeHandle | null => {
  const bounds = selectionBounds(ctx, op);
  const hitSize = resizeHandleSize(ctx) * 1.6;
  for (const item of resizeHandlesForBounds(bounds)) {
    if (Math.abs(point.x - item.x) <= hitSize / 2 && Math.abs(point.y - item.y) <= hitSize / 2) {
      return item.handle;
    }
  }
  return null;
};

const drawSelectionOutline = (ctx: CanvasRenderingContext2D, op: AnnotationOp) => {
  const bounds = selectionBounds(ctx, op);
  const handleSize = resizeHandleSize(ctx);
  ctx.save();
  ctx.lineWidth = Math.max(2, Math.min(5, ctx.canvas.width / 420));
  ctx.setLineDash([10, 7]);
  ctx.strokeStyle = 'rgba(61, 139, 255, 0.95)';
  ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
  ctx.setLineDash([]);
  ctx.fillStyle = '#ecebe6';
  ctx.strokeStyle = 'rgba(61, 139, 255, 0.95)';
  ctx.lineWidth = Math.max(2, handleSize / 7);
  if (op.type === 'arrow') {
    // Arrows are reshaped by dragging their endpoints, not a bounding box.
    [op.from, op.to].forEach((point) => {
      ctx.beginPath();
      ctx.arc(point.x, point.y, handleSize * 0.65, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
  } else {
    resizeHandlesForBounds(bounds).forEach((handle) => {
      ctx.beginPath();
      ctx.rect(handle.x - handleSize / 2, handle.y - handleSize / 2, handleSize, handleSize);
      ctx.fill();
      ctx.stroke();
    });
  }
  ctx.restore();
};

const resizeBoundsForHandle = (bounds: Bounds, handle: ResizeHandle, dx: number, dy: number): Bounds => {
  let left = bounds.x;
  let top = bounds.y;
  let right = bounds.x + bounds.width;
  let bottom = bounds.y + bounds.height;
  const minSize = 6;

  if (handle.includes('w')) left += dx;
  if (handle.includes('e')) right += dx;
  if (handle.includes('n')) top += dy;
  if (handle.includes('s')) bottom += dy;

  if (right - left < minSize) {
    if (handle.includes('w')) left = right - minSize;
    else right = left + minSize;
  }
  if (bottom - top < minSize) {
    if (handle.includes('n')) top = bottom - minSize;
    else bottom = top + minSize;
  }

  return { x: left, y: top, width: right - left, height: bottom - top };
};

/**
 * Maps an annotation from `originalBounds` onto `nextBounds`. Stroke widths and blur radii scale with
 * the average of the two axes; font size scales with the larger one.
 */
const scaleAnnotationToBounds = (op: AnnotationOp, originalBounds: Bounds, nextBounds: Bounds): AnnotationOp => {
  const scaleX = originalBounds.width === 0 ? 1 : nextBounds.width / originalBounds.width;
  const scaleY = originalBounds.height === 0 ? 1 : nextBounds.height / originalBounds.height;
  const strokeScale = Math.max(0.2, (Math.abs(scaleX) + Math.abs(scaleY)) / 2);
  const fontScale = Math.max(0.2, Math.max(Math.abs(scaleX), Math.abs(scaleY)));
  const mapPoint = (point: Point) => ({
    x: nextBounds.x + (point.x - originalBounds.x) * scaleX,
    y: nextBounds.y + (point.y - originalBounds.y) * scaleY,
  });

  if (op.type === 'pen') {
    return { ...op, points: op.points.map(mapPoint), width: Math.max(1, op.width * strokeScale) };
  }
  if (op.type === 'arrow') {
    return { ...op, from: mapPoint(op.from), to: mapPoint(op.to), width: Math.max(1, op.width * strokeScale) };
  }
  if (op.type === 'rect') {
    return { ...op, from: mapPoint(op.from), to: mapPoint(op.to), width: Math.max(1, op.width * strokeScale) };
  }
  if (op.type === 'blur') {
    return { ...op, from: mapPoint(op.from), to: mapPoint(op.to), radius: Math.max(2, op.radius * strokeScale) };
  }
  return { ...op, at: mapPoint(op.at), fontSize: Math.max(8, op.fontSize * fontScale) };
};

const stripPngDataUrl = (url: string): string => url.replace(/^data:image\/png;base64,/, '');

// toBlob keeps the PNG encode of a full-resolution capture off the main thread, unlike the
// synchronous toDataURL.
const canvasToPngBase64 = (canvas: HTMLCanvasElement): Promise<string> =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Could not encode the edited image'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(stripPngDataUrl(String(reader.result)));
      reader.onerror = () => reject(new Error('Could not encode the edited image'));
      reader.readAsDataURL(blob);
    }, 'image/png');
  });

const releasePointer = (event: React.PointerEvent<Element>) => {
  try {
    event.currentTarget.releasePointerCapture(event.pointerId);
  } catch {
    // Capture may already be released (the drag left the window) or was not taken (a plain click).
  }
};

// --- Editor ---

/** Full-window editor that draws annotations over a capture and saves the flattened PNG. */
export const AnnotationEditor = ({
  imageBase64,
  title,
  replaceDefault = true,
  fullscreen,
  onFullscreen,
  onClose,
  onSave,
  undoShortcut = DEFAULT_UNDO_SHORTCUT,
  redoShortcut = DEFAULT_REDO_SHORTCUT,
}: AnnotationEditorProps) => {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const textInputRef = useRef<HTMLTextAreaElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  // The shape being drawn. Kept in a ref as well as in `draft` so pointer handlers see it immediately.
  const activePathRef = useRef<AnnotationOp | null>(null);
  const moveStateRef = useRef<MoveState | null>(null);
  const resizeStateRef = useRef<ResizeState | null>(null);
  const endpointStateRef = useRef<EndpointState | null>(null);
  // Ops before a size slider drag started; the whole drag becomes one undo step.
  const sizeChangePreviousOpsRef = useRef<AnnotationOp[] | null>(null);
  // Shift+click with the pen tool draws a straight line, as in most paint programs. A plain click
  // records its point as the line start; that anchor only holds while `ops` is unchanged.
  const clickAnchorRef = useRef<{ point: Point; ops: AnnotationOp[] } | null>(null);
  const straightRef = useRef<LineAnchor | null>(null);
  const hoverRef = useRef<Point | null>(null);
  // Preview of the line a Shift+click would draw.
  const [ghost, setGhost] = useState<AnnotationOp | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tool, setTool] = useState<AnnotationTool>('select');
  const [color, setColor] = useState('#ff2c22');
  const [strokeWidth, setStrokeWidth] = useState(9);
  /** Roundness of new blur regions, 0 to 1. */
  const [blurRound, setBlurRound] = useState(0);
  const [replace, setReplace] = useState(replaceDefault);
  const [annotationState, setAnnotationState] = useState<AnnotationHistory>({ ops: [], history: [], future: [] });
  const ops = annotationState.ops;
  const [draft, setDraft] = useState<AnnotationOp | null>(null);
  const [editingText, setEditingText] = useState<EditingText | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const selectedOp = selectedIndex !== null ? ops[selectedIndex] : null;
  // The slider sets the size of the selected annotation (or of the next one), except for blur
  // regions, where it sets their roundness.
  const sliderIsRoundness = !editingText && (selectedOp ? selectedOp.type === 'blur' : tool === 'blur');
  const sliderValue = sliderIsRoundness
    ? Math.round((selectedOp?.type === 'blur' ? selectedOp.round ?? 0 : blurRound) * 100)
    : editingText
      ? clampAnnotationSize(editingText.fontSize / 4)
      : selectedOp
        ? annotationSizeValue(selectedOp)
        : strokeWidth;
  const sliderMin = sliderIsRoundness ? 0 : 3;
  const sliderMax = sliderIsRoundness ? 100 : 30;
  // Index of the annotation being recoloured in the current colour picker session, so a drag in the
  // picker makes a single undo step.
  const recolorIndexRef = useRef<number | null>(null);

  const render = useCallback((
    nextOps: AnnotationOp[],
    nextDraft: AnnotationOp | null,
    nextSelectedIndex: number | null = null,
    nextGhost: AnnotationOp | null = null,
  ) => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // Assigning width/height clears the bitmap and resets context state even
    // for the same value, so only do it when the size actually changed.
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    nextOps.forEach((op) => drawAnnotation(ctx, op));
    if (nextDraft) drawAnnotation(ctx, nextDraft);
    if (nextSelectedIndex !== null && nextOps[nextSelectedIndex]) {
      drawSelectionOutline(ctx, nextOps[nextSelectedIndex]);
    }
    if (nextGhost) {
      ctx.save();
      ctx.globalAlpha = 0.5;
      drawAnnotation(ctx, nextGhost);
      ctx.restore();
    }
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setAnnotationState({ ops: [], history: [], future: [] });
    setDraft(null);
    setSelectedIndex(null);
    const img = new window.Image();
    img.onload = () => {
      if (!alive) return;
      imgRef.current = img;
      setLoading(false);
      window.requestAnimationFrame(() => render([], null));
    };
    img.onerror = () => {
      if (!alive) return;
      setLoading(false);
      setError(t('editor.failed'));
    };
    img.src = dataUrl(imageBase64);
    return () => {
      alive = false;
    };
  }, [imageBase64, render]);

  // The text being edited is drawn by the textarea, so leave its op out of the canvas meanwhile.
  useEffect(() => {
    const visibleOps =
      editingText && editingText.opIndex !== null
        ? ops.filter((_, index) => index !== editingText.opIndex)
        : ops;
    render(visibleOps, draft, editingText ? null : selectedIndex, ghost);
  }, [draft, editingText, ghost, ops, render, selectedIndex]);

  /** Start point for a Shift+click line. Uses the last plain click, or else the end of the last stroke. */
  const lineAnchor = useCallback((): LineAnchor | null => {
    const click = clickAnchorRef.current;
    if (click && click.ops === ops) return { point: click.point, extend: null };
    const last = ops[ops.length - 1];
    if (last?.type !== 'pen' || last.points.length < 2) return null;
    return {
      point: last.points[last.points.length - 1],
      // With the same colour and width, the line is appended to that stroke so it moves and undoes
      // with it.
      extend: last.color === color && last.width === strokeWidth ? ops.length - 1 : null,
    };
  }, [color, ops, strokeWidth]);

  const showGhost = useCallback((point: Point | null, shift: boolean) => {
    const anchor = tool === 'pen' && shift && point && !activePathRef.current ? lineAnchor() : null;
    setGhost(anchor && point ? { type: 'pen', points: [anchor.point, point], color, width: strokeWidth } : null);
  }, [color, lineAnchor, strokeWidth, tool]);

  // Update the line preview when Shift is pressed or released, without waiting for a pointer move.
  useEffect(() => {
    if (tool !== 'pen') {
      setGhost(null);
      return undefined;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && !event.repeat) showGhost(hoverRef.current, event.type === 'keydown');
    };
    const onBlur = () => setGhost(null);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [showGhost, tool]);

  // Focus and select the textarea when a text edit starts or moves. Deferred to the next task so the
  // textarea has been rendered.
  useEffect(() => {
    if (!editingText) return undefined;
    const id = window.setTimeout(() => {
      textInputRef.current?.focus();
      textInputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(id);
  }, [editingText?.opIndex, editingText?.left, editingText?.top]);

  // Delete or Backspace removes the selected annotation, unless focus is in a text field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return;
      if (editingText || selectedIndex === null) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      event.preventDefault();
      setAnnotationState((current) => {
        if (!current.ops[selectedIndex]) return current;
        return withHistory(current, current.ops.filter((_, index) => index !== selectedIndex));
      });
      setSelectedIndex(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingText, selectedIndex]);

  /** Pointer position in image pixels; the canvas is scaled down to fit the stage. */
  const canvasPoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  /** Converts an image point to stage CSS pixels for positioning the text overlay. */
  const textPlacement = useCallback((point: Point) => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return { left: 0, top: 0, scale: 1 };
    const canvasRect = canvas.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const scaleX = canvasRect.width / Math.max(1, canvas.width);
    const scaleY = canvasRect.height / Math.max(1, canvas.height);
    return {
      left: canvasRect.left - stageRect.left + point.x * scaleX,
      top: canvasRect.top - stageRect.top + point.y * scaleY,
      scale: Math.min(scaleX, scaleY),
    };
  }, []);

  const textHitIndex = useCallback(
    (point: Point, sourceOps: AnnotationOp[] = ops) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!ctx) return -1;
      for (let index = sourceOps.length - 1; index >= 0; index -= 1) {
        const op = sourceOps[index];
        if (op.type !== 'text') continue;
        const { lines, width } = measureText(ctx, op);
        const height = op.fontSize * 1.25;
        const extraLines = (lines.length - 1) * op.fontSize * TEXT_LINE_HEIGHT;
        if (
          point.x >= op.at.x - 10 &&
          point.x <= op.at.x + width + 10 &&
          point.y >= op.at.y - height &&
          point.y <= op.at.y + 12 + extraLines
        ) {
          return index;
        }
      }
      return -1;
    },
    [ops]
  );

  const annotationHitIndex = useCallback(
    (point: Point, sourceOps: AnnotationOp[] = ops) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!ctx) return -1;
      for (let index = sourceOps.length - 1; index >= 0; index -= 1) {
        if (hitAnnotation(ctx, point, sourceOps[index])) return index;
      }
      return -1;
    },
    [ops]
  );

  /** Opens the text overlay for a new text at `point`, or for the existing text op at `opIndex`. */
  const startTextEdit = useCallback(
    (point: Point, opIndex: number | null, sourceOps: AnnotationOp[] = ops) => {
      const existing = opIndex !== null ? sourceOps[opIndex] : null;
      const textOp = existing?.type === 'text' ? existing : null;
      const nextAt = textOp?.at ?? point;
      const placement = textPlacement(nextAt);
      const nextFontSize = textOp?.fontSize ?? fontSizeFor(strokeWidth);
      if (textOp) {
        setColor(textOp.color);
        setStrokeWidth(annotationSizeValue(textOp));
      }
      setEditingText({
        opIndex,
        at: nextAt,
        text: textOp?.text ?? '',
        color: textOp?.color ?? color,
        fontSize: nextFontSize,
        ...placement,
      });
    },
    [color, ops, strokeWidth, textPlacement]
  );

  /**
   * Closes the text overlay and applies its text. New text becomes a new op, an edited op is updated,
   * and an op whose text was cleared is removed. Returns the resulting ops so callers can continue
   * from them in the same event.
   */
  const commitTextEdit = useCallback(
    (sourceOps: AnnotationOp[] = ops) => {
      if (!editingText) return sourceOps;
      const text = editingText.text.trim();
      let nextOps = sourceOps;
      if (editingText.opIndex !== null) {
        const existing = sourceOps[editingText.opIndex];
        const unchanged =
          existing?.type === 'text' &&
          existing.text === text &&
          existing.at === editingText.at &&
          existing.color === editingText.color &&
          existing.fontSize === editingText.fontSize;
        if (!unchanged) {
          nextOps = text
            ? sourceOps.map((op, index) =>
                index === editingText.opIndex
                  ? { type: 'text', at: editingText.at, text, color: editingText.color, fontSize: editingText.fontSize }
                  : op
              )
            : sourceOps.filter((_, index) => index !== editingText.opIndex);
        }
      } else if (text) {
        nextOps = [
          ...sourceOps,
          { type: 'text', at: editingText.at, text, color: editingText.color, fontSize: editingText.fontSize },
        ];
      }
      if (nextOps !== sourceOps) {
        setAnnotationState((current) => withHistory(current, nextOps, sourceOps));
      }
      setEditingText(null);
      if (editingText.opIndex !== null) {
        setSelectedIndex(text ? editingText.opIndex : null);
      } else if (text) {
        setSelectedIndex(nextOps.length - 1);
      }
      return nextOps;
    },
    [editingText, ops]
  );

  // The colour picker follows the selection: selecting an annotation shows its colour.
  useEffect(() => {
    recolorIndexRef.current = null;
    const selected = selectedIndex !== null ? ops[selectedIndex] : null;
    if (selected && 'color' in selected) setColor(selected.color);
    // Only a change of selection syncs the picker; edits to the selected op come from the picker itself.
  }, [selectedIndex]);

  /** Sets the colour for new annotations and recolours the text being typed or the selected annotation. */
  const updateColor = (nextColor: string) => {
    setColor(nextColor);
    if (editingText) {
      setEditingText((current) => (current ? { ...current, color: nextColor } : current));
      return;
    }
    if (selectedIndex === null) return;
    const target = ops[selectedIndex];
    if (!target || !('color' in target) || target.color === nextColor) return;
    const firstChange = recolorIndexRef.current !== selectedIndex;
    recolorIndexRef.current = selectedIndex;
    setAnnotationState((current) => {
      const nextOps = current.ops.map((op, index) => (index === selectedIndex ? withColor(op, nextColor) : op));
      return firstChange ? withHistory(current, nextOps) : { ...current, ops: nextOps, future: [] };
    });
  };

  // --- Size slider ---
  // The slider edits the selected annotation live; the undo step is recorded when the drag ends. It
  // also sets the size (or blur roundness) used for the next annotations.

  const beginSelectedSizeChange = () => {
    if (selectedOp && !editingText) sizeChangePreviousOpsRef.current = ops;
  };

  /** Applies `change` to the selected annotation without an undo step; the slider records one on release. */
  const updateSelected = (change: (op: AnnotationOp) => AnnotationOp) => {
    if (selectedIndex === null) return;
    if (!sizeChangePreviousOpsRef.current) sizeChangePreviousOpsRef.current = ops;
    setAnnotationState((current) => {
      const target = current.ops[selectedIndex];
      if (!target) return current;
      const next = change(target);
      if (JSON.stringify(next) === JSON.stringify(target)) return current;
      return {
        ...current,
        ops: current.ops.map((op, index) => (index === selectedIndex ? next : op)),
        future: [],
      };
    });
  };

  const updateSlider = (value: number) => {
    if (sliderIsRoundness) {
      const round = Math.max(0, Math.min(100, value)) / 100;
      setBlurRound(round);
      if (selectedOp?.type === 'blur') updateSelected((op) => (op.type === 'blur' ? { ...op, round } : op));
      return;
    }
    const size = clampAnnotationSize(value);
    setStrokeWidth(size);
    if (editingText) {
      setEditingText((current) => (current ? { ...current, fontSize: fontSizeFor(size) } : current));
      return;
    }
    if (selectedOp) updateSelected((op) => annotationWithSize(op, size));
  };

  const finishSelectedSizeChange = () => {
    const previousOps = sizeChangePreviousOpsRef.current;
    sizeChangePreviousOpsRef.current = null;
    if (!previousOps) return;
    setAnnotationState((current) => {
      if (current.ops === previousOps) return current;
      return withHistory(current, current.ops, previousOps);
    });
  };

  // --- Pointer input ---

  /** Replaces one op while a gesture is in progress; the undo step is recorded on release. */
  const updateOpLive = (targetIndex: number, update: (op: AnnotationOp) => AnnotationOp) => {
    setAnnotationState((current) => ({
      ...current,
      ops: current.ops.map((op, index) => (index === targetIndex ? update(op) : op)),
    }));
  };

  /** Starts a select-tool gesture on an arrow endpoint, a resize handle or the annotation under the point. */
  const beginSelectGesture = (event: React.PointerEvent<HTMLCanvasElement>, point: Point) => {
    const workingOps = commitTextEdit();
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const selectedHandleIndex = selectedIndex;
    const selectedOp = selectedHandleIndex !== null ? workingOps[selectedHandleIndex] : null;
    if (ctx && selectedHandleIndex !== null && selectedOp) {
      const endpoint = hitArrowEndpoint(ctx, point, selectedOp);
      if (endpoint) {
        endpointStateRef.current = {
          index: selectedHandleIndex,
          endpoint,
          previousOps: workingOps,
          changed: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }
      const handle = selectedOp.type === 'arrow' ? null : hitResizeHandle(ctx, point, selectedOp);
      if (handle) {
        resizeStateRef.current = {
          index: selectedHandleIndex,
          handle,
          start: point,
          original: selectedOp,
          originalBounds: annotationBounds(ctx, selectedOp),
          previousOps: workingOps,
          changed: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }
    }
    const hitIndex = annotationHitIndex(point, workingOps);
    setSelectedIndex(hitIndex >= 0 ? hitIndex : null);
    if (hitIndex >= 0) {
      moveStateRef.current = {
        index: hitIndex,
        start: point,
        original: workingOps[hitIndex],
        previousOps: workingOps,
        changed: false,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  };

  const begin = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!imgRef.current) return;
    if (!event.isPrimary || event.button !== 0) return;
    const point = canvasPoint(event);
    if (tool === 'select') {
      event.preventDefault();
      beginSelectGesture(event, point);
      return;
    }
    if (tool === 'text') {
      event.preventDefault();
      const workingOps = commitTextEdit();
      const hitIndex = textHitIndex(point, workingOps);
      setSelectedIndex(hitIndex >= 0 ? hitIndex : null);
      startTextEdit(point, hitIndex >= 0 ? hitIndex : null, workingOps);
      return;
    }
    commitTextEdit();
    setSelectedIndex(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    setGhost(null);
    // Shift+click with the pen tool starts a straight line from the anchor; dragging moves its end.
    const anchor = tool === 'pen' && event.shiftKey ? lineAnchor() : null;
    straightRef.current = anchor;
    const base: AnnotationOp = anchor
      ? { type: 'pen', points: [anchor.point, point], color, width: strokeWidth }
      : createDraftOp(tool, point, color, strokeWidth, blurRound);
    activePathRef.current = base;
    setDraft(base);
  };

  const move = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!event.isPrimary) return;
    const endpointState = endpointStateRef.current;
    if (endpointState) {
      const point = canvasPoint(event);
      endpointState.changed = true;
      updateOpLive(endpointState.index, (op) => (op.type === 'arrow' ? { ...op, [endpointState.endpoint]: point } : op));
      return;
    }
    const resizeState = resizeStateRef.current;
    if (resizeState) {
      const point = canvasPoint(event);
      const nextBounds = resizeBoundsForHandle(
        resizeState.originalBounds,
        resizeState.handle,
        point.x - resizeState.start.x,
        point.y - resizeState.start.y
      );
      const next = scaleAnnotationToBounds(resizeState.original, resizeState.originalBounds, nextBounds);
      resizeState.changed = true;
      updateOpLive(resizeState.index, () => next);
      return;
    }
    const moveState = moveStateRef.current;
    if (moveState) {
      const point = canvasPoint(event);
      const next = translateAnnotation(moveState.original, point.x - moveState.start.x, point.y - moveState.start.y);
      moveState.changed = true;
      updateOpLive(moveState.index, () => next);
      return;
    }
    const active = activePathRef.current;
    const point = canvasPoint(event);
    if (!active) {
      hoverRef.current = point;
      if (tool === 'pen') showGhost(point, event.shiftKey);
      return;
    }
    const straight = straightRef.current;
    const next =
      active.type === 'pen'
        ? { ...active, points: straight ? [straight.point, point] : [...active.points, point] }
        : { ...active, to: point };
    activePathRef.current = next;
    setDraft(next);
  };

  const pushGestureHistory = (previousOps: AnnotationOp[]) => {
    setAnnotationState((current) => withHistory(current, current.ops, previousOps));
  };

  const transformRefs: Array<React.MutableRefObject<TransformState | null>> = [
    endpointStateRef,
    resizeStateRef,
    moveStateRef,
  ];

  const finish = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!event.isPrimary) return;
    for (const ref of transformRefs) {
      const gesture = ref.current;
      if (!gesture) continue;
      ref.current = null;
      releasePointer(event);
      if (gesture.changed) pushGestureHistory(gesture.previousOps);
      return;
    }
    const active = activePathRef.current;
    if (!active) return;
    releasePointer(event);
    activePathRef.current = null;
    setDraft(null);
    const straight = straightRef.current;
    straightRef.current = null;
    if (straight && active.type === 'pen') {
      const end = active.points[active.points.length - 1];
      if (Math.hypot(end.x - straight.point.x, end.y - straight.point.y) < 2) return;
      const extend = straight.extend;
      if (extend !== null && ops[extend]?.type === 'pen') {
        setSelectedIndex(extend);
        setAnnotationState((current) =>
          withHistory(
            current,
            current.ops.map((op, index) =>
              index === extend && op.type === 'pen' ? { ...op, points: [...op.points, end] } : op
            ),
          ),
        );
        return;
      }
    }
    if (active.type === 'pen' && active.points.length < 2) {
      // A plain click draws nothing; remember the point so Shift+click can draw a line from it.
      clickAnchorRef.current = { point: active.points[0], ops };
      return;
    }
    // Ignore shapes too small to be intentional.
    if (active.type === 'arrow' && Math.hypot(active.to.x - active.from.x, active.to.y - active.from.y) < 4) return;
    if ((active.type === 'rect' || active.type === 'blur') && normalizeRect(active.from, active.to).width < 4) return;
    if ((active.type === 'rect' || active.type === 'blur') && normalizeRect(active.from, active.to).height < 4) return;
    setSelectedIndex(ops.length);
    setAnnotationState((current) => withHistory(current, [...current.ops, active]));
  };

  // --- History and saving ---

  const undo = () => {
    if (editingText) commitTextEdit();
    setSelectedIndex(null);
    setAnnotationState((current) => {
      if (current.history.length === 0) return current;
      return {
        ops: current.history[current.history.length - 1],
        history: current.history.slice(0, -1),
        future: [current.ops, ...current.future].slice(0, HISTORY_LIMIT),
      };
    });
  };

  const redo = () => {
    if (editingText) commitTextEdit();
    setSelectedIndex(null);
    setAnnotationState((current) => {
      if (current.future.length === 0) return current;
      const [head, ...tail] = current.future;
      return {
        ops: head,
        history: [...current.history, current.ops].slice(-HISTORY_LIMIT),
        future: tail,
      };
    });
  };

  const save = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setSaving(true);
    setError(null);
    try {
      const finalOps = commitTextEdit();
      // Redraw without the selection outline or previews before encoding.
      render(finalOps, null);
      await onSave({
        pngBase64: await canvasToPngBase64(canvas),
        replace,
        operationCount: finalOps.length,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save edit');
    } finally {
      setSaving(false);
    }
  };

  const hasSaveableOps = ops.length > 0 || Boolean(editingText?.text.trim());

  // Keyboard undo and redo, and Escape to leave full screen. Skipped while typing so text fields keep
  // their native undo. Registered on every render so the handler calls the current `undo` and `redo`.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (saving || loading || isTypingTarget(event.target)) return;
      if (matchesShortcut(event, undoShortcut)) {
        event.preventDefault();
        undo();
      } else if (matchesShortcut(event, redoShortcut)) {
        event.preventDefault();
        redo();
      } else if (event.key === 'Escape' && fullscreen) {
        event.preventDefault();
        onFullscreen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div
      className="dc-annotation-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={() => {
        // Close on a backdrop click only when there is nothing to lose. With unsaved annotations,
        // the close button is the way out.
        if (!hasSaveableOps) onClose();
      }}
    >
      <div className="dc-annotation-editor" onClick={(event) => event.stopPropagation()}>
        <div className="dc-annotation-toolbar">
          <div className="dc-annotation-title" title={title}>{title}</div>
          <div className="dc-annotation-tool-group">
            {TOOLS.map(([key, Icon, label]) => (
              <button
                key={key}
                type="button"
                className={tool === key ? 'active' : ''}
                onClick={() => {
                  if (tool === 'text' && key !== 'text') commitTextEdit();
                  if (key !== 'select') setSelectedIndex(null);
                  if (key !== tool) clickAnchorRef.current = null;
                  setTool(key);
                }}
                title={key === 'pen' ? t('editor.drawTitle') : t(label)}
              >
                <Icon size={15} />
                <span>{t(label)}</span>
              </button>
            ))}
          </div>
          <label className="dc-annotation-color" title={t('editor.color')}>
            <input
              type="color"
              value={color}
              onChange={(event) => updateColor(event.target.value)}
              onBlur={() => {
                recolorIndexRef.current = null;
              }}
            />
            <span className="dc-mono">{color}</span>
          </label>
          <label className={`dc-annotation-range${loading ? ' disabled' : ''}`}>
            <span>{t(sliderIsRoundness ? 'editor.roundness' : 'editor.size')}</span>
            <input
              className="dc-slider"
              type="range"
              min={sliderMin}
              max={sliderMax}
              value={sliderValue}
              disabled={loading}
              style={{ '--fill': `${((sliderValue - sliderMin) / (sliderMax - sliderMin)) * 100}%` } as React.CSSProperties}
              onPointerDown={beginSelectedSizeChange}
              onPointerUp={finishSelectedSizeChange}
              onPointerCancel={finishSelectedSizeChange}
              onBlur={finishSelectedSizeChange}
              onKeyUp={finishSelectedSizeChange}
              onChange={(event) => updateSlider(Number(event.target.value))}
            />
          </label>
          <span className="dc-annotation-spacer" />
          <button type="button" className="dc-iconbtn" onClick={undo} disabled={annotationState.history.length === 0 && !editingText} title={`${t('editor.undo')} (${undoShortcut})`} aria-label={t('editor.undo')}>
            <IconUndo />
          </button>
          <button type="button" className="dc-iconbtn" onClick={redo} disabled={annotationState.future.length === 0} title={`${t('editor.redo')} (${redoShortcut})`} aria-label={t('editor.redo')}>
            <IconRedo />
          </button>
          <label className="dc-annotation-replace">
            <Toggle label={t('editor.replace')} checked={replace} onChange={setReplace} />
            <span>{t('editor.replace')}</span>
          </label>
          <Button variant="primary" size="sm" icon={<IconCheck size={14} />} onClick={() => void save()} disabled={saving || loading || !hasSaveableOps}>
            {saving ? t('editor.saving') : replace ? t('editor.save') : t('editor.saveNew')}
          </Button>
          <IconButton label={t('player.fullscreen')} onClick={onFullscreen} active={fullscreen}>
            <IconExpand />
          </IconButton>
          <button type="button" className="dc-close" onClick={onClose} aria-label={t('common.close')}>
            <IconClose size={14} />
          </button>
        </div>
        <div className="dc-annotation-stage" ref={stageRef}>
          {loading ? <div className="dc-annotation-message">{t('editor.loading')}</div> : null}
          {error ? <div className="dc-annotation-error">{error}</div> : null}
          <canvas
            ref={canvasRef}
            className={`dc-annotation-canvas ${tool === 'select' ? 'is-selecting' : ''}`}
            onPointerDown={begin}
            onPointerMove={move}
            onPointerUp={finish}
            onPointerCancel={finish}
            onPointerLeave={() => {
              hoverRef.current = null;
              setGhost(null);
            }}
          />
          {tool === 'pen' && !loading && !error ? (
            <div className={`dc-annotation-hint${ghost ? ' is-armed' : ''}`}>
              <Keys shortcut="Shift" />
              <span>{t('editor.lineHint')}</span>
            </div>
          ) : null}
          {editingText && (
            <textarea
              ref={textInputRef}
              className="dc-annotation-text"
              value={editingText.text}
              placeholder={t('editor.typeHere')}
              style={{
                left: editingText.left,
                top: editingText.top - editingText.fontSize * editingText.scale,
                color: editingText.color,
                fontSize: Math.max(14, editingText.fontSize * editingText.scale),
              }}
              onChange={(event) =>
                setEditingText((current) => (current ? { ...current, text: event.target.value } : current))
              }
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setEditingText(null);
                } else if (event.key === 'Enter' && !event.shiftKey) {
                  // Enter (with or without Ctrl/Cmd) commits; Shift+Enter falls through to the
                  // textarea default and inserts a line break.
                  event.preventDefault();
                  commitTextEdit();
                }
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
};
