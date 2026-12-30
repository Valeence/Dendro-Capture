// Library view. Captures are grouped by date and can be searched by recognized text, source app or
// window title, and date. Opening a capture shows it in the viewer dialog, which builds out of its
// card.
import React, { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Controller } from '../controller';
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCloud,
  IconCopy,
  IconEdit,
  IconExpand,
  IconExternal,
  IconFolder,
  IconImage,
  IconMore,
  IconPlay,
  IconSaveAs,
  IconSearch,
  IconText,
  IconTrash,
  IconVideo,
  IconZoom,
  IconShrink,
} from '@dendro/components/icons';
import {
  BusyCube,
  Button,
  Dialog,
  IconButton,
  Keys,
  Menu,
  Tag,
  TextButton,
  cx,
  isDialogOpen,
  useRetained,
  type MenuItem,
} from '@dendro/components/ui';
import { VideoPlayer } from '../components/VideoPlayer';
import { GIF_EXPORT_MAX_DURATION_MS } from '../lib/constants';
import { dateLocale, fullDate, relativeTime, useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import { absorbInto } from '@dendro/lib/motion';
import { fileUrl } from '../lib/native';
import { searchLibrary, type KindFilter, type SearchHit } from '../lib/search';
import type { Language, LibraryItem } from '../lib/types';
import { captureName, dataUrl, durationLabel, fileSizeLabel, formatLabel, isHeavy, isVideo, onlineUrl } from '../lib/util';
import { CompressPanel } from './Compress';

/** Cards rendered per batch; more are added as the list scrolls. */
const PAGE_SIZE = 60;
const DAY_MS = 86_400_000;
/** Cards past this index share the last entrance delay, so long lists do not wait to appear. */
const MAX_STAGGER = 18;

/** Translation key for the kind of capture (video, or the image capture mode). */
const captureKindKey = (item: LibraryItem): MessageKey =>
  isVideo(item) ? 'capture.kind.video' : (`capture.mode.${item.mode}` as MessageKey);

/** Date group heading (today, yesterday, this week, or the month and year). */
const groupLabel = (iso: string, language: Language, t: (key: MessageKey) => string): string => {
  const date = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (day === today) return t('library.group.today');
  if (day === today - DAY_MS) return t('library.group.yesterday');
  if (day > today - 7 * DAY_MS) return t('library.group.week');
  const label = date.toLocaleDateString(dateLocale(language), { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
};

const FIELD_LABELS = { text: 'library.match.text', app: 'library.match.app', window: 'library.match.window' } as const;

interface CardProps {
  hit: SearchHit;
  index: number;
  onOpen: (id: string, origin: Element | null) => void;
}

const Card = React.memo(({ hit, index, onOpen }: CardProps) => {
  const { t, language } = useI18n();
  const { item, snippet } = hit;
  const video = isVideo(item);
  const thumb = fileUrl(item.thumbPath, item.rev);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  return (
    <button
      type="button"
      className="dc-card"
      style={{ '--i': Math.min(index, MAX_STAGGER) } as React.CSSProperties}
      onClick={() => onOpen(item.id, thumbRef.current)}
    >
      <span className="dc-card__thumb" ref={thumbRef}>
        {thumb ? <img src={thumb} alt="" loading="lazy" decoding="async" draggable={false} /> : video ? <IconVideo size={22} /> : <IconImage size={22} />}
        {video && (
          <span className="dc-card__badge">
            <IconPlay size={9} />
            {durationLabel(item.durationMs)}
          </span>
        )}
        {!item.fileExists && onlineUrl(item) && (
          <span className="dc-card__badge dc-card__badge--left">
            <IconCloud size={11} />
          </span>
        )}
      </span>
      <span className="dc-card__copy">
        <strong>{captureName(item, t(captureKindKey(item)))}</strong>
        <small className="dc-mono">
          {relativeTime(item.capturedAt, language)} ·{' '}
          {item.fileSize > 0 ? `${formatLabel(item)} · ${fileSizeLabel(item.fileSize, language)}` : `${item.width} × ${item.height}`}
        </small>
        {snippet && (
          <span className="dc-card__snippet">
            <em>{t(FIELD_LABELS[snippet.field])}</em>
            {snippet.before}
            <mark>{snippet.match}</mark>
            {snippet.after}
          </span>
        )}
      </span>
    </button>
  );
});
Card.displayName = 'Card';

interface LibraryViewProps {
  ctrl: Controller;
  onOpenViewer: (id: string, origin: Element | null, ids: string[]) => void;
}

export const LibraryView = ({ ctrl, onOpenViewer }: LibraryViewProps) => {
  const { t, language } = useI18n();
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [focused, setFocused] = useState(false);
  const deferredQuery = useDeferredValue(query);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const hits = useMemo(() => searchLibrary(ctrl.library, deferredQuery, kind), [ctrl.library, deferredQuery, kind]);
  const searching = deferredQuery.trim().length > 0;
  const ids = useMemo(() => hits.map((hit) => hit.item.id), [hits]);

  useEffect(() => {
    setLimit(PAGE_SIZE);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [deferredQuery, kind]);

  // Render another batch when the sentinel after the last card is within 600 px of the visible list.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setLimit((value) => value + PAGE_SIZE);
      },
      { root, rootMargin: '600px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hits.length]);

  // Ctrl+K or Ctrl+F focuses the search field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && (event.key === 'k' || event.key === 'f')) {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const open = (id: string, origin: Element | null) => onOpenViewer(id, origin, ids);

  const groups = useMemo(() => {
    const shown = hits.slice(0, limit);
    if (searching) return [{ label: '', hits: shown }];
    const result: Array<{ label: string; hits: SearchHit[] }> = [];
    for (const hit of shown) {
      const label = groupLabel(hit.item.capturedAt, language, t);
      const last = result[result.length - 1];
      if (last && last.label === label) last.hits.push(hit);
      else result.push({ label, hits: [hit] });
    }
    return result;
    // `t` changes together with `language`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits, language, limit, searching]);

  const filters: Array<{ id: KindFilter; label: MessageKey }> = [
    { id: 'all', label: 'library.filter.all' },
    { id: 'image', label: 'library.filter.images' },
    { id: 'video', label: 'library.filter.videos' },
    { id: 'text', label: 'library.filter.text' },
  ];
  const hints: MessageKey[] = ['library.hint.today', 'library.hint.yesterday', 'library.hint.week', 'library.hint.video'];
  const count = searching
    ? hits.length === 1 ? t('library.results.one') : t('library.results', { count: hits.length })
    : hits.length === 1 ? t('library.count.one') : t('library.count', { count: hits.length });

  return (
    <section className="dc-library">
      <header className="dc-library__head">
        <label className={cx('dc-search', focused && 'is-focused')}>
          <IconSearch size={16} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder={t('library.search')}
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.stopPropagation();
                setQuery('');
              } else if (event.key === 'Enter' && hits[0]) {
                open(hits[0].item.id, scrollRef.current?.querySelector('.dc-card__thumb') ?? null);
              }
            }}
          />
          {query ? (
            <button type="button" className="dc-search__clear" onClick={() => setQuery('')} aria-label={t('common.close')}>
              <IconClose size={12} />
            </button>
          ) : (
            <Keys shortcut="Ctrl+K" />
          )}
          <span className="dc-search__scan" />
        </label>
        <div className="dc-library__bar">
          <div className="dc-chips" role="radiogroup">
            {filters.map((filter) => (
              <button
                key={filter.id}
                type="button"
                role="radio"
                aria-checked={kind === filter.id}
                className={cx('dc-chip', kind === filter.id && 'is-on')}
                onClick={() => setKind(filter.id)}
              >
                {t(filter.label)}
              </button>
            ))}
          </div>
          {!query && (
            <div className="dc-hints">
              {hints.map((hint) => (
                <button key={hint} type="button" className="dc-mono" onClick={() => setQuery(t(hint))}>
                  {t(hint)}
                </button>
              ))}
            </div>
          )}
          <span className="dc-mono dc-library__count">
            {ctrl.indexing ? (
              <>
                <BusyCube />
                {t('library.indexing', ctrl.indexing)}
              </>
            ) : (
              count
            )}
          </span>
        </div>
      </header>

      <div className="dc-library__scroll" ref={scrollRef}>
        {hits.length === 0 ? (
          <div className="dc-blank">
            {searching ? (
              <>
                <h2>
                  {t('library.none.title')} <q>{deferredQuery.trim()}</q>
                </h2>
                <p>{t('library.none.lead')}</p>
              </>
            ) : ctrl.libraryLoaded ? (
              <>
                <IconImage size={28} />
                <h2>{t('library.empty.title')}</h2>
                <p>{t('library.empty.lead')}</p>
              </>
            ) : (
              <BusyCube />
            )}
          </div>
        ) : (
          <div key={`${deferredQuery}|${kind}`} className="dc-library__groups">
            {groups.map((group, groupIndex) => (
              <section key={group.label || 'results'} className="dc-group">
                {group.label && <h2 className="dc-mono">{group.label}</h2>}
                <div className="dc-grid">
                  {group.hits.map((hit, index) => (
                    <Card key={hit.item.id} hit={hit} index={groupIndex === 0 ? index : MAX_STAGGER} onOpen={open} />
                  ))}
                </div>
              </section>
            ))}
            <div ref={sentinelRef} className="dc-library__sentinel" />
          </div>
        )}
      </div>
    </section>
  );
};

// --- Viewer ---

export interface ViewerState {
  id: string;
  /** Captures the arrow keys step through, in display order. */
  ids: string[];
  /** Element the viewer opens out of (the clicked card or frame). */
  origin: Element | null;
}

interface ViewerProps {
  ctrl: Controller;
  state: ViewerState | null;
  onNavigate: (id: string) => void;
  onClose: () => void;
}

/**
 * Zoom and pan for the viewer image. A click toggles between fit and full size, keeping the clicked
 * point under the pointer; a drag pans the zoomed image.
 */
const useZoomPan = () => {
  const [zoomed, setZoomed] = useState(false);
  const [panning, setPanning] = useState(false);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const pictureRef = useRef<HTMLImageElement | null>(null);
  // Current press on the frame, with the scroll position it started from.
  const press = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  // Clicked point relative to the image (rx, ry) and to the frame (px, py), applied after zooming in.
  const anchor = useRef<{ rx: number; ry: number; px: number; py: number } | null>(null);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const picture = pictureRef.current;
    const at = anchor.current;
    anchor.current = null;
    if (!zoomed || !frame || !picture || !at) return;
    frame.scrollLeft = picture.offsetLeft + at.rx * picture.offsetWidth - at.px;
    frame.scrollTop = picture.offsetTop + at.ry * picture.offsetHeight - at.py;
  }, [zoomed]);

  const onPress = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const frame = event.currentTarget;
    press.current = { x: event.clientX, y: event.clientY, left: frame.scrollLeft, top: frame.scrollTop, moved: false };
    frame.setPointerCapture(event.pointerId);
  };
  const onDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = press.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.moved && Math.hypot(dx, dy) < 5) return;
    start.moved = true;
    if (!zoomed) return;
    setPanning(true);
    event.currentTarget.scrollLeft = start.left - dx;
    event.currentTarget.scrollTop = start.top - dy;
  };
  const onRelease = (event: React.PointerEvent<HTMLDivElement>, canZoom: boolean) => {
    const start = press.current;
    press.current = null;
    setPanning(false);
    if (!start || start.moved || !canZoom) return;
    const picture = pictureRef.current;
    const frame = frameRef.current;
    if (!zoomed && picture && frame) {
      const box = picture.getBoundingClientRect();
      const around = frame.getBoundingClientRect();
      anchor.current = {
        rx: Math.max(0, Math.min(1, (event.clientX - box.left) / Math.max(1, box.width))),
        ry: Math.max(0, Math.min(1, (event.clientY - box.top) / Math.max(1, box.height))),
        px: event.clientX - around.left,
        py: event.clientY - around.top,
      };
    }
    setZoomed((value) => !value);
  };
  const onCancel = () => {
    press.current = null;
    setPanning(false);
  };

  return { zoomed, setZoomed, panning, frameRef, pictureRef, onPress, onDrag, onRelease, onCancel };
};

