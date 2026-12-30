import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { en, type MessageKey, type Messages } from './locales/en';
import { fr } from './locales/fr';
import type { Language } from './types';
import { prefersReducedMotion } from './util';

const MESSAGES: Record<Language, Messages> = { en, fr };

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** Looks up a message and fills its `{name}` placeholders. Falls back to English, then to the key itself. */
export const translate = (language: Language, key: MessageKey, vars?: Record<string, string | number>): string => {
  const template = MESSAGES[language][key] ?? en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
};

interface I18nValue {
  language: Language;
  t: Translate;
  /** Switches the interface language. With `scan`, the change is revealed by an animated sweep. */
  setLanguage: (language: Language, options?: { scan?: boolean }) => void;
}

const I18nContext = createContext<I18nValue>({
  language: 'en',
  t: (key, vars) => translate('en', key, vars),
  setLanguage: () => undefined,
});

export const useI18n = (): I18nValue => useContext(I18nContext);

/** Time for the sweep line to travel from the top of the window to the bottom. */
const SWEEP_MS = 760;
const SWEEP_EASE = 'cubic-bezier(0.65, 0, 0.35, 1)';

/**
 * Language switch animation. A static clone of the old interface is laid over the page and clipped away
 * from the top as a line sweeps down, revealing the re-rendered interface underneath. Text elements flash
 * the accent colour as the line passes them.
 */
const sweep = (root: HTMLElement, language: Language, apply: () => void) => {
  const ghost = root.cloneNode(true) as HTMLElement;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.classList.add('dc-langscan-ghost');
  ghost.inert = true;
  // cloneNode does not copy canvas pixels, so draw them into the clones.
  const live = root.querySelectorAll('canvas');
  ghost.querySelectorAll('canvas').forEach((copy, index) => {
    const source = live[index];
    if (!source) return;
    copy.width = source.width;
    copy.height = source.height;
    try {
      copy.getContext('2d')?.drawImage(source, 0, 0);
    } catch {
      // Leave the copy blank if the source cannot be drawn.
    }
  });
  document.body.append(ghost);

  apply();

  const height = window.innerHeight;
  const line = document.createElement('div');
  line.className = 'dc-langscan';
  line.setAttribute('aria-hidden', 'true');
  line.innerHTML = `<span class="dc-langscan__tag">${language.toUpperCase()}</span>`;
  document.body.append(line);

  const timing = { duration: SWEEP_MS, easing: SWEEP_EASE, fill: 'forwards' as const };
  ghost.animate([{ clipPath: 'inset(0 0 0 0)' }, { clipPath: 'inset(100% 0 0 0)' }], timing);
  const travel = line.animate(
    [
      { transform: 'translate3d(0, -12px, 0)', opacity: 0 },
      { opacity: 1, offset: 0.12 },
      { opacity: 1, offset: 0.88 },
      { transform: `translate3d(0, ${height + 12}px, 0)`, opacity: 0 },
    ],
    timing,
  );

  // Each visible text element animates when the line reaches it. The line moves on an ease-in-out curve
  // (approximated here by easeInOutCubic), so arrival times are found by inverting it with a binary search.
  const arrival = (y: number) => {
    const target = Math.min(1, Math.max(0, (y + 12) / (height + 24)));
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 14; i += 1) {
      const mid = (lo + hi) / 2;
      const eased = mid < 0.5 ? 4 * mid * mid * mid : 1 - (-2 * mid + 2) ** 3 / 2;
      if (eased < target) lo = mid;
      else hi = mid;
    }
    return lo * SWEEP_MS;
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const seen = new Set<Element>();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || seen.has(el) || !node.textContent?.trim()) continue;
    seen.add(el);
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.bottom < 0 || box.top > height) continue;
    const color = getComputedStyle(el).color;
    el.animate(
      [
        { color: 'var(--accent)', offset: 0 },
        { color: 'var(--accent-hi)', offset: 0.5 },
        { color },
      ],
      { duration: 560, delay: arrival(box.top), easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'backwards' },
    );
    if (seen.size > 400) break;
  }

  travel.onfinish = () => {
    ghost.remove();
    line.remove();
  };
};

interface ProviderProps {
  language: Language;
  onChange: (language: Language) => void;
  children: React.ReactNode;
}

export const I18nProvider = ({ language, onChange, children }: ProviderProps) => {
  const [current, setCurrent] = useState<Language>(language);
  const sweeping = useRef(false);

  useEffect(() => {
    setCurrent(language);
  }, [language]);

  useEffect(() => {
    document.documentElement.lang = current;
  }, [current]);

  const setLanguage = useCallback(
    (next: Language, options?: { scan?: boolean }) => {
      if (next === current) return;
      const root = document.getElementById('root');
      const apply = () => {
        flushSync(() => setCurrent(next));
        onChange(next);
      };
      if (!options?.scan || !root || prefersReducedMotion() || sweeping.current) {
        apply();
        return;
      }
      sweeping.current = true;
      window.setTimeout(() => {
        sweeping.current = false;
      }, SWEEP_MS + 80);
      sweep(root, next, apply);
    },
    [current, onChange],
  );

  const value = useMemo<I18nValue>(
    () => ({
      language: current,
      t: (key, vars) => translate(current, key, vars),
      setLanguage,
    }),
    [current, setLanguage],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

/** Locale used to format dates in the interface language. */
export const dateLocale = (language: Language): string => (language === 'fr' ? 'fr-FR' : 'en-GB');

/** Relative time ("5 min ago") for dates up to about a week old, then a short absolute date. */
export const relativeTime = (iso: string | undefined, language: Language): string => {
  if (!iso) return '';
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  const rtf = new Intl.RelativeTimeFormat(dateLocale(language), { numeric: 'auto', style: 'short' });
  if (seconds < 45) return rtf.format(0, 'second');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return rtf.format(-minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return rtf.format(-hours, 'hour');
  const days = Math.round(hours / 24);
  if (days < 8) return rtf.format(-days, 'day');
  return new Date(iso).toLocaleDateString(dateLocale(language), { day: 'numeric', month: 'short', year: 'numeric' });
};

export const fullDate = (iso: string, language: Language): string => {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(dateLocale(language), {
    weekday: 'short',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};
