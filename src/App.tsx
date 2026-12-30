import React, { useCallback, useEffect, useRef, useState } from 'react';
import { IconWarning } from '@dendro/components/icons';
import { BusyCube, Dialog, HoverRow, RollingCube, Toasts, cx, useRetained } from '@dendro/components/ui';
import { useController, type Controller } from './controller';
import { I18nProvider, useI18n } from './lib/i18n';
import type { MessageKey } from './lib/locales/en';
import { isTauri } from './lib/native';
import { previewView } from './lib/preview';
import type { AppView } from './lib/types';
import { captureName, dataUrl } from './lib/util';
import { AnnotationEditor } from './views/AnnotationEditor';
import { CaptureView } from './views/CaptureView';
import { LibraryView, Viewer, type ViewerState } from './views/LibraryView';
import { QueueView } from './views/QueueView';
import { SettingsView, type SectionId } from './views/SettingsView';
import { Setup } from './views/Setup';
import { VideoEditor } from './views/VideoEditor';

/** Tab order. It determines the direction of the view transition. */
const VIEW_ORDER: AppView[] = ['capture', 'library', 'queue', 'settings'];

interface TitleBarProps {
  ctrl: Controller;
  view: AppView;
  setup: boolean;
  onNavigate: (view: AppView) => void;
  onOpenStorage: () => void;
}

const TitleBar = ({ ctrl, view, setup, onNavigate, onOpenStorage }: TitleBarProps) => {
  const { t } = useI18n();
  const items: Array<{ id: AppView; label: MessageKey; count?: number }> = [
    { id: 'capture', label: 'nav.capture' },
    { id: 'library', label: 'nav.library' },
    ...(ctrl.queue.length > 0 || view === 'queue' ? [{ id: 'queue' as const, label: 'nav.queue' as const, count: ctrl.queue.length }] : []),
    { id: 'settings', label: 'nav.settings' },
  ];

  return (
    <header className="dc-bar" data-tauri-drag-region>
      <span className="da-subtitle dc-mono">{setup ? (ctrl.settings.language === "fr" ? "CONFIGURATION" : "SETUP") : "DENDRO CAPTURE"}</span>
      {!setup && (
        <HoverRow className="dc-nav">
          <RollingCube current='[aria-current="page"]' />
          {items.map((item) => (
            <button key={item.id} type="button" aria-current={view === item.id ? 'page' : undefined} onClick={() => onNavigate(item.id)}>
              {t(item.label)}
              {item.count ? <span className="dc-nav__count">{item.count}</span> : null}
            </button>
          ))}
        </HoverRow>
      )}
      <div className="dc-bar__space" data-tauri-drag-region />
      {!setup && (
        <button type="button" className={cx('dc-status', !ctrl.destinationReady && 'is-warning')} onClick={onOpenStorage}>
          {ctrl.captureBusy ? <BusyCube /> : ctrl.destinationReady ? <span className="dc-status__dot" /> : <IconWarning size={12} />}
          {t(`dest.${ctrl.settings.destination}` as MessageKey)}
        </button>
      )}
    </header>
  );
};

