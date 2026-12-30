// Connection panels for the online upload services, shared by the first-run setup and the settings
// dialog. Each panel shows numbered setup steps, the required fields and a connect button, or the
// connected account with a disconnect action.
import React, { useState } from 'react';
import type { Controller } from '../controller';
import { IconChat, IconCheck, IconChevronDown, IconCopy, IconCube, IconDrive, IconExternal } from '@dendro/components/icons';
import { BusyCube, Button, Field, TextButton, cx } from '@dendro/components/ui';
import {
  DENDRO_CAPTURES_URL,
  DISCORD_DEVELOPER_PORTAL_URL,
  DISCORD_PAIRING_CHANNEL,
  GOOGLE_AUTH_AUDIENCE_URL,
  GOOGLE_AUTH_CLIENTS_URL,
  GOOGLE_CREDENTIALS_DOCS_URL,
  GOOGLE_DRIVE_API_CONSOLE_URL,
} from '../lib/constants';
import { useI18n } from '../lib/i18n';
import type { MessageKey } from '../lib/locales/en';
import type { UploadDestination } from '../lib/types';

/** Online services in display order. */
export const SERVICES: Array<{ id: UploadDestination; icon: React.ReactNode; tagline: MessageKey; name: MessageKey }> = [
  { id: 'googleDrive', icon: <IconDrive size={20} />, name: 'dest.googleDrive', tagline: 'service.googleDrive.tagline' },
  { id: 'discord', icon: <IconChat size={20} />, name: 'dest.discord', tagline: 'service.discord.tagline' },
  { id: 'dendroApi', icon: <IconCube size={20} />, name: 'dest.dendroApi', tagline: 'service.dendroApi.tagline' },
];

interface StepProps {
  title: string;
  body: string;
  action?: { label: string; url: string };
  onOpen: (url: string) => void;
}

const Step = ({ title, body, action, onOpen }: StepProps) => (
  <li className="dc-step">
    <div className="dc-step__copy">
      <strong>{title}</strong>
      <p>{body}</p>
    </div>
    {action && (
      <button type="button" className="dc-step__link" onClick={() => onOpen(action.url)}>
        {action.label}
        <IconExternal size={10} />
      </button>
    )}
  </li>
);

interface FoldProps {
  label: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

/** Collapsible section with a toggle button. */
const Fold = ({ label, open, onToggle, children }: FoldProps) => (
  <div className={cx('dc-help', open && 'is-open')}>
    <button type="button" className="dc-help__toggle" aria-expanded={open} onClick={onToggle}>
      {label}
      <IconChevronDown size={11} />
    </button>
    <div className="dc-help__body">{children}</div>
  </div>
);

/** Collapsed troubleshooting tips. */
const Help = ({ items }: { items: string[] }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <Fold label={t('common.help')} open={open} onToggle={() => setOpen((value) => !value)}>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </Fold>
  );
};

const Connected = ({ title, detail, onDisconnect }: { title: string; detail?: string; onDisconnect: () => void }) => {
  const { t } = useI18n();
  return (
    <div className="dc-connected">
      <span className="dc-connected__mark">
        <IconCheck size={14} />
      </span>
      <span className="dc-connected__copy">
        <strong>{title}</strong>
        {detail && <small>{detail}</small>}
      </span>
      <TextButton onClick={onDisconnect}>{t('common.disconnect')}</TextButton>
    </div>
  );
};

interface PanelProps {
  ctrl: Controller;
  /** Called after a successful connection; the first-run setup uses it to advance. */
  onConnected?: () => void;
}

