// Settings view. The index on the left shows every section or a single one; each row pairs a title
// and an optional description with one control.
import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Controller } from '../controller';
import { FlagEn, FlagFr, IconCheck, IconExternal, IconFolder } from '@dendro/components/icons';
import { Button, Dialog, Keys, Segmented, Slider, TextButton, Toggle, cx, useHoverPlate, useRetained } from '@dendro/components/ui';
import { APP_VERSION, DENDRO_WEBSITE_URL, MAX_VIDEO_DURATION_SECONDS } from '../lib/constants';
import { useI18n } from '../lib/i18n';
import { blockTransition } from '@dendro/lib/motion';
import type { MessageKey } from '../lib/locales/en';
import type { ShortcutField, UploadDestination } from '../lib/types';
import { durationLabel } from '../lib/util';
import { SERVICES, ServicePanel } from './ServiceSetup';

type SectionId = 'storage' | 'capture' | 'shortcuts' | 'recording' | 'general';
const SECTIONS: SectionId[] = ['storage', 'capture', 'shortcuts', 'recording', 'general'];
/** Index entry, either every section or a single one. */
type Shown = 'all' | SectionId;
const INDEX: Shown[] = ['all', ...SECTIONS];

interface RowProps {
  title: string;
  body?: string;
  children?: React.ReactNode;
  /** Places the control below the text instead of beside it. */
  stacked?: boolean;
}

const Row = ({ title, body, children, stacked }: RowProps) => (
  <div className={cx('dc-row', stacked && 'dc-row--stacked')}>
    <div className="dc-row__copy">
      <strong>{title}</strong>
      {body && <p>{body}</p>}
    </div>
    {children && <div className="dc-row__control">{children}</div>}
  </div>
);

/** Global capture shortcuts, also listed at the end of the first-run setup. */
export const CAPTURE_SHORTCUTS: Array<{ field: ShortcutField; label: MessageKey }> = [
  { field: 'areaShortcut', label: 'capture.area' },
  { field: 'fullscreenShortcut', label: 'capture.screen' },
  { field: 'videoAreaShortcut', label: 'capture.recordArea' },
  { field: 'videoFullscreenShortcut', label: 'capture.recordScreen' },
];
const EDITOR_SHORTCUTS: Array<{ field: ShortcutField; label: MessageKey }> = [
  { field: 'undoShortcut', label: 'editor.undo' },
  { field: 'redoShortcut', label: 'editor.redo' },
];

/**
 * Shows the current shortcut for `field`. Clicking it puts the controller in recording mode, which
 * assigns the next key combination pressed; clicking again cancels.
 */
export const ShortcutButton = ({ ctrl, field }: { ctrl: Controller; field: ShortcutField }) => {
  const { t } = useI18n();
  const recording = ctrl.recordingShortcut === field;
  return (
    <button
      type="button"
      className={cx('dc-shortcut', recording && 'is-recording')}
      onClick={() => ctrl.setRecordingShortcut(recording ? null : field)}
    >
      {recording ? (
        <>
          <span>{t('settings.shortcut.record')}</span>
          <small className="dc-mono">{t('settings.shortcut.hint')}</small>
        </>
      ) : (
        <Keys shortcut={ctrl.settings[field]} />
      )}
    </button>
  );
};

const ShortcutRow = ({ ctrl, field, label }: { ctrl: Controller; field: ShortcutField; label: MessageKey }) => {
  const { t } = useI18n();
  return (
    <Row title={t(label)}>
      <ShortcutButton ctrl={ctrl} field={field} />
      <TextButton onClick={() => ctrl.resetShortcut(field)}>{t('settings.shortcut.reset')}</TextButton>
    </Row>
  );
};

interface SettingsViewProps {
  ctrl: Controller;
  /** Section to show on its own when the view opens, for example storage from the status button. */
  focus?: SectionId | null;
}

