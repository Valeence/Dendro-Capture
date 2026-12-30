// Control bar shown in its own always-on-top window while a recording runs. Content protection
// keeps the bar out of the recorded video.
import { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { IconClose, IconMute, IconPause, IconPlay, IconStop, IconVolume } from '@dendro/components/icons';
import { cx } from '@dendro/components/ui';
import { translate } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import { invoke } from '../lib/native';
import type { Language, VideoRecordingProblem } from '../lib/types';
import { clamp, durationLabel } from '../lib/util';

export const RecordingControls = () => {
  // This window runs without the controller or the i18n provider, so the recording parameters and
  // the language arrive in the URL query.
  const params = new URLSearchParams(window.location.search);
  const id = params.get('recordingId') || '';
  const mode = params.get('mode') === 'fullscreen' ? 'fullscreen' : 'area';
  const durationMs = clamp(Number(params.get('durationMs')) || 10_000, 1_000, 120_000);
  const hasAudio = params.get('hasAudio') === '1';
  const language: Language = params.get('lang') === 'fr' ? 'fr' : 'en';
  const t = (key: MessageKey, vars?: Record<string, string | number>) => translate(language, key, vars);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(!hasAudio);
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    document.documentElement.classList.add('dc-recbar-page');
    const win = getCurrentWindow();
    void win.setAlwaysOnTop(true).catch(() => undefined);
    void win.setContentProtected(true).catch(() => undefined);
    const close = (event: { payload: VideoRecordingProblem | { id: string } }) => {
      if (event.payload.id === id) void win.close().catch(() => undefined);
    };
    const subscriptions = [
      listen<{ id: string }>('video-recording-finished', close),
      listen<VideoRecordingProblem>('video-recording-cancelled', close),
      listen<VideoRecordingProblem>('video-recording-error', close),
    ];
    return () => {
      subscriptions.forEach((subscription) => void subscription.then((unlisten) => unlisten()).catch(() => undefined));
    };
  }, [id]);

  // Elapsed time is tracked locally for the label and progress bar; it stops while paused.
  useEffect(() => {
    if (paused) return undefined;
    const timer = window.setInterval(() => setElapsedMs((current) => Math.min(durationMs, current + 250)), 250);
    return () => window.clearInterval(timer);
  }, [durationMs, paused]);

  const togglePause = () => {
    const next = !paused;
    setPaused(next);
    void invoke('set_video_recording_paused', { id, paused: next }).catch(() => undefined);
  };
  const toggleMute = () => {
    if (!hasAudio) return;
    const next = !muted;
    setMuted(next);
    void invoke('set_video_recording_audio_muted', { id, muted: next }).catch(() => undefined);
  };
  const stop = () => void invoke('stop_video_recording', { id }).catch(() => undefined);
  const cancel = async () => {
    await invoke('cancel_video_recording', { id }).catch(() => undefined);
    await getCurrentWindow().close().catch(() => undefined);
  };

  const progress = Math.min(100, (elapsedMs / durationMs) * 100);
  return (
    <div className={cx('dc-recbar', paused && 'is-paused')} data-tauri-drag-region>
      <span className="dc-recbar__dot" />
      <span className="dc-recbar__copy" data-tauri-drag-region>
        <strong data-tauri-drag-region>{t(paused ? 'rec.paused' : mode === 'fullscreen' ? 'rec.screen' : 'rec.area')}</strong>
        <small className="dc-mono" data-tauri-drag-region>
          {durationLabel(elapsedMs)} / {durationLabel(durationMs)} · {t('rec.left', { time: durationLabel(durationMs - elapsedMs) })}
        </small>
      </span>
      <button type="button" onClick={toggleMute} disabled={!hasAudio} title={t(!hasAudio ? 'rec.noAudio' : muted ? 'rec.unmute' : 'rec.mute')}>
        {hasAudio && !muted ? <IconVolume size={14} /> : <IconMute size={14} />}
      </button>
      <button type="button" onClick={togglePause} title={t(paused ? 'rec.resume' : 'rec.pause')}>
        {paused ? <IconPlay size={14} /> : <IconPause size={14} />}
      </button>
      <button type="button" className="is-stop" onClick={stop} title={t('rec.stop')}>
        <IconStop size={14} />
      </button>
      <button type="button" onClick={() => void cancel()} title={t('rec.cancel')}>
        <IconClose size={14} />
      </button>
      <span className="dc-recbar__progress" style={{ transform: `scaleX(${progress / 100})` }} />
    </div>
  );
};