const GoogleDriveSetup = ({ ctrl, onConnected }: PanelProps) => {
  const { t } = useI18n();
  const { settings, googleDrive } = ctrl;
  const [clientSecret, setClientSecret] = useState('');
  const linking = ctrl.busy === 'drive-link';
  if (googleDrive.linked) {
    return (
      <div className="dc-service">
        <Connected
          title={googleDrive.email ? t('drive.linked', { email: googleDrive.email }) : t('drive.linked.anonymous')}
          detail={t('drive.folder', { name: googleDrive.folderName || 'DendroCapture' })}
          onDisconnect={() => void ctrl.unlinkGoogleDrive()}
        />
      </div>
    );
  }
  return (
    <div className="dc-service">
      <p className="dc-service__lead">{t('drive.lead')}</p>
      <ol className="dc-steps">
        <Step title={t('drive.step1.title')} body={t('drive.step1.body')} action={{ label: t('drive.step1.action'), url: GOOGLE_DRIVE_API_CONSOLE_URL }} onOpen={ctrl.openLink} />
        <Step title={t('drive.step2.title')} body={t('drive.step2.body')} action={{ label: t('drive.step2.action'), url: GOOGLE_AUTH_AUDIENCE_URL }} onOpen={ctrl.openLink} />
        <Step title={t('drive.step3.title')} body={t('drive.step3.body')} action={{ label: t('drive.step3.action'), url: GOOGLE_AUTH_CLIENTS_URL }} onOpen={ctrl.openLink} />
      </ol>
      <div className="dc-service__fields">
        <Field
          label={t('drive.clientId')}
          mono
          value={settings.googleDriveClientId}
          placeholder="0000000000-xxxxxxxx.apps.googleusercontent.com"
          onChange={(event) => ctrl.updateSettings({ googleDriveClientId: event.target.value })}
        />
        <Field
          label={t('drive.clientSecret')}
          mono
          type="password"
          value={clientSecret}
          placeholder="GOCSPX-xxxxxxxxxxxxxxxx"
          onChange={(event) => setClientSecret(event.target.value)}
        />
      </div>
      <div className="dc-service__actions">
        <Button
          variant="primary"
          arrow={!linking}
          disabled={!settings.googleDriveClientId.trim() || !clientSecret.trim()}
          onClick={async () => {
            setClientSecret('');
            if (await ctrl.linkGoogleDrive(clientSecret)) onConnected?.();
          }}
        >
          {linking ? t('drive.linkAgain') : t('drive.link')}
        </Button>
        {linking && (
          <span className="dc-service__wait">
            <BusyCube />
            {t('drive.linking')}
          </span>
        )}
      </div>
      <Help items={[t('drive.help.denied'), t('drive.help.internal'), t('drive.help.other')]} />
      <TextButton className="dc-service__docs" onClick={() => ctrl.openLink(GOOGLE_CREDENTIALS_DOCS_URL)}>
        {t('drive.docs')}
        <IconExternal size={10} />
      </TextButton>
    </div>
  );
};

const DiscordSetup = ({ ctrl, onConnected }: PanelProps) => {
  const { t } = useI18n();
  const { settings, discord, discordPairing } = ctrl;
  const [botToken, setBotToken] = useState('');
  const pairing = ctrl.busy === 'discord-pair';
  const channel = DISCORD_PAIRING_CHANNEL;
  if (discord.paired) {
    return (
      <div className="dc-service">
        <Connected
          title={t('discord.paired', { name: discord.userName || t('discord.paired.anonymous') })}
          detail={discord.botUsername ? t('discord.bot', { name: discord.botUsername }) : undefined}
          onDisconnect={() => void ctrl.unpairDiscord()}
        />
      </div>
    );
  }
  return (
    <div className="dc-service">
      <p className="dc-service__lead">{t('discord.lead')}</p>
      <ol className="dc-steps">
        <Step title={t('discord.step1.title')} body={t('discord.step1.body')} action={{ label: t('discord.step1.action'), url: DISCORD_DEVELOPER_PORTAL_URL }} onOpen={ctrl.openLink} />
        <Step title={t('discord.step2.title')} body={t('discord.step2.body')} onOpen={ctrl.openLink} />
        <Step title={t('discord.step3.title')} body={t('discord.step3.body', { channel })} onOpen={ctrl.openLink} />
        <Step title={t('discord.step4.title')} body={t('discord.step4.body', { channel })} onOpen={ctrl.openLink} />
      </ol>
      <div className="dc-service__fields">
        <Field
          label={t('discord.token')}
          mono
          type="password"
          value={botToken}
          onChange={(event) => setBotToken(event.target.value)}
        />
        <Field
          label={`${t('discord.channelId')} (${t('common.optional')})`}
          mono
          value={settings.discordPairingChannelId}
          hint={t('discord.channelId.hint', { channel })}
          onChange={(event) => ctrl.updateSettings({ discordPairingChannelId: event.target.value })}
        />
      </div>
      {discordPairing && (
        <div className="dc-paircode">
          <button type="button" className="dc-paircode__code" onClick={() => ctrl.copyText(discordPairing.code)} title={t('common.copy')}>
            {discordPairing.code}
            <IconCopy size={13} />
          </button>
          <span>
            <strong>
              {t('discord.code.title', { channel: discordPairing.channelName })}
              {discordPairing.guildName ? ` ${t('discord.code.guild', { guild: discordPairing.guildName })}` : ''}
            </strong>
            <small>{t('discord.code.waiting')}</small>
          </span>
        </div>
      )}
      <div className="dc-service__actions">
        {pairing ? (
          <>
            <Button onClick={ctrl.cancelDiscordPairing}>{t('discord.cancel')}</Button>
            {!discordPairing && (
              <span className="dc-service__wait">
                <BusyCube />
                {t('discord.contacting')}
              </span>
            )}
          </>
        ) : (
          <Button
            variant="primary"
            arrow
            disabled={!botToken.trim()}
            onClick={async () => {
              setBotToken('');
              if (await ctrl.pairDiscord(botToken)) onConnected?.();
            }}
          >
            {t('discord.pair')}
          </Button>
        )}
      </div>
      <Help items={[t('discord.help.intent'), t('discord.help.dm'), t('discord.help.size')]} />
    </div>
  );
};