interface ViewerDetailsProps {
  ctrl: Controller;
  item: LibraryItem;
  online: string | undefined;
  /** The full-resolution image is available (in memory or on disk). */
  hasFull: boolean;
  heavy: boolean;
  reading: boolean;
  onCompress: () => void;
}

/** Title, facts, file details and recognized text shown beside the viewer media. */
const ViewerDetails = ({ ctrl, item, online, hasFull, heavy, reading, onCompress }: ViewerDetailsProps) => {
  const { t, language } = useI18n();
  const video = isVideo(item);
  const kind = t(captureKindKey(item));
  const fileName = item.filePath ? item.filePath.split(/[\\/]/).pop() : undefined;
  return (
    <div className="dc-viewer__scroll">
      <h2>{captureName(item, kind)}</h2>
      <p className="dc-viewer__date">{fullDate(item.capturedAt, language)}</p>
      <div className="dc-viewer__facts">
        {item.fileSize > 0 && (
          <Tag className={cx(heavy && 'is-heavy')}>
            {formatLabel(item)} · {fileSizeLabel(item.fileSize, language)}
          </Tag>
        )}
        <Tag>{item.width} × {item.height}</Tag>
        {video && <Tag>{durationLabel(item.durationMs)}</Tag>}
        <Tag>{kind}</Tag>
      </div>
      {heavy && (
        <p className="dc-viewer__heavy">
          {t('viewer.heavy')}
          <TextButton onClick={onCompress}>{t('action.compress')}</TextButton>
        </p>
      )}

      <dl className="dc-viewer__list">
        {item.appName && (
          <>
            <dt>{t('viewer.source')}</dt>
            <dd>{item.appName}</dd>
          </>
        )}
        {item.fileExists && item.filePath && (
          <>
            <dt>{t('viewer.file')}</dt>
            <dd>
              {item.cached ? (
                <span title={item.filePath}>{fileName}</span>
              ) : (
                <button type="button" className="dc-viewer__path" onClick={() => ctrl.revealItem(item)} title={item.filePath}>
                  {fileName}
                </button>
              )}
            </dd>
          </>
        )}
        {item.fileSize > 0 && (
          <>
            <dt>{t('viewer.weight')}</dt>
            <dd>
              {fileSizeLabel(item.fileSize, language)} · {formatLabel(item)}
            </dd>
          </>
        )}
        {online && (
          <>
            <dt>{t('viewer.sentTo')}</dt>
            <dd>
              <button type="button" className="dc-viewer__path" onClick={() => ctrl.openOnline(item)}>
                {t(item.assetUrl ? 'dest.dendroApi' : item.discordMessageUrl ? 'dest.discord' : 'dest.googleDrive')}
                <IconExternal size={10} />
              </button>
            </dd>
          </>
        )}
      </dl>

      {!video && (
        <div className="dc-viewer__text">
          <div className="dc-viewer__texthead">
            <span className="dc-mono">{t('viewer.text')}</span>
            {item.ocrText ? (
              <TextButton onClick={() => ctrl.copyText(item.ocrText || '')}>{t('viewer.text.copy')}</TextButton>
            ) : hasFull && !reading ? (
              <TextButton onClick={() => void ctrl.readItemText(item)}>{t('action.readText')}</TextButton>
            ) : null}
          </div>
          {reading ? (
            <p className="dc-viewer__muted">
              <BusyCube /> {t('viewer.text.reading')}
            </p>
          ) : item.ocrText ? (
            <pre>{item.ocrText}</pre>
          ) : (
            <p className="dc-viewer__muted">{t(item.ocrState === 'none' ? 'viewer.text.none' : 'viewer.text.pending')}</p>
          )}
        </div>
      )}
    </div>
  );
};