export const SettingsView = ({ ctrl, focus }: SettingsViewProps) => {
  const { t, language, setLanguage } = useI18n();
  const { settings } = ctrl;
  const [shown, setShown] = useState<Shown>(focus ?? 'all');
  const [service, setService] = useState<UploadDestination | null>(null);
  const serviceOrigin = useRef<Element | null>(null);
  const shownService = useRetained(service);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { containerRef, plateRef } = useHoverPlate('button', 'y');
  const online = settings.destination !== 'local';

  // Swap the visible sections behind a block transition, which hides the content change and the
  // scroll reset.
  const show = (next: Shown) => {
    const area = scrollRef.current;
    if (next === shown || !area) return;
    blockTransition(area, () => {
      flushSync(() => setShown(next));
      area.scrollTop = 0;
    });
  };

  useEffect(() => {
    if (focus) {
      setShown(focus);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
  }, [focus]);

  const changeFolder = async () => {
    const picked = await ctrl.pickLibraryFolder();
    if (picked) await ctrl.setLibraryFolder(picked);
  };

  const delay = settings.delaySeconds;
  const activeIndex = INDEX.indexOf(shown);
  const has = (id: SectionId) => shown === 'all' || shown === id;

  return (
    <section className="dc-settings">
      <nav className="dc-settings__index" ref={containerRef as React.RefObject<HTMLElement>}>
        <span className="dc-settings__plate" ref={plateRef} />
        <span className="dc-settings__cube" style={{ '--i': activeIndex } as React.CSSProperties} />
        {INDEX.map((id) => (
          <button key={id} type="button" className={cx(shown === id && 'is-active')} onClick={() => show(id)}>
            {t(`settings.${id}` as MessageKey)}
          </button>
        ))}
        <p className="dc-settings__about">
          <span className="dc-mono">{t('settings.about.version', { version: APP_VERSION })}</span>
          <span>{t('settings.about.made')}</span>
          <TextButton onClick={() => ctrl.openLink(DENDRO_WEBSITE_URL)}>
            {t('settings.about.website')}
            <IconExternal size={10} />
          </TextButton>
        </p>
      </nav>

      <div className="dc-settings__scroll" ref={scrollRef}>
        {has('storage') && (
        <section data-section="storage" className="dc-section">
          <h2>{t('settings.storage')}</h2>
          <Row title={t('settings.storage.mode')}>
            <Segmented
              label={t('settings.storage.mode')}
              value={online ? 'online' : 'local'}
              options={[
                { value: 'local', label: t('settings.storage.mode.local') },
                { value: 'online', label: t('settings.storage.mode.online') },
              ]}
              onChange={(value) => {
                if (value === 'local') ctrl.updateSettings({ destination: 'local' });
                else {
                  // Use the first connected service, or the first in the list if none is connected.
                  const ready = SERVICES.find((item) => ctrl.serviceReady(item.id));
                  ctrl.updateSettings({ destination: (ready ?? SERVICES[0]).id });
                }
              }}
            />
          </Row>
          <Row title={t('settings.storage.folder')} body={t('settings.storage.folder.body')} stacked>
            <div className="dc-folderbox">
              <IconFolder size={16} />
              <code>{ctrl.libraryConfig?.libraryDir ?? '...'}</code>
              <TextButton onClick={() => void changeFolder()}>{t('common.change')}</TextButton>
              <TextButton onClick={ctrl.openLibraryFolder}>{t('common.open')}</TextButton>
            </div>
          </Row>
          {ctrl.libraryConfig?.previousAvailable && (
            <Row title={t('settings.storage.previous')} body={t('settings.storage.previous.body')}>
              <TextButton disabled={!!ctrl.busy} onClick={()=>void ctrl.importDendro()}>
                {t(ctrl.busy==='library-import'?'msg.importing':'settings.storage.import')}
              </TextButton>
            </Row>
          )}
          <div className={cx('dc-fold', online && 'is-open')}>
            <div>
              <Row title={t('settings.storage.services')} stacked>
                <ul className="dc-services">
                  {SERVICES.map((item) => {
                    const ready = ctrl.serviceReady(item.id);
                    const inUse = settings.destination === item.id;
                    return (
                      <li key={item.id} className={cx(inUse && 'is-current')}>
                        <span className="dc-services__icon">{item.icon}</span>
                        <span className="dc-services__copy">
                          <strong>{t(item.name)}</strong>
                          <small>{ready ? t('common.connected') : t(item.tagline)}</small>
                        </span>
                        {inUse ? (
                          <span className="dc-services__current">
                            <IconCheck size={12} />
                            {t('settings.storage.inUse')}
                          </span>
                        ) : (
                          ready && (
                            <TextButton onClick={() => ctrl.updateSettings({ destination: item.id })}>{t('settings.storage.use')}</TextButton>
                          )
                        )}
                        <Button
                          size="sm"
                          onClick={(event) => {
                            serviceOrigin.current = event.currentTarget;
                            setService(item.id);
                          }}
                        >
                          {ready ? t('common.manage') : t('common.setUp')}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </Row>
              <Row title={t('settings.storage.keepCopy')} body={t('settings.storage.keepCopy.body')}>
                <Toggle label={t('settings.storage.keepCopy')} checked={settings.keepLocalCopy} onChange={(value) => ctrl.updateSettings({ keepLocalCopy: value })} />
              </Row>
              <Row title={t('settings.storage.openAfter')} body={t('settings.storage.openAfter.body')}>
                <Toggle label={t('settings.storage.openAfter')} checked={settings.openAfterUpload} onChange={(value) => ctrl.updateSettings({ openAfterUpload: value })} />
              </Row>
            </div>
          </div>
        </section>
        )}

        {has('capture') && (
        <section data-section="capture" className="dc-section">
          <h2>{t('settings.capture')}</h2>
          <Row title={t('settings.capture.ocr')} body={t('settings.capture.ocr.body')}>
            <Toggle label={t('settings.capture.ocr')} checked={settings.ocrEnabled} onChange={(value) => ctrl.updateSettings({ ocrEnabled: value })} />
          </Row>
          <Row title={t('settings.capture.show')} body={t('settings.capture.show.body')}>
            <Toggle label={t('settings.capture.show')} checked={settings.showAfterCapture} onChange={(value) => ctrl.updateSettings({ showAfterCapture: value })} />
          </Row>
          <Row title={t('settings.capture.freeze')} body={t('settings.capture.freeze.body')}>
            <Toggle label={t('settings.capture.freeze')} checked={settings.freezeSelection} onChange={(value) => ctrl.updateSettings({ freezeSelection: value })} />
          </Row>
          <Row title={t('settings.capture.hide')} body={t('settings.capture.hide.body')}>
            <Toggle label={t('settings.capture.hide')} checked={settings.hideDuringCapture} onChange={(value) => ctrl.updateSettings({ hideDuringCapture: value })} />
          </Row>
          <Row title={t('settings.capture.delay')} body={t('settings.capture.delay.body')}>
            <span className="dc-mono dc-row__value">
              {delay === 0 ? t('settings.capture.delay.off') : `${Number.isInteger(delay) ? delay : delay.toFixed(1)} s`}
            </span>
            <Slider label={t('settings.capture.delay')} min={0} max={10} step={0.5} value={delay} onChange={(value) => ctrl.updateSettings({ delaySeconds: value })} />
          </Row>
          <Row title={t('settings.capture.quality')} body={t('settings.capture.quality.body')}>
            <span className="dc-mono dc-row__value">{Math.round(settings.qualityScale * 100)} %</span>
            <Slider label={t('settings.capture.quality')} min={0.25} max={1} step={0.05} value={settings.qualityScale} onChange={(value) => ctrl.updateSettings({ qualityScale: value })} />
          </Row>
        </section>
        )}

        {has('shortcuts') && (
        <section data-section="shortcuts" className="dc-section">
          <h2>{t('settings.shortcuts')}</h2>
          <h3 className="dc-section__group dc-mono">{t('settings.shortcuts.capture')}</h3>
          {CAPTURE_SHORTCUTS.map(({ field, label }) => (
            <ShortcutRow key={field} ctrl={ctrl} field={field} label={label} />
          ))}
          <h3 className="dc-section__group dc-mono">{t('settings.shortcuts.editor')}</h3>
          {EDITOR_SHORTCUTS.map(({ field, label }) => (
            <ShortcutRow key={field} ctrl={ctrl} field={field} label={label} />
          ))}
        </section>
        )}

        {has('recording') && (
        <section data-section="recording" className="dc-section">
          <h2>{t('settings.recording')}</h2>
          <Row title={t('settings.recording.duration')}>
            <span className="dc-mono dc-row__value">{durationLabel(settings.videoDurationSeconds * 1000)}</span>
            <Slider
              label={t('settings.recording.duration')}
              min={1}
              max={MAX_VIDEO_DURATION_SECONDS}
              step={1}
              value={settings.videoDurationSeconds}
              onChange={(value) => ctrl.updateSettings({ videoDurationSeconds: value })}
            />
          </Row>
          <Row title={t('settings.recording.audio')} body={t('settings.recording.audio.body')}>
            <Toggle label={t('settings.recording.audio')} checked={settings.videoSystemAudio} onChange={(value) => ctrl.updateSettings({ videoSystemAudio: value })} />
          </Row>
        </section>
        )}

        {has('general') && (
        <section data-section="general" className="dc-section">
          <h2>{t('settings.general')}</h2>
          <Row title={t('settings.general.language')}>
            <Segmented
              label={t('settings.general.language')}
              value={language}
              options={[
                { value: 'en', label: <><FlagEn className="dc-flag dc-flag--small" />English</> },
                { value: 'fr', label: <><FlagFr className="dc-flag dc-flag--small" />Français</> },
              ]}
              onChange={(value) => setLanguage(value, { scan: true })}
            />
          </Row>
          <Row title={t('settings.general.startup')} body={t('settings.general.startup.body')}>
            <Toggle label={t('settings.general.startup')} checked={settings.launchOnStartup} onChange={(value) => ctrl.updateSettings({ launchOnStartup: value })} />
          </Row>
          <Row title={t('settings.general.setup')} body={t('settings.general.setup.body')}>
            <Button size="sm" onClick={() => ctrl.updateSettings({ setupDone: false })}>
              {t('settings.general.setup.run')}
            </Button>
          </Row>
        </section>
        )}
      </div>

      <Dialog
        open={service !== null}
        onClose={() => setService(null)}
        origin={() => serviceOrigin.current}
        label={shownService ? t(SERVICES.find((item) => item.id === shownService)!.name) : ''}
        className="dc-servicedialog"
        locked={ctrl.busy === 'drive-link' || ctrl.busy === 'discord-pair' || ctrl.busy === 'dendro-pair'}
      >
        {shownService && <ServicePanel service={shownService} ctrl={ctrl} />}
      </Dialog>
    </section>
  );
};

export type { SectionId };
