// Compression dialog content. Images are compressed at every level as soon as the panel opens so
// the resulting sizes can be compared; videos take longer, so only the chosen level is encoded, on
// request. Results are temporary files until the user keeps one; the others are deleted on unmount.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Controller } from '../controller';
import { Button, Segmented, cx } from '@dendro/components/ui';
import { useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import type { CompressLevel, CompressResult, LibraryItem } from '../lib/types';
import { errorMessage, fileSizeLabel, formatLabel, isVideo } from '../lib/util';

const IMAGE_LEVELS: CompressLevel[] = ['lossless', 'palette', 'jpeg'];
const VIDEO_LEVELS: CompressLevel[] = ['high', 'balanced', 'small'];
/** Downscale targets for the longest side, offered when the capture is larger. */
const RESOLUTIONS = [2560, 1920, 1280];

type Outcome = { state: 'running' } | { state: 'done'; result: CompressResult } | { state: 'failed'; reason: string };

interface CompressPanelProps {
  ctrl: Controller;
  item: LibraryItem;
  /** Called once a compressed version has been kept, with the resulting item. */
  onDone: (kept: LibraryItem | null) => void;
}

export const CompressPanel = ({ ctrl, item, onDone }: CompressPanelProps) => {
  const { t, language } = useI18n();
  const video = isVideo(item);
  const levels = video ? VIDEO_LEVELS : IMAGE_LEVELS;
  const longest = Math.max(item.width, item.height);
  const resolutions = RESOLUTIONS.filter((value) => value < longest);
  const [resolution, setResolution] = useState<string>('original');
  const [level, setLevel] = useState<CompressLevel>(video ? 'balanced' : 'palette');
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [saving, setSaving] = useState(false);
  // Every temporary file produced so far, so the ones not kept can be deleted on unmount.
  const written = useRef<CompressResult[]>([]);
  const kept = useRef<string | null>(null);
  // Incremented to discard the results of runs started before a resolution change or unmount.
  const runGeneration = useRef(0);
  const maxDimension = resolution === 'original' ? null : Number(resolution);
  const outcomeKey = (value: CompressLevel) => `${value}@${resolution}`;

  const run = (value: CompressLevel) => {
    const generation = runGeneration.current;
    const slot = outcomeKey(value);
    setOutcomes((current) => ({ ...current, [slot]: { state: 'running' } }));
    ctrl
      .compressItem(item, value, maxDimension)
      .then((result) => {
        written.current.push(result);
        if (generation !== runGeneration.current) return;
        setOutcomes((current) => ({ ...current, [slot]: { state: 'done', result } }));
      })
      .catch((error) => {
        if (generation !== runGeneration.current) return;
        setOutcomes((current) => ({ ...current, [slot]: { state: 'failed', reason: errorMessage(error, '?') } }));
      });
  };

  // For images, compress at every level for the selected resolution so the sizes can be compared.
  useEffect(() => {
    if (video) return;
    runGeneration.current += 1;
    for (const value of IMAGE_LEVELS) if (!outcomes[outcomeKey(value)]) run(value);
    // Only re-run when the resolution changes; levels already measured at it are reused.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolution, video]);

  // On unmount, cancel a video encode that is still running and delete every file not kept.
  useEffect(
    () => () => {
      runGeneration.current += 1;
      if (video) ctrl.cancelCompression(item);
      for (const result of written.current) if (result.tempPath !== kept.current) ctrl.discardCompression(result);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const percent = useMemo(
    () => new Intl.NumberFormat(language === 'fr' ? 'fr-FR' : 'en-GB', { style: 'percent', maximumFractionDigits: 0 }),
    [language],
  );
  const chosen = outcomes[outcomeKey(level)];
  const ready = chosen?.state === 'done' && chosen.result.size < chosen.result.originalSize ? chosen.result : null;
  const running = Object.values(outcomes).some((outcome) => outcome.state === 'running');
  const progress = ctrl.compressing[item.id];

  const keep = async (asCopy: boolean) => {
    if (!ready || saving) return;
    setSaving(true);
    kept.current = ready.tempPath;
    const next = await ctrl.keepCompression(item, ready, asCopy);
    if (!next) {
      kept.current = null;
      setSaving(false);
      return;
    }
    onDone(next);
  };

  return (
    <div className="dc-compress">
      <p className="dc-compress__now">
        <span className="dc-mono">{t('compress.now')}</span>
        <strong>
          {formatLabel(item)} · {fileSizeLabel(item.fileSize, language)}
        </strong>
        <span className="dc-mono">
          {item.width} × {item.height}
        </span>
      </p>

      {resolutions.length > 0 && (
        <div className="dc-compress__row">
          <span>{t('compress.resolution')}</span>
          <Segmented
            label={t('compress.resolution')}
            value={resolution}
            options={[
              { value: 'original', label: t('compress.original') },
              ...resolutions.map((value) => ({ value: String(value), label: `${value} px` })),
            ]}
            onChange={(value) => {
              if (running && video) return;
              setResolution(value);
            }}
          />
        </div>
      )}

      <div className="dc-compress__levels" role="radiogroup">
        {levels.map((value, index) => {
          const outcome = outcomes[outcomeKey(value)];
          const selected = value === level;
          const result = outcome?.state === 'done' ? outcome.result : null;
          const gain = result ? 1 - result.size / Math.max(1, result.originalSize) : 0;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={selected}
              className={cx('dc-compress__level', selected && 'is-selected')}
              style={{ '--i': index } as React.CSSProperties}
              disabled={video && running}
              onClick={() => setLevel(value)}
            >
              <span className="dc-compress__copy">
                <strong>{t(`compress.${value}` as MessageKey)}</strong>
                <small>{t(`compress.${value}.body` as MessageKey)}</small>
              </span>
              <span className="dc-compress__size">
                {outcome?.state === 'running' ? (
                  video && progress !== undefined ? (
                    <span className="dc-mono">{percent.format(progress)}</span>
                  ) : (
                    <small className="dc-compress__measuring">{t('compress.computing')}</small>
                  )
                ) : result ? (
                  <>
                    <strong>{fileSizeLabel(result.size, language)}</strong>
                    <small className={cx(gain <= 0 && 'is-none')}>
                      {gain > 0.005 ? t('compress.saved', { percent: percent.format(gain) }) : t('compress.bigger')}
                    </small>
                  </>
                ) : outcome?.state === 'failed' ? (
                  <small className="is-none" title={outcome.reason}>
                    {t('compress.failed')}
                  </small>
                ) : null}
              </span>
              {outcome?.state === 'running' && video && (
                <span className="dc-compress__bar" style={{ transform: `scaleX(${progress ?? 0})` }} />
              )}
              <span className="dc-choice__cube" />
            </button>
          );
        })}
      </div>

      <footer className="dc-compress__actions">
        {video && !ready ? (
          <>
            {running && (
              <Button onClick={() => ctrl.cancelCompression(item)}>{t('common.cancel')}</Button>
            )}
            <Button variant="primary" arrow={!running} busy={running} onClick={() => run(level)}>
              {running ? t('compress.running', { percent: percent.format(progress ?? 0) }) : t('compress.start')}
            </Button>
          </>
        ) : (
          <>
            <Button disabled={!ready} busy={saving} onClick={() => void keep(true)}>
              {t('compress.copy')}
            </Button>
            <Button variant="primary" disabled={!ready || saving} onClick={() => void keep(false)}>
              {t('compress.replace')}
            </Button>
          </>
        )}
      </footer>
    </div>
  );
};
