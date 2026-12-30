// Home view. Shows the latest capture (or a voxel illustration while there is none) next to the four
// capture actions and the current save destination.
import React, { useRef, useState } from 'react';
import type { Controller } from '../controller';
import { CubeStage } from '@dendro/components/CubeStage';
import {
  IconArea,
  IconArrowRight,
  IconChevronRight,
  IconCopy,
  IconEdit,
  IconExternal,
  IconFolder,
  IconLibrary,
  IconMore,
  IconMute,
  IconPlay,
  IconRecordArea,
  IconRecordScreen,
  IconSaveAs,
  IconScreen,
  IconTrash,
  IconVideo,
  IconVolume,
  IconShrink,
  IconWarning,
} from '@dendro/components/icons';
import { Dialog, IconButton, Keys, Menu, Tag, cx, type MenuItem } from '@dendro/components/ui';
import { VideoPlayer } from '../components/VideoPlayer';
import { CompressPanel } from './Compress';
import { GIF_EXPORT_MAX_DURATION_MS, VIDEO_FRAME_RATE } from '../lib/constants';
import { relativeTime, useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import { absorbInto } from '@dendro/lib/motion';
import { fileUrl } from '../lib/native';
import { captureName, dataUrl, durationLabel, fileSizeLabel, formatLabel, isVideo, onlineUrl, shortPath } from '../lib/util';

interface CaptureViewProps {
  ctrl: Controller;
  onOpenViewer: (id: string, origin: Element | null) => void;
  onOpenSettings: () => void;
}

export const CaptureView = ({ ctrl, onOpenViewer, onOpenSettings }: CaptureViewProps) => {
  const { t, language } = useI18n();
  const { settings, latest } = ctrl;
  const frameRef = useRef<HTMLButtonElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const [compressing, setCompressing] = useState(false);
  const item = latest?.item ?? null;
  const video = isVideo(item);

  const actions: Array<{ icon: React.ReactNode; label: MessageKey; hint: MessageKey; shortcut: string; run: () => void }> = [
    { icon: <IconArea size={18} />, label: 'capture.area', hint: 'capture.area.hint', shortcut: settings.areaShortcut, run: () => void ctrl.startAreaCapture() },
    { icon: <IconScreen size={18} />, label: 'capture.screen', hint: 'capture.screen.hint', shortcut: settings.fullscreenShortcut, run: () => void ctrl.startScreen('image', 'window') },
    { icon: <IconRecordArea size={18} />, label: 'capture.recordArea', hint: 'capture.recordArea.hint', shortcut: settings.videoAreaShortcut, run: () => void ctrl.startAreaRecording() },
    { icon: <IconRecordScreen size={18} />, label: 'capture.recordScreen', hint: 'capture.recordScreen.hint', shortcut: settings.videoFullscreenShortcut, run: () => void ctrl.startScreen('video', 'window') },
  ];

  const media = (() => {
    if (!item) return null;
    if (video) {
      const src = item.fileExists ? fileUrl(item.filePath, item.rev) : undefined;
      const poster = fileUrl(item.thumbPath, item.rev);
      if (src) return <VideoPlayer src={src} poster={poster} videoRef={videoRef} />;
      return poster ? <img src={poster} alt="" draggable={false} /> : <IconVideo size={40} />;
    }
    const src = latest?.pngBase64 ? dataUrl(latest.pngBase64) : fileUrl(item.fileExists ? item.filePath : item.thumbPath, item.rev);
    return src ? <img src={src} alt="" draggable={false} /> : null;
  })();

  const more: MenuItem[] = item
    ? [
        { id: 'library', label: t('action.openLibrary'), icon: <IconLibrary size={14} />, onSelect: () => onOpenViewer(item.id, frameRef.current) },
        ...(video
          ? [{
              id: 'gif',
              label: t('action.exportGif'),
              icon: <IconPlay size={14} />,
              disabled: !item.fileExists || (item.durationMs || 0) > GIF_EXPORT_MAX_DURATION_MS,
              onSelect: () => void ctrl.exportGif(item),
            }]
          : []),
        { id: 'folder', label: t('action.showInFolder'), icon: <IconFolder size={14} />, disabled: !item.fileExists || item.cached, onSelect: () => ctrl.revealItem(item) },
        {
          id: 'compress',
          label: t('action.compress'),
          icon: <IconShrink size={14} />,
          disabled: !item.fileExists || item.fileSize === 0 || Boolean(ctrl.compressing[item.id]),
          onSelect: () => setCompressing(true),
        },
        { id: 'delete', label: t('action.delete'), icon: <IconTrash size={14} />, danger: true, onSelect: () => void ctrl.deleteItem(item) },
      ]
    : [];

  return (
    <section className="dc-capture">
      <div className="dc-stage">
        {item ? (
          <div className="dc-latest" key={item.id}>
            <header className="dc-latest__head">
              <span className="dc-mono">{t('capture.latest')}</span>
              <strong title={captureName(item, '')}>{captureName(item, t(video ? 'capture.kind.video' : `capture.mode.${item.mode}` as MessageKey))}</strong>
              <span className="dc-mono dc-latest__time">{relativeTime(item.capturedAt, language)}</span>
            </header>
            {video && item.fileExists ? (
              <div className="dc-latest__frame dc-latest__frame--video">{media}</div>
            ) : (
              <button
                type="button"
                className="dc-latest__frame"
                ref={frameRef}
                onClick={() => onOpenViewer(item.id, frameRef.current)}
                aria-label={t('action.openLibrary')}
              >
                {/* Keyed on the capture count so the reveal animation replays for each new capture. */}
                <span className="dc-latest__print" key={ctrl.captureCount}>
                  {media}
                </span>
                {video && (
                  <span className="dc-playbadge">
                    <IconPlay size={16} />
                  </span>
                )}
              </button>
            )}
            <footer className="dc-latest__foot">
              <div className="dc-latest__facts">
                <Tag>{item.width} × {item.height}</Tag>
                {item.fileSize > 0 && (
                  <Tag>
                    {formatLabel(item)} · {fileSizeLabel(item.fileSize, language)}
                  </Tag>
                )}
                {video ? <Tag>{durationLabel(item.durationMs)}</Tag> : <Tag>{t('capture.copiedPng')}</Tag>}
                {item.ocrText ? <Tag>OCR</Tag> : null}
              </div>
              <div className="dc-latest__tools">
                <IconButton
                  label={t(video ? 'action.copyVideo' : 'action.copy')}
                  disabled={video && !item.fileExists}
                  onClick={(event) => {
                    absorbInto(video ? videoRef.current : frameRef.current?.querySelector('img'), event.currentTarget);
                    void ctrl.copyItem(item);
                  }}
                >
                  <IconCopy />
                </IconButton>
                <IconButton
                  label={t(video ? 'veditor.title' : 'action.edit')}
                  onClick={() => void ctrl.openEditor(item)}
                  disabled={video ? !item.fileExists : !latest?.pngBase64 && !item.fileExists}
                >
                  <IconEdit />
                </IconButton>
                <IconButton label={t('action.saveAs')} onClick={() => void ctrl.saveItemAs(item)} disabled={!latest?.pngBase64 && !item.fileExists}>
                  <IconSaveAs />
                </IconButton>
                {onlineUrl(item) && (
                  <IconButton label={t('action.openOnline')} onClick={() => ctrl.openOnline(item)}>
                    <IconExternal />
                  </IconButton>
                )}
                <Menu
                  items={more}
                  placement="up"
                  trigger={({ toggle, open, ref }) => (
                    <IconButton
                      label={t('action.more')}
                      onClick={toggle}
                      active={open}
                      ref={(node) => {
                        (ref as React.MutableRefObject<HTMLButtonElement | null>).current = node;
                        moreRef.current = node;
                      }}
                      aria-expanded={open}
                    >
                      <IconMore />
                    </IconButton>
                  )}
                />
              </div>
            </footer>
          </div>
        ) : (
          <div className="dc-empty">
            <CubeStage form="camera" flash={ctrl.captureCount} />
            <h1>{t('capture.empty.title')}</h1>
            <p>
              {/* Translate with a placeholder, then split on it to put a <Keys> element in its place. */}
              {t('capture.empty.lead', { shortcut: '\u0000' })
                .split('\u0000')
                .map((part, index) => (
                  <React.Fragment key={index}>
                    {index > 0 && <Keys shortcut={settings.areaShortcut} />}
                    {part}
                  </React.Fragment>
                ))}
            </p>
          </div>
        )}
      </div>

      <aside className="dc-side">
        <ol className="dc-actions">
          {actions.map((action, index) => (
            <li key={action.label} style={{ '--i': index } as React.CSSProperties}>
              <button type="button" onClick={action.run} disabled={ctrl.captureBusy} title={t(action.hint)}>
                <span className="dc-mono dc-actions__n">0{index + 1}</span>
                <span className="dc-actions__icon">{action.icon}</span>
                <span className="dc-actions__copy">
                  <strong>{t(action.label)}</strong>
                  <Keys shortcut={action.shortcut} />
                </span>
                <IconArrowRight className="dc-arrow" size={14} />
              </button>
            </li>
          ))}
        </ol>

        <div className="dc-side__foot">
          <button type="button" className={cx('dc-dest', !ctrl.destinationReady && 'is-warning')} onClick={onOpenSettings}>
            <span className="dc-mono">{t('capture.savingTo')}</span>
            <span className="dc-dest__value">
              {!ctrl.destinationReady && <IconWarning size={13} />}
              <strong>{t(`dest.${settings.destination}` as MessageKey)}</strong>
              {settings.destination === 'local' && ctrl.libraryConfig ? (
                <code title={ctrl.libraryConfig.libraryDir}>{shortPath(ctrl.libraryConfig.libraryDir, 26)}</code>
              ) : null}
              {!ctrl.destinationReady ? <small>{t('common.notConnected')}</small> : null}
            </span>
            <IconChevronRight size={12} />
          </button>
          <div className="dc-recnote">
            <span className="dc-mono">
              {t('capture.video.max', { duration: durationLabel(settings.videoDurationSeconds * 1000) })} · {VIDEO_FRAME_RATE} fps
            </span>
            <button
              type="button"
              className={cx('dc-recnote__audio', settings.videoSystemAudio && 'is-on')}
              onClick={() => ctrl.updateSettings({ videoSystemAudio: !settings.videoSystemAudio })}
            >
              {settings.videoSystemAudio ? <IconVolume size={13} /> : <IconMute size={13} />}
              {t(settings.videoSystemAudio ? 'capture.audio.on' : 'capture.audio.off')}
            </button>
          </div>
        </div>
      </aside>
      {item && (
        <Dialog
          open={compressing}
          onClose={() => setCompressing(false)}
          origin={() => moreRef.current}
          label={t('compress.title')}
          className="dc-compressdialog"
        >
          {compressing && <CompressPanel ctrl={ctrl} item={item} onDone={() => setCompressing(false)} />}
        </Dialog>
      )}
    </section>
  );
};
