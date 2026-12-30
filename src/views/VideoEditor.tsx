// Video editor for trimming a recording, changing its volume, and adding blur regions and text
// overlays. Effects are previewed live over the video (blur regions use a CSS backdrop blur, and text
// is laid out as it will be rendered). The timeline sets the trim range and when each effect is
// visible. Saving renders the result with FFmpeg and either replaces the recording or keeps both.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Controller } from '../controller';
import {
  IconClose,
  IconCursor,
  IconDrop,
  IconExpand,
  IconMute,
  IconPause,
  IconPlay,
  IconRedo,
  IconScissors,
  IconText,
  IconTrash,
  IconUndo,
  IconVolume,
} from '@dendro/components/icons';
import { Button, IconButton, Segmented, Toggle, cx } from '@dendro/components/ui';
import { useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import { fileUrl } from '../lib/native';
import type { LibraryItem } from '../lib/types';
import { captureName, errorMessage, isTypingTarget, matchesShortcut } from '../lib/util';

type Tool = 'select' | 'blur' | 'text';

interface Effect {
  id: string;
  kind: 'blur' | 'text';
  /** Position on the frame from 0 to 1; for text, the top-left corner. */
  x: number;
  y: number;
  /** Blur region size as a fraction of the frame. Unused for text. */
  w: number;
  h: number;
  /** Visibility window, in seconds on the original recording's timeline. */
  start: number;
  end: number;
  text?: string;
  color?: string;
  /** Text font size as a fraction of the frame height, or blur strength from 1 to 3. */
  size: number;
}

interface EditState {
  start: number;
  end: number;
  volume: number;
  effects: Effect[];
}

/** Pointer gesture in progress on the frame or the timeline, with the state to undo back to. */
type Drag =
  | { kind: 'draw'; id: string; x0: number; y0: number; rect: DOMRect; before: EditState }
  | { kind: 'move' | 'resize'; id: string; px: number; py: number; origin: Effect; rect: DOMRect; before: EditState }
  | { kind: 'trim'; edge: 'start' | 'end'; rect: DOMRect; before: EditState }
  | { kind: 'scrub'; rect: DOMRect }
  | { kind: 'bar'; id: string; edge: 'start' | 'end' | 'body'; px: number; origin: Effect; rect: DOMRect; before: EditState };

const TEXT_LINE_HEIGHT = 1.15;
const MIN_CLIP_SECONDS = 0.3;
const TEXT_COLORS = ['#ffffff', '#0b0b0a', '#3d8bff', '#ff4a3d', '#ffd23f'];
/**
 * Blur radius in pixels for a strength from 1 to 3, proportional to the frame height so the preview
 * and the render match.
 */
const blurRadius = (strength: number, height: number) => strength * height * 0.012;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

let effectCount = 0;
const newEffectId = () => `fx-${(effectCount += 1)}`;

/** Outline colour for text; the near-black swatch gets a light outline to stay readable. */
const outlineColor = (color?: string) => (color === '#0b0b0a' ? 'rgba(255,255,255,0.8)' : 'rgba(0,0,0,0.75)');

/** Formats seconds as m:ss.s; tenths matter for short clips. */
const clock = (seconds: number) => {
  const value = Math.max(0, seconds);
  const minutes = Math.floor(value / 60);
  const rest = value - minutes * 60;
  return `${minutes}:${rest < 10 ? '0' : ''}${rest.toFixed(1)}`;
};

/**
 * Draws a text effect onto a transparent PNG the size of the video, matching the live preview, for
 * FFmpeg to overlay. Returns base64 without the data URL prefix.
 */
const renderText = (effect: Effect, width: number, height: number): string => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return '';
  const size = effect.size * height;
  context.font = `700 ${size}px Archivo, "Segoe UI", sans-serif`;
  context.textBaseline = 'top';
  context.lineJoin = 'round';
  context.lineWidth = Math.max(2, size / 9);
  context.strokeStyle = outlineColor(effect.color);
  context.fillStyle = effect.color || '#ffffff';
  (effect.text || '').split('\n').forEach((line, index) => {
    const x = effect.x * width;
    const y = effect.y * height + size * ((TEXT_LINE_HEIGHT - 1) / 2) + index * size * TEXT_LINE_HEIGHT;
    context.strokeText(line, x, y);
    context.fillText(line, x, y);
  });
  return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
};