/** Display chooser for full-screen captures and recordings started from the window. */
const DisplayPickerDialog = ({ ctrl }: { ctrl: Controller }) => {
  const { t } = useI18n();
  const { picker } = ctrl;
  const shownPicker = useRetained(picker);
  return (
    <Dialog
      open={picker !== null}
      onClose={ctrl.closePicker}
      label={t(shownPicker?.purpose === 'video' ? 'picker.title.video' : 'picker.title.image')}
      className="dc-pickerdialog"
    >
      {shownPicker?.loading ? (
        <p className="dc-picker__wait">
          <BusyCube /> {t('picker.loading')}
        </p>
      ) : shownPicker?.error ? (
        <p className="dc-picker__wait">{shownPicker.error}</p>
      ) : (
        <div className="dc-picker">
          {shownPicker?.previews.map((preview, index) => (
            <button
              key={preview.monitor.id}
              type="button"
              className="dc-picker__display"
              style={{ '--i': index } as React.CSSProperties}
              onClick={() => ctrl.pickDisplay(preview)}
            >
              <img src={dataUrl(preview.pngBase64)} alt="" draggable={false} />
              <span>
                <strong>
                  {t('picker.display', { n: index + 1 })}
                  {preview.monitor.isPrimary ? <em>{t('picker.primary')}</em> : null}
                </strong>
                <small className="dc-mono">
                  {preview.monitor.width} × {preview.monitor.height}
                </small>
              </span>
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
};

const Shell = ({ ctrl, active, onOpen }: { ctrl: Controller; active:boolean; onOpen:()=>void }) => {
  const { t } = useI18n();
  const setup = !ctrl.settings.setupDone;
  const [view, setView] = useState<AppView>(() => (isTauri ? null : previewView()) ?? 'capture');
  // The page that opens with the module follows the direction of the Dendro App bar (null).
  const [direction, setDirection] = useState<1 | -1 | null>(null);
  const [settingsFocus, setSettingsFocus] = useState<SectionId | null>(null);
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const navigate = useCallback((next: AppView) => {
    setView((current) => {
      if (current !== next) setDirection(VIEW_ORDER.indexOf(next) > VIEW_ORDER.indexOf(current) ? 1 : -1);
      return next;
    });
    setSettingsFocus(null);
  }, []);

  const openStorage = useCallback(() => {
    navigate('settings');
    setSettingsFocus('storage');
  }, [navigate]);

  // Leave the queue view once the queue is empty.
  useEffect(() => {
    if (view === 'queue' && ctrl.queue.length === 0) {
      const timer = window.setTimeout(() => navigate('capture'), 1600);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [ctrl.queue.length, navigate, view]);

  // Return to the capture view and close the viewer when a new capture arrives.
  const lastCount = useRef(ctrl.captureCount);
  useEffect(() => {
    if (ctrl.captureCount !== lastCount.current) {
      lastCount.current = ctrl.captureCount;
      if (!setup) navigate('capture');
      setViewer(null);
    }
  }, [ctrl.captureCount, navigate, setup]);

  // Ctrl+1/2/3 switch views. Ignored while a shortcut is being recorded in the settings.
  useEffect(() => {
    if (setup || !active) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || ctrl.recordingShortcut) return;
      const target = { '1': 'capture', '2': 'library', '3': 'settings' }[event.key] as AppView | undefined;
      if (target) {
        event.preventDefault();
        navigate(target);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ctrl.recordingShortcut, navigate, setup, active]);

  const openViewer = useCallback((id: string, origin: Element | null, ids?: string[]) => {
    setViewer({ id, origin, ids: ids ?? ctrl.library.map((item) => item.id) });
  }, [ctrl.library]);

  useEffect(()=>{
    if(ctrl.picker || ctrl.editing || ctrl.editingVideo) onOpen();
  },[ctrl.picker,ctrl.editing,ctrl.editingVideo,onOpen]);
  // Full screen belongs to the viewer and the editors, and ends with them.
  const {editing,editingVideo,setImmersive}=ctrl;
  useEffect(()=>{
    if(!viewer && !editing && !editingVideo) setImmersive(false);
  },[viewer,editing,editingVideo,setImmersive]);
  useEffect(()=>{
    if(!active) {setViewer(null);setDirection(null);ctrl.setRecordingShortcut(null);}
  },[active]);
  if(!active) return null;
  const revealed=true;

  return (
    <div className={cx('dc-app', revealed ? 'is-revealed' : 'is-armed', setup && 'is-setup')}>
      <TitleBar ctrl={ctrl} view={view} setup={setup} onNavigate={navigate} onOpenStorage={openStorage} />

      {setup ? (
        <Setup ctrl={ctrl} revealed={revealed} />
      ) : (
        <main className="dc-main">
          <div key={view} className="dc-view" style={direction ? ({ '--dir': direction } as React.CSSProperties) : undefined}>
            {view === 'capture' && <CaptureView ctrl={ctrl} onOpenViewer={openViewer} onOpenSettings={openStorage} />}
            {view === 'library' && <LibraryView ctrl={ctrl} onOpenViewer={openViewer} />}
            {view === 'queue' && <QueueView ctrl={ctrl} />}
            {view === 'settings' && <SettingsView ctrl={ctrl} focus={settingsFocus} />}
          </div>
        </main>
      )}

      <Viewer
        ctrl={ctrl}
        state={viewer}
        onNavigate={(id) => setViewer((current) => (current ? { ...current, id, origin: null } : current))}
        onClose={() => setViewer(null)}
      />

      <DisplayPickerDialog ctrl={ctrl} />

      {ctrl.editingVideo && (
        <VideoEditor key={ctrl.editingVideo.id} ctrl={ctrl} item={ctrl.editingVideo} onClose={ctrl.closeVideoEditor} />
      )}

      {ctrl.editing && (
        <AnnotationEditor
          imageBase64={ctrl.editing.imageBase64}
          title={captureName(ctrl.editing.item, t('action.edit'))}
          replaceDefault
          undoShortcut={ctrl.settings.undoShortcut}
          redoShortcut={ctrl.settings.redoShortcut}
          fullscreen={ctrl.immersive}
          onFullscreen={() => ctrl.setImmersive(!ctrl.immersive)}
          onClose={ctrl.closeEditor}
          onSave={ctrl.saveEdited}
        />
      )}

      <Toasts items={ctrl.toasts} onDismiss={ctrl.dismissToast} />

    </div>
  );
};

interface CaptureProps {
  active:boolean;
  onOpen:()=>void;
  onBusy:(busy:boolean,modal:boolean)=>void;
  startup:boolean;
  onStartup:(on:boolean)=>void;
  language:'fr'|'en';
  onLanguage:(lang:'fr'|'en')=>void;
}

export const CaptureModule = (props:CaptureProps) => {
  const {active,onOpen,onBusy,language,startup,onStartup,onLanguage}=props;
  const ctrl=useController(onStartup);
  const {updateSettings}=ctrl;
  useEffect(()=>{ if(ctrl.settings.language!==language) updateSettings({language}); },[language,ctrl.settings.language,updateSettings]);
  const modal=!!(ctrl.editing || ctrl.editingVideo || ctrl.picker || ctrl.immersive);
  const busy=!!(ctrl.captureBusy || ctrl.transferring || ctrl.busy || modal);
  useEffect(()=>onBusy(busy,modal),[busy,modal,onBusy]);
  const model={...ctrl, settings:{...ctrl.settings,launchOnStartup:startup}};
  return (
    <I18nProvider language={language} onChange={onLanguage}>
      <Shell ctrl={model} active={active} onOpen={onOpen} />
    </I18nProvider>
  );
};
