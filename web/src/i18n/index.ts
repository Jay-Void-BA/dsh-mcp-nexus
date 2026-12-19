/* ============================================================================
   DSH MCP Nexus — zero-dependency, strongly typed bilingual i18n runtime.

   The provider only changes document metadata and the context value. It never
   keys the application tree, so switching language preserves WebSocket state,
   selection, collapse state, drafts, scroll positions and cancel countdowns.
   ========================================================================== */

import {
  Fragment,
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";

import { en } from "./en";
import type { TranslationKey } from "./en";
import { zhCN } from "./zh-CN";
import type { Locale } from "./format";

export type { TranslationKey } from "./en";
export type { Locale } from "./format";
export {
  formatClock,
  formatCompactTokens,
  formatDuration,
  formatNumber,
  formatRelativeTime,
  formatShortBatchId,
  formatShortSessionId,
  normalizeToolStatus,
} from "./format";

export const LOCALE_STORAGE_KEY = "dsh_nexus_locale";

export type TranslationParams = Record<string, string | number>;

export interface I18nRef {
  key: TranslationKey;
  params?: TranslationParams;
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  resolve: (ref?: I18nRef | null, fallback?: string) => string;
}

export interface I18nProviderProps {
  children?: ReactNode;
}

/* ----------------------------------------------------------------------------
   Locale detection and pure translation
   -------------------------------------------------------------------------- */

/** Deterministic detection: storage → navigator language → English. */
export function detectInitialLocale(): Locale {
  let stored: string | null = null;
  try {
    if (typeof localStorage !== "undefined") {
      stored = localStorage.getItem(LOCALE_STORAGE_KEY);
    }
  } catch {
    stored = null;
  }
  if (stored === "zh-CN" || stored === "en") return stored;

  try {
    if (typeof navigator === "undefined") return "en";
    const primary =
      (navigator.languages && navigator.languages[0]) ||
      navigator.language ||
      "";
    return /^zh\b/i.test(primary) ? "zh-CN" : "en";
  } catch {
    return "en";
  }
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** Pure translation entry point, usable from store code and plain modules. */
export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const template = locale === "zh-CN" ? zhCN[key] : en[key];
  if (typeof template !== "string") return key;
  return interpolate(template, params);
}

/** Resolve a structured store reference, falling back to legacy plain text. */
export function resolveI18nRef(
  locale: Locale,
  ref?: I18nRef | null,
  fallback = "",
): string {
  if (!ref) return fallback;
  return translate(locale, ref.key, ref.params);
}

function persistLocale(locale: Locale): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    /* Private mode or locked-down storage must not break language switching. */
  }
}

/* ----------------------------------------------------------------------------
   React provider + hook
   -------------------------------------------------------------------------- */

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: I18nProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(() => detectInitialLocale());
  const [announcement, setAnnouncement] = useState("");
  const localeRef = useRef(locale);

  const setLocale = useCallback((next: Locale) => {
    if (localeRef.current === next) return;
    localeRef.current = next;
    persistLocale(next);
    setLocaleState(next);
    setAnnouncement(
      translate(
        next,
        next === "zh-CN" ? "locale.switched.zh" : "locale.switched.en",
      ),
    );
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale(localeRef.current === "zh-CN" ? "en" : "zh-CN");
  }, [setLocale]);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) =>
      translate(locale, key, params),
    [locale],
  );

  const resolve = useCallback(
    (ref?: I18nRef | null, fallback?: string) =>
      resolveI18nRef(locale, ref, fallback),
    [locale],
  );

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.lang = locale;
    document.title = translate(locale, "app.title");
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, toggleLocale, t, resolve }),
    [locale, resolve, setLocale, t, toggleLocale],
  );

  // The single polite live region is a sibling, not a wrapper: layout is
  // untouched and the application subtree is never remounted on a locale swap.
  const liveRegion = createElement(
    "span",
    {
      className: "sr-only",
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true",
      key: "dsn-i18n-live-region",
    },
    announcement,
  );

  // Stable, locale-independent keys keep both siblings reconciled in place.
  const appTree = createElement(
    Fragment,
    { key: "dsn-i18n-app" },
    children,
  );

  return createElement(
    I18nContext.Provider,
    { value },
    appTree,
    liveRegion,
  );
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error("useI18n must be used inside <I18nProvider>");
  }
  return context;
}