/** CSS text-shadow that approximates the stroke `renderText` draws, so the preview matches. */
const textOutline = (size: number, color?: string) => {
  const r = Math.max(1, size / 18);
  const tone = outlineColor(color);
  return [
    [r, 0], [-r, 0], [0, r], [0, -r], [r * 0.7, r * 0.7], [-r * 0.7, r * 0.7], [r * 0.7, -r * 0.7], [-r * 0.7, -r * 0.7],
  ].map(([x, y]) => `${x.toFixed(1)}px ${y.toFixed(1)}px 0 ${tone}`).join(', ');
};

/** Largest rectangle with the video's aspect ratio that fits the stage, centred, with a 24 px margin. */
const useFittedFrame = (stageRef: React.RefObject<HTMLElement>, aspect: number) => {
  const [frame, setFrame] = useState({ left: 0, top: 0, width: 0, height: 0 });
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const fit = () => {
      const box = stage.getBoundingClientRect();
      const room = { width: Math.max(1, box.width - 48), height: Math.max(1, box.height - 48) };
      const width = Math.min(room.width, room.height * aspect);
      const height = width / aspect;
      setFrame({ left: (box.width - width) / 2, top: (box.height - height) / 2, width, height });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [aspect, stageRef]);
  return frame;
};

/**
 * Draws evenly spaced frames of the video into the timeline canvas. A separate muted video element
 * is used so seeking for thumbnails does not disturb playback.
 */
const useFilmstrip = (canvasRef: React.RefObject<HTMLCanvasElement>, src: string, duration: number) => {
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !src) return undefined;
    let alive = true;
    const probe = document.createElement('video');
    probe.muted = true;
    probe.preload = 'auto';
    probe.src = src;
    const once = (name: string) =>
      new Promise<void>((resolve) => {
        const done = () => resolve();
        probe.addEventListener(name, done, { once: true });
        probe.addEventListener('error', done, { once: true });
        window.setTimeout(done, 3000);
      });
    const run = async () => {
      if (probe.readyState < 2) await once('loadeddata');
      const box = canvas.getBoundingClientRect();
      const context = canvas.getContext('2d');
      if (!alive || !context || !probe.videoWidth || box.width < 2) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(box.width * dpr);
      canvas.height = Math.round(box.height * dpr);
      const cell = box.height * (probe.videoWidth / probe.videoHeight);
      const count = Math.max(1, Math.ceil(box.width / cell));
      const length = Number.isFinite(probe.duration) ? probe.duration : duration;
      for (let i = 0; i < count && alive; i += 1) {
        probe.currentTime = clamp((i + 0.5) * (length / count), 0, Math.max(0, length - 0.05));
        await once('seeked');
        if (!alive) return;
        context.drawImage(probe, i * cell * dpr, 0, cell * dpr, canvas.height);
      }
    };
    void run();
    return () => {
      alive = false;
      probe.removeAttribute('src');
      probe.load();
    };
    // `duration` is only a fallback when the probe reports no duration; the strip is drawn once per
    // source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasRef, src]);
};

interface VideoEditorProps {
  ctrl: Controller;
  item: LibraryItem;
  onClose: () => void;
}

