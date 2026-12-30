import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '../lib/i18n';
import { mediaTimeLabel } from '../lib/util';
import { IconExpand, IconMute, IconPause, IconPlay, IconVolume } from '@dendro/components/icons';
import { cx } from '@dendro/components/ui';

interface VideoPlayerProps {
  src: string;
  poster?: string;
  /** Receives the `<video>` element, for example for the copy animation that needs the current frame. */
  videoRef?: React.MutableRefObject<HTMLVideoElement | null>;
}

/** Video element with custom controls (play/pause, seek, mute, fullscreen). */
export const VideoPlayer = ({ src, poster, videoRef: outerRef }: VideoPlayerProps) => {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    const sync = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
      setTime(Number.isFinite(video.currentTime) ? video.currentTime : 0);
      setMuted(video.muted);
      setPaused(video.paused);
    };
    const events = ['loadedmetadata', 'durationchange', 'timeupdate', 'volumechange', 'play', 'pause', 'ended'];
    sync();
    events.forEach((name) => video.addEventListener(name, sync));
    return () => events.forEach((name) => video.removeEventListener(name, sync));
  }, [src]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };

  const toggleFullscreen = async () => {
    const player = playerRef.current;
    if (!player) return;
    if (document.fullscreenElement) {
      await document.exitFullscreen?.().catch(() => undefined);
      return;
    }
    await player.requestFullscreen?.().catch(() => undefined);
  };

  const bounded = duration > 0 ? Math.min(time, duration) : 0;
  const progress = duration > 0 ? (bounded / duration) * 100 : 0;

  return (
    <div className="dc-player" ref={playerRef}>
      <video
        ref={(node) => {
          videoRef.current = node;
          if (outerRef) outerRef.current = node;
        }}
        src={src}
        poster={poster}
        playsInline
        preload="metadata"
        onClick={togglePlay}
      />
      <button
        type="button"
        className={cx('dc-player__big', paused && 'is-shown')}
        onClick={togglePlay}
        aria-label={t(paused ? 'player.play' : 'player.pause')}
      >
        <IconPlay size={22} />
      </button>
      <div className="dc-player__bar">
        <button type="button" onClick={togglePlay} aria-label={t(paused ? 'player.play' : 'player.pause')}>
          {paused ? <IconPlay size={14} /> : <IconPause size={14} />}
        </button>
        <span className="dc-mono">
          {mediaTimeLabel(bounded)} / {mediaTimeLabel(duration)}
        </span>
        <input
          className="dc-slider"
          type="range"
          min={0}
          max={duration || 0}
          step={0.05}
          value={bounded}
          disabled={!duration}
          aria-label="Position"
          style={{ '--fill': `${progress}%` } as React.CSSProperties}
          onChange={(event) => {
            const video = videoRef.current;
            if (!video) return;
            video.currentTime = Number(event.currentTarget.value);
            setTime(video.currentTime);
          }}
        />
        <button
          type="button"
          onClick={() => {
            const video = videoRef.current;
            if (video) video.muted = !video.muted;
          }}
          aria-label={t(muted ? 'player.unmute' : 'player.mute')}
        >
          {muted ? <IconMute size={14} /> : <IconVolume size={14} />}
        </button>
        <button type="button" onClick={() => void toggleFullscreen()} aria-label={t('player.fullscreen')}>
          <IconExpand size={14} />
        </button>
      </div>
    </div>
  );
};
