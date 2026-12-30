// First-run setup. The user picks a language, then where captures are saved (a local folder or an
// online service to connect), and finally sees the capture shortcuts. One step is shown at a time,
// and the illustration on the left changes shape for each step.
import React, { useEffect, useMemo, useState } from 'react';
import type { Controller } from '../controller';
import { CubeStage, type FormName } from '@dendro/components/CubeStage';
import { FlagEn, FlagFr, IconArrowLeft, IconCloud, IconComputer, IconFolder } from '@dendro/components/icons';
import { Button, Lines, TextButton, cx } from '@dendro/components/ui';
import { useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import type { Language, UploadDestination } from '../lib/types';
import { SERVICES, ServicePanel } from './ServiceSetup';
import { CAPTURE_SHORTCUTS, ShortcutButton } from './SettingsView';

type StepId = 'language' | 'storage' | 'folder' | 'service' | 'connect' | 'ready';

/** Illustration shown for each step. */
const FORMS: Record<StepId, FormName> = {
  language: 'mascot',
  storage: 'cube',
  folder: 'folder',
  service: 'cloud',
  connect: 'cloud',
  ready: 'camera',
};

const STEP_NAMES: Record<StepId, MessageKey> = {
  language: 'setup.step.language',
  storage: 'setup.step.storage',
  folder: 'setup.step.folder',
  service: 'setup.step.service',
  connect: 'setup.step.connect',
  ready: 'setup.step.ready',
};

interface ChoiceProps {
  icon: React.ReactNode;
  title: string;
  body?: string;
  selected?: boolean;
  index: number;
  onClick: () => void;
}

const Choice = ({ icon, title, body, selected, index, onClick }: ChoiceProps) => (
  <button
    type="button"
    className={cx('dc-choice', selected && 'is-selected')}
    style={{ '--i': index } as React.CSSProperties}
    onClick={onClick}
  >
    <span className="dc-choice__icon">{icon}</span>
    <span className="dc-choice__copy">
      <strong>{title}</strong>
      {body && <small>{body}</small>}
    </span>
    <span className="dc-choice__cube" />
  </button>
);

interface SetupProps {
  ctrl: Controller;
  /** True once the intro animation has revealed the UI. */
  revealed: boolean;
}

export const Setup = ({ ctrl, revealed }: SetupProps) => {
  const { t, language, setLanguage } = useI18n();
  const { settings } = ctrl;
  const [step, setStep] = useState<StepId>('language');
  const [online, setOnline] = useState(settings.destination !== 'local');
  const [service, setService] = useState<UploadDestination>(
    settings.destination === 'local' ? 'googleDrive' : settings.destination,
  );

  const path = useMemo<StepId[]>(
    () => (online ? ['language', 'storage', 'service', 'connect', 'ready'] : ['language', 'storage', 'folder', 'ready']),
    [online],
  );
  const index = path.indexOf(step);
  const back = () => index > 0 && setStep(path[index - 1]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && index > 0 && !ctrl.busy && !ctrl.recordingShortcut) setStep(path[index - 1]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ctrl.busy, ctrl.recordingShortcut, index, path]);

  const chooseLanguage = (next: Language) => {
    if (next === language) {
      setStep('storage');
      return;
    }
    // Let the language-change scan animation finish before moving to the next step.
    setLanguage(next, { scan: true });
    window.setTimeout(() => setStep('storage'), 620);
  };

  const chooseFolder = async () => {
    const picked = await ctrl.pickLibraryFolder();
    if (picked) await ctrl.setLibraryFolder(picked, true);
  };

  const finish = () => {
    const ready = online && ctrl.serviceReady(service);
    ctrl.updateSettings({ setupDone: true, destination: ready ? service : 'local' });
  };

  const serviceIsReady = ctrl.serviceReady(service);
  const destination = online && serviceIsReady ? service : 'local';
  const stepState = (id: StepId) => {
    const at = path.indexOf(id);
    return at === index ? 'is-active' : at >= 0 && at < index ? 'is-before' : '';
  };
  // Every step stays mounted so steps can animate in and out; inactive ones are `inert` (React 18 has
  // no typing for it, and an empty string renders the boolean attribute).
  const stepProps = (id: StepId) => ({
    className: cx('dc-setupstep', stepState(id)),
    ...(id === step ? {} : { inert: '' as unknown as undefined }),
  });

  return (
    <section className={cx('dc-setup', revealed && 'is-revealed')}>
      <div className="dc-setup__stage">
        {revealed && <CubeStage form={FORMS[step]} />}
        <p className="dc-mono dc-setup__fig">
          FIG. 0{index + 1} <span>{t(STEP_NAMES[step])}</span>
        </p>
      </div>

      <div className="dc-setup__panel">
        <ol className="dc-rail" style={{ '--count': path.length } as React.CSSProperties}>
          {path.map((id, at) => (
            <li key={id} className={cx(at < index && 'is-done', at === index && 'is-current')}>
              <button type="button" disabled={at >= index || !!ctrl.busy} onClick={() => setStep(id)}>
                <span className="dc-rail__fill" />
                <span className="dc-rail__name">{t(STEP_NAMES[id])}</span>
              </button>
            </li>
          ))}
        </ol>

        <div className="dc-setup__steps">
          <div {...stepProps('language')}>
            <Lines lines={['Choose your language', 'Choisissez votre langue']} className="dc-setup__title dc-setup__title--pair" />
            <div className="dc-choices dc-choices--two">
              <Choice index={0} icon={<FlagEn className="dc-flag" />} title="English" selected={language === 'en'} onClick={() => chooseLanguage('en')} />
              <Choice index={1} icon={<FlagFr className="dc-flag" />} title="Français" selected={language === 'fr'} onClick={() => chooseLanguage('fr')} />
            </div>
          </div>

          <div {...stepProps('storage')}>
            <Lines lines={[t('setup.storage.title')]} className="dc-setup__title" />
            <p className="dc-setup__lead">{t('setup.storage.lead')}</p>
            <div className="dc-choices dc-choices--two">
              <Choice
                index={0}
                icon={<IconComputer size={22} />}
                title={t('setup.storage.local.title')}
                body={t('setup.storage.local.body')}
                selected={!online}
                onClick={() => {
                  setOnline(false);
                  setStep('folder');
                }}
              />
              <Choice
                index={1}
                icon={<IconCloud size={22} />}
                title={t('setup.storage.online.title')}
                body={t('setup.storage.online.body')}
                selected={online}
                onClick={() => {
                  setOnline(true);
                  setStep('service');
                }}
              />
            </div>
          </div>

          <div {...stepProps('folder')}>
            <Lines lines={[t('setup.folder.title')]} className="dc-setup__title" />
            <p className="dc-setup__lead">{t('setup.folder.lead')}</p>
            <div className="dc-folderbox">
              <IconFolder size={18} />
              <span>
                <small className="dc-mono">
                  {ctrl.libraryConfig && !ctrl.libraryConfig.isCustom ? t('setup.folder.isDefault') : t('setup.folder.label')}
                </small>
                <code>{ctrl.libraryConfig?.libraryDir ?? '...'}</code>
              </span>
            </div>
            <Button onClick={() => void chooseFolder()}>{t('setup.folder.choose')}</Button>
          </div>

          <div {...stepProps('service')}>
            <Lines lines={[t('setup.service.title')]} className="dc-setup__title" />
            <p className="dc-setup__lead">{t('setup.service.lead')}</p>
            <div className="dc-choices">
              {SERVICES.map((item, at) => (
                <Choice
                  key={item.id}
                  index={at}
                  icon={item.icon}
                  title={t(item.name)}
                  body={t(item.tagline)}
                  selected={service === item.id}
                  onClick={() => {
                    setService(item.id);
                    setStep('connect');
                  }}
                />
              ))}
            </div>
          </div>

          <div {...stepProps('connect')}>
            <Lines lines={[t(SERVICES.find((item) => item.id === service)!.name)]} className="dc-setup__title" />
            <div className="dc-setup__scroll">
              {step === 'connect' && <ServicePanel service={service} ctrl={ctrl} onConnected={() => setStep('ready')} />}
            </div>
          </div>

          <div {...stepProps('ready')}>
            <Lines lines={[t('setup.ready.title')]} className="dc-setup__title" />
            <p className="dc-setup__lead">{t('setup.ready.lead')}</p>
            <ul className="dc-shortlist">
              {CAPTURE_SHORTCUTS.map(({ field, label }, at) => (
                <li key={field} style={{ '--i': at } as React.CSSProperties}>
                  <span className="dc-mono">0{at + 1}</span>
                  <span>{t(label)}</span>
                  <ShortcutButton ctrl={ctrl} field={field} />
                </li>
              ))}
            </ul>
            <p className="dc-setup__dest">
              {t('setup.ready.saving')} <strong>{t(`dest.${destination}` as MessageKey)}</strong>
              {destination === 'local' && ctrl.libraryConfig ? <code>{ctrl.libraryConfig.libraryDir}</code> : null}
            </p>
          </div>
        </div>

        <footer className="dc-setup__nav">
          {index > 0 && (
            <button type="button" className="dc-backbtn" onClick={back} disabled={!!ctrl.busy}>
              <IconArrowLeft size={13} />
              {t('common.back')}
            </button>
          )}
          <span className="dc-setup__status">
            {step === 'connect' && !serviceIsReady ? t('setup.connect.laterHint') : step === 'ready' ? t('setup.ready.hint') : ''}
          </span>
          {step === 'folder' && (
            <Button variant="primary" arrow onClick={() => setStep('ready')}>
              {t('common.continue')}
            </Button>
          )}
          {step === 'connect' &&
            (serviceIsReady ? (
              <Button variant="primary" arrow onClick={() => setStep('ready')}>
                {t('common.continue')}
              </Button>
            ) : (
              <TextButton onClick={() => setStep('ready')} disabled={!!ctrl.busy}>
                {t('setup.connect.later')}
              </TextButton>
            ))}
          {step === 'ready' && (
            <Button variant="primary" arrow onClick={finish}>
              {t('setup.ready.start')}
            </Button>
          )}
        </footer>
      </div>
    </section>
  );
};