const DendroSetup = ({ ctrl, onConnected }: PanelProps) => {
  const { t } = useI18n();
  const { settings, device } = ctrl;
  const [code, setCode] = useState('');
  const [address, setAddress] = useState(settings.apiBaseUrl);
  const [advanced, setAdvanced] = useState(false);
  const pairing = ctrl.busy === 'dendro-pair';
  if (device) {
    return (
      <div className="dc-service">
        <Connected title={t('dendro.paired')} detail={settings.deviceName} onDisconnect={ctrl.unpairDendro} />
      </div>
    );
  }
  return (
    <div className="dc-service">
      <p className="dc-service__lead">{t('dendro.lead')}</p>
      <ol className="dc-steps">
        <Step title={t('dendro.step1.title')} body={t('dendro.step1.body')} action={{ label: t('dendro.step1.action'), url: DENDRO_CAPTURES_URL }} onOpen={ctrl.openLink} />
        <Step title={t('dendro.step2.title')} body={t('dendro.step2.body')} onOpen={ctrl.openLink} />
      </ol>
      <div className="dc-service__fields">
        <Field
          label={t('dendro.code')}
          mono
          value={code}
          placeholder="DCAP-XXXXX-XXXXX"
          onChange={(event) => setCode(event.target.value.toUpperCase())}
        />
      </div>
      <Fold label={t('common.advanced')} open={advanced} onToggle={() => setAdvanced((value) => !value)}>
        <div className="dc-service__fields">
          <Field label={t('dendro.apiUrl')} mono value={address} disabled={pairing} onChange={(event) => setAddress(event.target.value)} />
          <Field label={t('dendro.deviceName')} value={settings.deviceName} onChange={(event) => ctrl.updateSettings({ deviceName: event.target.value })} />
        </div>
      </Fold>
      <div className="dc-service__actions">
        <Button
          variant="primary"
          arrow={!pairing}
          busy={pairing}
          disabled={!code.trim()}
          onClick={async () => {
            setCode('');
            if (await ctrl.pairDendro(code, address)) onConnected?.();
          }}
        >
          {pairing ? t('dendro.pairing') : t('dendro.pair')}
        </Button>
      </div>
    </div>
  );
};

/** Connection panel for the given service. */
export const ServicePanel = ({ service, ...props }: PanelProps & { service: UploadDestination }) =>
  service === 'googleDrive' ? <GoogleDriveSetup {...props} /> : service === 'discord' ? <DiscordSetup {...props} /> : <DendroSetup {...props} />;