/** Full-window editor for a recorded video. */
export const VideoEditor = ({ ctrl, item, onClose }: VideoEditorProps) => {
  const { t } = useI18n();
  const src = fileUrl(item.filePath, item.rev) || '';
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLCanvasElement | null>(null);
  const initialLength = Math.max(0.5, (item.durationMs || 0) / 1000);
  const [duration, setDuration] = useState(initialLength);
  const [edit, setEdit] = useState<EditState>({ start: 0, end: initialLength, volume: 1, effects: [] });
  const editRef = useRef(edit);
  editRef.current = edit;
  // Undo and redo stacks live in refs; bumping this counter re-renders the toolbar buttons.
  const past = useRef<EditState[]>([]);
  const future = useRef<EditState[]>([]);
  const [, setHistoryVersion] = useState(0);
  // Set once the user moves a trim handle, after which the end point stops following the file length.
  const trimTouched = useRef(false);
  const [tool, setTool] = useState<Tool>('select');
  const [selected, setSelected] = useState<string | null>(null);
  const [typing, setTyping] = useState<string | null>(null);
  // State before the current text edit started, restored if the text ends up empty.
  const typingBefore = useRef<EditState | null>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [aspect, setAspect] = useState(item.width && item.height ? item.width / item.height : 16 / 9);
  const frame = useFittedFrame(stageRef, aspect);
  const [replace, setReplace] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [textColor, setTextColor] = useState(TEXT_COLORS[0]);
  const [textSize, setTextSize] = useState(0.07);
  const [blurStrength, setBlurStrength] = useState(2);
  const drag = useRef<Drag | null>(null);
  // State before a slider drag started; the whole drag becomes one undo step.
  const sliderBefore = useRef<EditState | null>(null);
  const lastVolume = useRef(1);
  const progress = ctrl.compressing[item.id];
  const hasAudio = item.hasAudio !== false;

  // --- History ---
  const pushHistory = useCallback((before: EditState) => {
    past.current.push(before);
    if (past.current.length > 80) past.current.shift();
    future.current = [];
    setHistoryVersion((n) => n + 1);
  }, []);
  const commitEdit = useCallback((next: EditState) => {
    pushHistory(editRef.current);
    setEdit(next);
  }, [pushHistory]);
  const undo = () => {
    const previous = past.current.pop();
    if (!previous) return;
    future.current.push(editRef.current);
    setEdit(previous);
    setHistoryVersion((n) => n + 1);
  };
  const redo = () => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(editRef.current);
    setEdit(next);
    setHistoryVersion((n) => n + 1);
  };
  const updateEffect = (state: EditState, id: string, patch: Partial<Effect>): EditState => ({
    ...state,
    effects: state.effects.map((effect) => (effect.id === id ? { ...effect, ...patch } : effect)),
  });
  const removeEffect = (id: string) => {
    commitEdit({ ...editRef.current, effects: editRef.current.effects.filter((effect) => effect.id !== id) });
    if (selected === id) setSelected(null);
  };

  // --- Playback ---
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    const onMeta = () => {
      if (video.videoWidth && video.videoHeight) setAspect(video.videoWidth / video.videoHeight);
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
        // The duration stored with the capture is approximate. Use the file's own duration unless
        // the user has already moved the trim handles.
        if (!trimTouched.current) setEdit((current) => ({ ...current, end: video.duration }));
      }
    };
    const onSeeked = () => setTime(video.currentTime);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    if (video.readyState >= 1) onMeta();
    return () => {
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
    };
  }, [src]);

  // While playing, loop within the trimmed range.
  useEffect(() => {
    if (!playing) return undefined;
    let raf = 0;
    const tick = () => {
      const video = videoRef.current;
      if (!video) return;
      const { start, end } = editRef.current;
      if (video.currentTime >= end - 0.02 || video.currentTime < start - 0.05) video.currentTime = start;
      setTime(video.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    // HTMLMediaElement.volume is capped at 1, so the preview cannot play a boost above 100 %. The
    // render applies the full value.
    video.volume = clamp(edit.volume, 0, 1);
    video.muted = edit.volume <= 0;
  }, [edit.volume]);

  const seek = (seconds: number) => {
    const video = videoRef.current;
    const at = clamp(seconds, 0, duration);
    if (video) video.currentTime = at;
    setTime(at);
  };
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      const { start, end } = editRef.current;
      if (video.currentTime < start || video.currentTime >= end - 0.05) video.currentTime = start;
      void video.play().catch(() => undefined);
    } else video.pause();
  };

  useFilmstrip(stripRef, src, duration);

  // --- Pointer input on the frame ---
  const pointOn = (event: { clientX: number; clientY: number }, rect: DOMRect) => ({
    x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
    y: clamp((event.clientY - rect.top) / rect.height, 0, 1),
  });

  // Ends text editing. A new text effect left empty is dropped without an undo step; an existing one
  // emptied by the edit is removed as an undoable change.
  const finishTyping = useCallback(() => {
    const id = typing;
    if (!id) return;
    const before = typingBefore.current ?? editRef.current;
    typingBefore.current = null;
    setTyping(null);
    const effect = editRef.current.effects.find((fx) => fx.id === id);
    const isNew = !before.effects.some((fx) => fx.id === id);
    if (!effect || !(effect.text || '').trim()) {
      if (isNew) setEdit(before);
      else {
        pushHistory(before);
        setEdit({ ...editRef.current, effects: editRef.current.effects.filter((fx) => fx.id !== id) });
      }
      setSelected(null);
      return;
    }
    pushHistory(before);
  }, [pushHistory, typing]);

  const onLayerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || rendering) return;
    const layer = layerRef.current;
    if (!layer) return;
    const target = event.target as HTMLElement;
    if (target.closest('textarea')) return;
    if (typing) finishTyping();
    const rect = layer.getBoundingClientRect();
    const at = pointOn(event, rect);
    const element = target.closest<HTMLElement>('[data-fx]');
    const state = editRef.current;
    event.preventDefault();
    if (tool === 'blur' && !element) {
      const id = newEffectId();
      const effect: Effect = { id, kind: 'blur', x: at.x, y: at.y, w: 0, h: 0, start: state.start, end: state.end, size: blurStrength };
      drag.current = { kind: 'draw', id, x0: at.x, y0: at.y, rect, before: state };
      setEdit({ ...state, effects: [...state.effects, effect] });
      setSelected(id);
      return;
    }
    if (tool === 'text' && !element) {
      const id = newEffectId();
      const effect: Effect = {
        id, kind: 'text', x: at.x, y: clamp(at.y - textSize * 0.6, 0, 0.95), w: 0, h: 0,
        start: state.start, end: state.end, text: '', color: textColor, size: textSize,
      };
      typingBefore.current = state;
      setEdit({ ...state, effects: [...state.effects, effect] });
      setSelected(id);
      setTyping(id);
      setTool('select');
      return;
    }
    if (element) {
      const id = element.dataset.fx || '';
      const origin = state.effects.find((effect) => effect.id === id);
      if (!origin) return;
      const onHandle = Boolean(target.closest('[data-handle]')) && selected === id;
      setSelected(id);
      drag.current = { kind: onHandle ? 'resize' : 'move', id, px: event.clientX, py: event.clientY, origin, rect, before: state };
      return;
    }
    setSelected(null);
  };

  // --- Pointer input on the timeline ---
  const timeAt = (event: { clientX: number }, rect: DOMRect) => clamp(((event.clientX - rect.left) / rect.width) * duration, 0, duration);

  const onTrackDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || rendering) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const edge = (event.target as HTMLElement).closest<HTMLElement>('[data-trim]')?.dataset.trim as 'start' | 'end' | undefined;
    if (edge) {
      drag.current = { kind: 'trim', edge, rect, before: editRef.current };
      return;
    }
    drag.current = { kind: 'scrub', rect };
    seek(timeAt(event, rect));
  };

  const onLaneDown = (event: React.PointerEvent<HTMLDivElement>, effect: Effect) => {
    if (event.button !== 0 || rendering) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const target = event.target as HTMLElement;
    const edge = (target.closest<HTMLElement>('[data-edge]')?.dataset.edge as 'start' | 'end' | undefined) ?? 'body';
    setSelected(effect.id);
    if (!target.closest('[data-bar]')) {
      seek(timeAt(event, rect));
      drag.current = { kind: 'scrub', rect };
      return;
    }
    drag.current = { kind: 'bar', id: effect.id, edge, px: event.clientX, origin: effect, rect, before: editRef.current };
  };

  // Drags continue outside the element they started on, so move and up are handled on the window.
  // The listeners are registered once and call through this ref to see the latest render's state.
  const handlers = useRef<{ move: (event: PointerEvent) => void; up: () => void }>({
    move: () => undefined,
    up: () => undefined,
  });
  handlers.current.move = (event: PointerEvent) => {
    const current = drag.current;
    if (!current) return;
    const state = editRef.current;
    if (current.kind === 'draw') {
      const at = pointOn(event, current.rect);
      setEdit(updateEffect(state, current.id, {
        x: Math.min(current.x0, at.x),
        y: Math.min(current.y0, at.y),
        w: Math.abs(at.x - current.x0),
        h: Math.abs(at.y - current.y0),
      }));
    } else if (current.kind === 'move' || current.kind === 'resize') {
      const dx = (event.clientX - current.px) / current.rect.width;
      const dy = (event.clientY - current.py) / current.rect.height;
      const { origin } = current;
      if (current.kind === 'move') {
        setEdit(updateEffect(state, current.id, origin.kind === 'blur'
          ? { x: clamp(origin.x + dx, 0, 1 - origin.w), y: clamp(origin.y + dy, 0, 1 - origin.h) }
          : { x: clamp(origin.x + dx, 0, 0.97), y: clamp(origin.y + dy, 0, 0.97) }));
      } else {
        // Blur regions resize from the corner handle; text scales its font with vertical movement.
        setEdit(updateEffect(state, current.id, origin.kind === 'blur'
          ? { w: clamp(origin.w + dx, 0.02, 1 - origin.x), h: clamp(origin.h + dy, 0.02, 1 - origin.y) }
          : { size: clamp(origin.size + dy / TEXT_LINE_HEIGHT, 0.025, 0.25) }));
      }
    } else if (current.kind === 'trim') {
      trimTouched.current = true;
      const at = timeAt(event, current.rect);
      const next = current.edge === 'start'
        ? { ...state, start: clamp(at, 0, state.end - MIN_CLIP_SECONDS) }
        : { ...state, end: clamp(at, state.start + MIN_CLIP_SECONDS, duration) };
      setEdit(next);
      seek(current.edge === 'start' ? next.start : next.end);
    } else if (current.kind === 'scrub') {
      seek(timeAt(event, current.rect));
    } else if (current.kind === 'bar') {
      const shift = ((event.clientX - current.px) / current.rect.width) * duration;
      const { origin } = current;
      const length = origin.end - origin.start;
      const patch = current.edge === 'body'
        ? { start: clamp(origin.start + shift, 0, duration - length), end: clamp(origin.start + shift, 0, duration - length) + length }
        : current.edge === 'start'
          ? { start: clamp(origin.start + shift, 0, origin.end - 0.2) }
          : { end: clamp(origin.end + shift, origin.start + 0.2, duration) };
      setEdit(updateEffect(state, current.id, patch));
      seek(current.edge === 'end' ? (patch.end ?? origin.end) : (patch.start ?? origin.start));
    }
  };
  handlers.current.up = () => {
    const current = drag.current;
    drag.current = null;
    if (!current || current.kind === 'scrub') return;
    // A blur region smaller than 10 px in either direction is treated as a stray click.
    if (current.kind === 'draw') {
      const effect = editRef.current.effects.find((fx) => fx.id === current.id);
      const tooSmall = !effect || effect.w * current.rect.width < 10 || effect.h * current.rect.height < 10;
      if (tooSmall) {
        setEdit(current.before);
        setSelected(null);
        return;
      }
      pushHistory(current.before);
      setTool('select');
      return;
    }
    if (editRef.current !== current.before) pushHistory(current.before);
  };

  useEffect(() => {
    const move = (event: PointerEvent) => handlers.current.move(event);
    const up = () => handlers.current.up();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  // --- Keyboard ---
  // Registered on every render so the handler sees the current state.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (rendering || isTypingTarget(event.target)) return;
      if (matchesShortcut(event, ctrl.settings.undoShortcut)) {
        event.preventDefault();
        undo();
      } else if (matchesShortcut(event, ctrl.settings.redoShortcut)) {
        event.preventDefault();
        redo();
      } else if (event.key === ' ') {
        event.preventDefault();
        togglePlay();
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selected) {
        event.preventDefault();
        removeEffect(selected);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        if (selected) setSelected(null);
        else if (tool !== 'select') setTool('select');
        else if (ctrl.immersive) ctrl.setImmersive(false);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // --- Saving ---
  const changed =
    edit.start > 0.05 || edit.end < duration - 0.05 || Math.abs(edit.volume - 1) > 0.001 ||
    edit.effects.some((effect) => effect.kind === 'blur' || (effect.text || '').trim());

  const save = async () => {
    if (typing) finishTyping();
    const video = videoRef.current;
    if (!video || !changed || rendering) return;
    video.pause();
    setFailure(null);
    setRendering(true);
    const width = video.videoWidth || item.width;
    const height = video.videoHeight || item.height;
    const state = editRef.current;
    try {
      const result = await ctrl.renderVideoEdit(item, {
        start: state.start,
        end: state.end,
        volume: hasAudio ? state.volume : 1,
        frameWidth: width,
        frameHeight: height,
        blurs: state.effects
          .filter((effect) => effect.kind === 'blur')
          .map((effect) => ({
            x: Math.round(effect.x * width),
            y: Math.round(effect.y * height),
            width: Math.round(effect.w * width),
            height: Math.round(effect.h * height),
            start: effect.start,
            end: effect.end,
            sigma: blurRadius(effect.size, height),
          })),
        overlays: state.effects
          .filter((effect) => effect.kind === 'text' && (effect.text || '').trim())
          .map((effect) => ({ pngBase64: renderText(effect, width, height), start: effect.start, end: effect.end })),
      });
      const kept = await ctrl.keepCompression(item, result, !replace, {
        suffix: '-edited',
        message: 'msg.videoEdited',
        patch: {
          durationMs: Math.round((state.end - state.start) * 1000),
          hasAudio: hasAudio && state.volume > 0,
          edited: true,
        },
      });
      if (!kept) {
        ctrl.discardCompression(result);
        setRendering(false);
        return;
      }
      onClose();
    } catch (error) {
      setRendering(false);
      const reason = errorMessage(error, '?');
      // A render cancelled by the user is not an error worth showing.
      if (!/canceled/i.test(reason)) setFailure(reason);
    }
  };

  // --- Selection and toolbar state ---
  const selectedEffect = edit.effects.find((effect) => effect.id === selected) ?? null;
  const showText = selectedEffect?.kind === 'text' || (!selectedEffect && tool === 'text');
  const showBlur = selectedEffect?.kind === 'blur' || (!selectedEffect && tool === 'blur');
  // Slider changes apply live; `commitLiveChange` records the whole drag as one undo step.
  const previewSelectedChange = (patch: Partial<Effect>) => {
    if (!selectedEffect) return;
    if (!sliderBefore.current) sliderBefore.current = editRef.current;
    setEdit(updateEffect(editRef.current, selectedEffect.id, patch));
  };
  const commitLiveChange = () => {
    if (sliderBefore.current && sliderBefore.current !== editRef.current) pushHistory(sliderBefore.current);
    sliderBefore.current = null;
  };
  const hint: MessageKey = selectedEffect
    ? 'veditor.hint.effect'
    : tool === 'blur'
      ? 'veditor.hint.blur'
      : tool === 'text'
        ? 'veditor.hint.text'
        : 'veditor.hint.select';
  const timePercent = (seconds: number) => `${(clamp(seconds / duration, 0, 1) * 100).toFixed(3)}%`;

  return (
    <div className="dc-annotation-backdrop" role="dialog" aria-modal="true">
      <div className={cx('dc-annotation-editor dc-ve', rendering && 'is-rendering')}>
        <div className="dc-annotation-toolbar">
          <div className="dc-annotation-title" title={captureName(item, '')}>{t('veditor.title')}</div>
          <div className="dc-annotation-tool-group">
            {([
              ['select', IconCursor, 'veditor.select'],
              ['blur', IconDrop, 'veditor.blur'],
              ['text', IconText, 'veditor.text'],
            ] as Array<[Tool, typeof IconCursor, MessageKey]>).map(([key, Icon, label]) => (
              <button
                key={key}
                type="button"
                className={tool === key ? 'active' : ''}
                onClick={() => {
                  if (typing) finishTyping();
                  setTool(key);
                  if (key !== 'select') setSelected(null);
                }}
              >
                <Icon size={15} />
                <span>{t(label)}</span>
              </button>
            ))}
          </div>

          {showText && (
            <div className="dc-ve__context">
              <span className="dc-ve__swatches" role="radiogroup" aria-label={t('veditor.color')}>
                {TEXT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    role="radio"
                    aria-checked={(selectedEffect?.color ?? textColor) === color}
                    style={{ '--swatch': color } as React.CSSProperties}
                    onClick={() => {
                      setTextColor(color);
                      if (selectedEffect) commitEdit(updateEffect(editRef.current, selectedEffect.id, { color }));
                    }}
                  />
                ))}
              </span>
              <label className="dc-annotation-range">
                <span>{t('veditor.size')}</span>
                <input
                  className="dc-slider"
                  type="range"
                  min={0.025}
                  max={0.2}
                  step={0.005}
                  value={selectedEffect?.size ?? textSize}
                  style={{ '--fill': `${(((selectedEffect?.size ?? textSize) - 0.025) / 0.175) * 100}%` } as React.CSSProperties}
                  onChange={(event) => {
                    const size = Number(event.target.value);
                    setTextSize(size);
                    previewSelectedChange({ size });
                  }}
                  onPointerUp={commitLiveChange}
                  onKeyUp={commitLiveChange}
                  onBlur={commitLiveChange}
                />
              </label>
            </div>
          )}
          {showBlur && (
            <div className="dc-ve__context">
              <span className="dc-ve__label">{t('veditor.strength')}</span>
              <Segmented
                label={t('veditor.strength')}
                value={String(selectedEffect?.size ?? blurStrength)}
                options={[
                  { value: '1', label: t('veditor.light') },
                  { value: '2', label: t('veditor.medium') },
                  { value: '3', label: t('veditor.strong') },
                ]}
                onChange={(value) => {
                  const size = Number(value);
                  setBlurStrength(size);
                  if (selectedEffect) commitEdit(updateEffect(editRef.current, selectedEffect.id, { size }));
                }}
              />
            </div>
          )}
          {selectedEffect && (
            <IconButton label={t('veditor.delete')} className="is-danger" onClick={() => removeEffect(selectedEffect.id)}>
              <IconTrash />
            </IconButton>
          )}

          <span className="dc-annotation-spacer" />

          <div className={cx('dc-ve__volume', !hasAudio && 'is-off')} title={hasAudio ? t('veditor.volume') : t('veditor.noAudio')}>
            <IconButton
              label={t('veditor.volume')}
              disabled={!hasAudio}
              onClick={() => {
                if (edit.volume > 0) {
                  lastVolume.current = edit.volume;
                  commitEdit({ ...edit, volume: 0 });
                } else commitEdit({ ...edit, volume: lastVolume.current || 1 });
              }}
            >
              {edit.volume > 0 && hasAudio ? <IconVolume /> : <IconMute />}
            </IconButton>
            <input
              className="dc-slider"
              type="range"
              min={0}
              max={2}
              step={0.05}
              disabled={!hasAudio}
              value={edit.volume}
              aria-label={t('veditor.volume')}
              style={{ '--fill': `${(edit.volume / 2) * 100}%` } as React.CSSProperties}
              onChange={(event) => {
                if (!sliderBefore.current) sliderBefore.current = editRef.current;
                setEdit({ ...editRef.current, volume: Number(event.target.value) });
              }}
              onPointerUp={commitLiveChange}
              onKeyUp={commitLiveChange}
              onBlur={commitLiveChange}
            />
            <span className="dc-mono">{Math.round(edit.volume * 100)} %</span>
          </div>

          <IconButton label={`${t('editor.undo')} (${ctrl.settings.undoShortcut})`} onClick={undo} disabled={past.current.length === 0}>
            <IconUndo />
          </IconButton>
          <IconButton label={`${t('editor.redo')} (${ctrl.settings.redoShortcut})`} onClick={redo} disabled={future.current.length === 0}>
            <IconRedo />
          </IconButton>
          <label className="dc-annotation-replace">
            <Toggle label={t('veditor.replace')} checked={replace} onChange={setReplace} />
            <span>{t('veditor.replace')}</span>
          </label>
          <Button variant="primary" size="sm" disabled={!changed} busy={rendering} onClick={() => void save()}>
            {replace ? t('veditor.save') : t('veditor.saveCopy')}
          </Button>
          <IconButton
            label={t('player.fullscreen')}
            onClick={() => ctrl.setImmersive(!ctrl.immersive)}
            active={ctrl.immersive}
          >
            <IconExpand />
          </IconButton>
          <button type="button" className="dc-close" onClick={onClose} aria-label={t('common.close')}>
            <IconClose size={14} />
          </button>
        </div>

        <div className={cx('dc-ve__stage', `is-${tool}`)} ref={stageRef}>
          <video
            ref={videoRef}
            className="dc-ve__video"
            src={src}
            preload="auto"
            playsInline
            style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}
          />
          <div
            className="dc-ve__layer"
            ref={layerRef}
            style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}
            onPointerDown={onLayerDown}
            onDoubleClick={(event) => {
              const element = (event.target as HTMLElement).closest<HTMLElement>('[data-fx]');
              const effect = edit.effects.find((fx) => fx.id === element?.dataset.fx);
              if (effect?.kind === 'text') {
                typingBefore.current = editRef.current;
                setSelected(effect.id);
                setTyping(effect.id);
              }
            }}
          >
            {edit.effects.map((effect) => {
              const showing = time >= effect.start - 0.001 && time <= effect.end + 0.001;
              const isSelected = selected === effect.id;
              if (!showing && !isSelected) return null;
              if (effect.kind === 'blur') {
                return (
                  <div
                    key={effect.id}
                    data-fx={effect.id}
                    className={cx('dc-ve__blur', isSelected && 'is-selected', !showing && 'is-off')}
                    style={{
                      left: `${effect.x * 100}%`,
                      top: `${effect.y * 100}%`,
                      width: `${effect.w * 100}%`,
                      height: `${effect.h * 100}%`,
                      backdropFilter: showing ? `blur(${blurRadius(effect.size, frame.height).toFixed(1)}px)` : undefined,
                    }}
                  >
                    {isSelected && <span className="dc-ve__handle" data-handle />}
                  </div>
                );
              }
              const size = effect.size * frame.height;
              return (
                <div
                  key={effect.id}
                  data-fx={effect.id}
                  className={cx('dc-ve__text', isSelected && 'is-selected', !showing && 'is-off')}
                  style={{
                    left: `${effect.x * 100}%`,
                    top: `${effect.y * 100}%`,
                    fontSize: size,
                    color: effect.color,
                    textShadow: textOutline(size, effect.color),
                  }}
                >
                  {typing === effect.id ? (
                    <textarea
                      autoFocus
                      value={effect.text}
                      placeholder={t('veditor.placeholder')}
                      rows={Math.max(1, (effect.text || '').split('\n').length)}
                      style={{
                        width: `${Math.max(6, ...(effect.text || '').split('\n').map((line) => line.length + 1))}ch`,
                        color: effect.color,
                        textShadow: textOutline(size, effect.color),
                      }}
                      onChange={(event) => setEdit(updateEffect(editRef.current, effect.id, { text: event.target.value }))}
                      onBlur={finishTyping}
                      onPointerDown={(event) => event.stopPropagation()}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Escape') {
                          event.preventDefault();
                          finishTyping();
                        }
                      }}
                    />
                  ) : (
                    effect.text
                  )}
                  {isSelected && typing !== effect.id && <span className="dc-ve__handle" data-handle />}
                </div>
              );
            })}
          </div>

          {rendering && (
            <div className="dc-ve__render">
              <strong>{t('veditor.rendering')}</strong>
              <span className="dc-ve__renderbar">
                <span style={{ transform: `scaleX(${progress ?? 0})` }} />
              </span>
              <span className="dc-mono">{Math.round((progress ?? 0) * 100)} %</span>
              <Button size="sm" onClick={() => ctrl.cancelCompression(item)}>
                {t('common.cancel')}
              </Button>
            </div>
          )}
          {failure && !rendering && (
            <p className="dc-ve__failure" onClick={() => setFailure(null)}>
              {t('veditor.failed', { reason: failure })}
            </p>
          )}
        </div>

        <div className="dc-ve__bottom">
          <div className="dc-ve__transport">
            <IconButton label={t(playing ? 'player.pause' : 'player.play')} onClick={togglePlay}>
              {playing ? <IconPause /> : <IconPlay />}
            </IconButton>
            <span className="dc-mono dc-ve__clock">
              {clock(Math.max(0, time - edit.start))} <em>/ {clock(edit.end - edit.start)}</em>
            </span>
            <span className="dc-ve__hint">{t(hint)}</span>
          </div>

          <div className="dc-ve__timeline">
            <div className="dc-ve__row">
              <span className="dc-ve__name">
                <IconScissors size={13} />
                {t('veditor.trim')}
              </span>
              <div className="dc-ve__track" onPointerDown={onTrackDown}>
                <canvas className="dc-ve__strip" ref={stripRef} />
                <span className="dc-ve__shade" style={{ left: 0, width: timePercent(edit.start) }} />
                <span className="dc-ve__shade" style={{ left: timePercent(edit.end), right: 0 }} />
                <span className="dc-ve__trim" style={{ left: timePercent(edit.start), width: timePercent(edit.end - edit.start) }}>
                  <span className="dc-ve__grip dc-ve__grip--start" data-trim="start" />
                  <span className="dc-ve__grip dc-ve__grip--end" data-trim="end" />
                </span>
                <span className="dc-ve__playhead" style={{ left: timePercent(time) }} />
              </div>
              <span />
            </div>
            {edit.effects
              .filter((effect) => effect.kind === 'blur' || effect.text || typing === effect.id)
              .map((effect) => (
                <div key={effect.id} className={cx('dc-ve__row dc-ve__row--lane', selected === effect.id && 'is-selected')}>
                  <button type="button" className="dc-ve__name" onClick={() => setSelected(effect.id)}>
                    {effect.kind === 'blur' ? <IconDrop size={13} /> : <IconText size={13} />}
                    <span>{effect.kind === 'blur' ? t('veditor.blur') : effect.text || t('veditor.text')}</span>
                  </button>
                  <div className="dc-ve__lane" onPointerDown={(event) => onLaneDown(event, effect)}>
                    <span className="dc-ve__shade" style={{ left: 0, width: timePercent(edit.start) }} />
                    <span className="dc-ve__shade" style={{ left: timePercent(edit.end), right: 0 }} />
                    <span className="dc-ve__bar" data-bar style={{ left: timePercent(effect.start), width: timePercent(effect.end - effect.start) }}>
                      <span data-edge="start" />
                      <span data-edge="end" />
                    </span>
                    <span className="dc-ve__playhead" style={{ left: timePercent(time) }} />
                  </div>
                  <IconButton label={t('veditor.delete')} className="is-danger" onClick={() => removeEffect(effect.id)}>
                    <IconTrash size={13} />
                  </IconButton>
                </div>
              ))}
          </div>
        </div>
      </div>
    </div>
  );
};