/** Full-size capture viewer with metadata and actions, opened from the library or the home view. */
export const Viewer = ({ ctrl, state, onNavigate, onClose }: ViewerProps) => {
  const { t } = useI18n();
  const { zoomed, setZoomed, panning, frameRef, pictureRef, onPress, onDrag, onRelease, onCancel } = useZoomPan();
  const [confirming, setConfirming] = useState(false);
  const copyRef = useRef<HTMLButtonElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const compressRef = useRef<HTMLButtonElement | null>(null);
  const [compressing, setCompressing] = useState(false);
  const found = state
    ? ctrl.library.find((entry) => entry.id === state.id) ?? (ctrl.latest?.item.id === state.id ? ctrl.latest.item : null)
    : null;
  const item = useRetained(found);
  const open = Boolean(state && found);

  const index = state ? state.ids.indexOf(state.id) : -1;
  const previous = state && index > 0 ? state.ids[index - 1] : null;
  const next = state && index >= 0 && index < state.ids.length - 1 ? state.ids[index + 1] : null;

  useEffect(() => {
    setZoomed(false);
    setConfirming(false);
    setCompressing(false);
  }, [state?.id]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      // Leave the arrow keys to a dialog opened over the viewer (compression).
      if (isDialogOpen(2)) return;
      if (event.key === 'ArrowLeft' && previous) onNavigate(previous);
      else if (event.key === 'ArrowRight' && next) onNavigate(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, onNavigate, open, previous]);

  // Close the viewer when its capture is deleted.
  useEffect(() => {
    if (state && !found) onClose();
  }, [found, onClose, state]);

  if (!item) return null;
  const video = isVideo(item);
  const inMemory = ctrl.latest?.item.id === item.id ? ctrl.latest.pngBase64 : undefined;
  const hasFull = Boolean(inMemory) || item.fileExists;
  const online = onlineUrl(item);
  const reading = ctrl.reading.includes(item.id);
  const full = inMemory ? dataUrl(inMemory) : fileUrl(item.fileExists ? item.filePath : item.thumbPath, item.rev);

  const heavy = item.fileExists && isHeavy(item);
  const canCompress = item.fileExists && !ctrl.compressing[item.id];

  // Less frequent actions sit in a menu so the action row keeps a fixed width; with every button
  // visible it overflowed the side panel and pushed the delete button out of view.
  const moreActions: MenuItem[] = [
    {
      id: 'compress',
      label: t('action.compress'),
      icon: <IconShrink size={14} />,
      disabled: !canCompress,
      onSelect: () => setCompressing(true),
    },
    ...(item.fileExists && !item.cached
      ? [{ id: 'folder', label: t('action.showInFolder'), icon: <IconFolder size={14} />, onSelect: () => ctrl.revealItem(item) }]
      : []),
    ...(video && item.fileExists && (item.durationMs || 0) <= GIF_EXPORT_MAX_DURATION_MS
      ? [{ id: 'gif', label: t('action.exportGif'), icon: <IconPlay size={14} />, onSelect: () => void ctrl.exportGif(item) }]
      : []),
    ...(!video && !item.ocrText && hasFull
      ? [{
          id: 'read',
          label: t('action.readText'),
          icon: <IconText size={14} />,
          disabled: reading,
          onSelect: () => void ctrl.readItemText(item),
        }]
      : []),
  ];

  const close = () => {
    ctrl.setImmersive(false);
    onClose();
  };
  // Escape leaves full screen first, then closes the viewer.
  const dismiss = () => {
    if (ctrl.immersive) ctrl.setImmersive(false);
    else close();
  };

  return (
    <>
      <Dialog
        open={open && compressing}
        onClose={() => setCompressing(false)}
        origin={() => compressRef.current}
        label={t('compress.title')}
        className="dc-compressdialog"
      >
        {compressing && <CompressPanel ctrl={ctrl} item={item} onDone={() => setCompressing(false)} />}
      </Dialog>
      <Dialog open={open} onClose={dismiss} origin={() => state?.origin} bare className="dc-viewer">
        <div className="dc-viewer__media">
          {video ? (
            item.fileExists && item.filePath ? (
              <VideoPlayer src={fileUrl(item.filePath, item.rev) || ''} poster={fileUrl(item.thumbPath, item.rev)} videoRef={videoRef} />
            ) : (
              <img src={fileUrl(item.thumbPath, item.rev)} alt="" draggable={false} />
            )
          ) : (
            <div
              className={cx('dc-viewer__canvas', zoomed && 'is-zoomed', panning && 'is-panning')}
              ref={frameRef}
              onPointerDown={onPress}
              onPointerMove={onDrag}
              onPointerUp={(event) => onRelease(event, hasFull)}
              onPointerCancel={onCancel}
            >
              <img key={item.id} ref={pictureRef} src={full} alt="" draggable={false} />
            </div>
          )}
          {!hasFull && (
            <p className="dc-viewer__note">
              {t(online ? 'viewer.onlineOnly' : 'viewer.missing')}
              {online && (
                <TextButton onClick={() => ctrl.openOnline(item)}>
                  {t('viewer.openOnline')}
                  <IconExternal size={10} />
                </TextButton>
              )}
            </p>
          )}
          {previous && (
            <button type="button" className="dc-viewer__nav dc-viewer__nav--prev" onClick={() => onNavigate(previous)} aria-label={t('viewer.previous')}>
              <IconChevronLeft size={18} />
            </button>
          )}
          {next && (
            <button type="button" className="dc-viewer__nav dc-viewer__nav--next" onClick={() => onNavigate(next)} aria-label={t('viewer.next')}>
              <IconChevronRight size={18} />
            </button>
          )}
        </div>

        <aside className="dc-viewer__side">
          <div className="dc-viewer__bar">
            <span className="dc-mono">
              {index >= 0 && state ? `${String(index + 1).padStart(2, '0')} / ${String(state.ids.length).padStart(2, '0')}` : ''}
            </span>
            {!video && hasFull && (
              <IconButton label={t(zoomed ? 'viewer.fit' : 'viewer.zoom')} onClick={() => setZoomed((value) => !value)} active={zoomed}>
                <IconZoom />
              </IconButton>
            )}
            <IconButton label={t('player.fullscreen')} onClick={() => ctrl.setImmersive(!ctrl.immersive)} active={ctrl.immersive}>
              <IconExpand />
            </IconButton>
            <button type="button" className="dc-close" onClick={close} aria-label={t('common.close')} data-autofocus>
              <IconClose size={14} />
            </button>
          </div>

          <ViewerDetails
            ctrl={ctrl}
            item={item}
            online={online}
            hasFull={hasFull}
            heavy={heavy}
            reading={reading}
            onCompress={() => setCompressing(true)}
          />

          <div className="dc-viewer__actions">
            {confirming ? (
              <div className="dc-viewer__confirm">
                <strong>{t('viewer.delete.title')}</strong>
                <p>{t('viewer.delete.body')}</p>
                <div>
                  <Button size="sm" onClick={() => setConfirming(false)}>
                    {t('common.cancel')}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => void ctrl.deleteItem(item)}>
                    {t('viewer.delete.confirm')}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <Button
                  ref={copyRef}
                  variant="primary"
                  size="sm"
                  icon={<IconCopy size={14} />}
                  disabled={!hasFull}
                  onClick={() => {
                    // Animate the image (or the current video frame) into the button as copy feedback.
                    absorbInto(video ? videoRef.current : pictureRef.current, copyRef.current);
                    void ctrl.copyItem(item);
                  }}
                >
                  {t(video ? 'action.copyVideo' : 'action.copy')}
                </Button>
                <IconButton
                  label={t(video ? 'veditor.title' : 'action.edit')}
                  disabled={!hasFull}
                  onClick={() => {
                    close();
                    void ctrl.openEditor(item);
                  }}
                >
                  <IconEdit />
                </IconButton>
                <IconButton label={t('action.saveAs')} disabled={!hasFull} onClick={() => void ctrl.saveItemAs(item)}>
                  <IconSaveAs />
                </IconButton>
                <Menu
                  items={moreActions}
                  align="right"
                  placement="up"
                  trigger={({ toggle, open, ref }) => (
                    <IconButton
                      label={t('action.more')}
                      onClick={toggle}
                      active={open || compressing}
                      aria-expanded={open}
                      ref={(node) => {
                        (ref as React.MutableRefObject<HTMLButtonElement | null>).current = node;
                        compressRef.current = node;
                      }}
                    >
                      <IconMore />
                    </IconButton>
                  )}
                />
                <span className="dc-viewer__spacer" />
                <IconButton label={t('action.delete')} className="is-danger" onClick={() => setConfirming(true)}>
                  <IconTrash />
                </IconButton>
              </>
            )}
          </div>
        </aside>
      </Dialog>
    </>
  );
};
