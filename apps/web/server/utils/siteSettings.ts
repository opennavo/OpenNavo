import type { SiteSettings } from '@opennavo/api';
import { BRAND, DEFAULT_CRAWLER_POLICY, LOCALES } from '@opennavo/shared';
import { PAGE_CACHE_TTL_SECONDS } from './boundedCache';
import { clearSitemapStorage } from './sitemapStorage';

export const SITE_SETTINGS_TTL_MS = 60_000;
export const SITE_SETTINGS_RETRY_MS = 10_000;
export const SITE_SETTINGS_POLL_MS = 2_000;
export const SITE_SETTINGS_SIGNAL_KEY = 'site-settings:invalidated-at';

export interface SiteSettingsSyncOptions {
  pollMs?: number;
  readSignal?: () => Promise<number | null | undefined>;
  writeSignal?: (marker: number) => Promise<void>;
  onRemoteInvalidate?: () => Promise<void>;
}

// Same values as store.DefaultSEOSettings in apps/server. Used until the API first answers and
// whenever it is unreachable, so robots.txt and page metadata keep serving the previous policy.
export const DEFAULT_SITE_SETTINGS: SiteSettings = {
  revision: 0,
  identity: {
    name: 'OpenNavo',
    alternateNames: [],
    logoUrl: '',
    sameAs: [BRAND.repository, 'https://x.com/opennavo']
  },
  verification: { google: '', bing: '' },
  analytics: {
    usageEnabled: true,
    ga4Enabled: false,
    ga4MeasurementId: '',
    // EU/EEA, the UK and Switzerland: analytics cookies wait for consent.
    consentRegions:
      'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH'.split(' ')
  },
  edgeCache: { enabled: false },
  crawlers: DEFAULT_CRAWLER_POLICY,
  pages: {
    titleTemplate: 'new',
    indexPolicy: { mode: 'shadow', scope: 'new', since: '' },
    translationMode: 'shadow',
    versionsMinNotesChars: 300,
    sitemapMinInstalls: 50,
    sitemapNonEnglishTopN: 500,
    // Non-entity pages open for indexing (L1): the six app languages until the new ones are ready.
    openLocales: [...LOCALES],
    intentPagesEnabled: false,
    detailsRedirect: false,
    versionsSitemap: false,
    // No versionsSitemapPilot: without an answer the API's pilot decisions are unknown, so the web keeps
    // its legacy pilot fallback (server/utils/sitemapBuckets) until the API answers.
    fontsSitemap: false
  }
};

// Keeps one copy per process. A stale copy is served while it refreshes in the background, so
// only the very first request waits; failures retry after a short pause instead of on every hit.
// When shared Redis is active, a lightweight invalidation timestamp lets sibling replicas observe
// settings purges within ~2s even though WEB_INTERNAL_URL reaches one replica.
export function createSiteSettingsCache(
  load: () => Promise<SiteSettings>,
  now: () => number = Date.now,
  sync: SiteSettingsSyncOptions = {}
) {
  const pollMs = sync.pollMs ?? SITE_SETTINGS_POLL_MS;
  let value: SiteSettings | undefined;
  let expires = 0;
  let pending: Promise<SiteSettings> | undefined;
  let seenSignal = 0;
  let lastSignalPollAt = -Infinity;
  let signalCheck: Promise<void> | undefined;

  const accept = (next: SiteSettings) => {
    if (!value || next.revision >= value.revision) value = next;
    expires = now() + SITE_SETTINGS_TTL_MS;
    return value;
  };

  const reloadLocal = async (): Promise<boolean> => {
    expires = 0;
    try {
      accept(await load());
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Drop the copy and load a fresh one now (S6: the API's settings invalidation). True once the new
   * settings are in; false when the reload failed, so the caller keeps its notification and retries.
   */
  const reload = async (): Promise<boolean> => {
    const ok = await reloadLocal();
    if (!ok) return false;
    const marker = Math.max(now(), seenSignal + 1);
    seenSignal = marker;
    lastSignalPollAt = now();
    await sync.writeSignal?.(marker).catch(() => undefined);
    return true;
  };

  const refresh = () =>
    (pending ??= (async () => {
      const wasCold = !value;
      if (wasCold && sync.readSignal) {
        lastSignalPollAt = now();
      }
      const preMarker = wasCold && sync.readSignal ? await sync.readSignal().catch(() => undefined) : undefined;
      try {
        const next = await load();
        const accepted = accept(next);
        if (wasCold && typeof preMarker === 'number' && Number.isFinite(preMarker) && preMarker > seenSignal) {
          seenSignal = preMarker;
        }
        return accepted;
      } catch {
        expires = now() + SITE_SETTINGS_RETRY_MS;
        return value ?? DEFAULT_SITE_SETTINGS;
      }
    })().finally(() => {
      pending = undefined;
    }));

  const checkRemoteSignal = async () => {
    if (!sync.readSignal || !value) return;
    const current = now();
    if (current - lastSignalPollAt < pollMs && !signalCheck) return;
    lastSignalPollAt = current;
    signalCheck ??= (async () => {
      try {
        const marker = await sync.readSignal!();
        if (typeof marker === 'number' && Number.isFinite(marker) && marker > seenSignal) {
          let invalidateOk = true;
          const [reloaded] = await Promise.all([
            reloadLocal(),
            (sync.onRemoteInvalidate ? sync.onRemoteInvalidate() : Promise.resolve()).then(
              () => true,
              () => {
                invalidateOk = false;
                return false;
              }
            )
          ]);
          if (reloaded && invalidateOk && marker > seenSignal) {
            seenSignal = marker;
          }
        }
      } catch {
        // Transient Redis errors must never block SSR or robots.txt reads.
      } finally {
        signalCheck = undefined;
      }
    })();
    await signalCheck;
  };

  const get = async (): Promise<SiteSettings> => {
    if (sync.readSignal && value) {
      await checkRemoteSignal();
    }
    if (expires > now()) return value ?? DEFAULT_SITE_SETTINGS;
    if (!value) {
      return await refresh();
    }
    void refresh();
    return value;
  };
  return Object.assign(get, { reload });
}

let cached: ReturnType<typeof createSiteSettingsCache> | undefined;

function sharedRedisActive(): boolean {
  if (typeof useRuntimeConfig !== 'function' || typeof useStorage !== 'function') {
    return false;
  }
  try {
    return Boolean(useRuntimeConfig()?.redisUrl);
  } catch {
    return false;
  }
}

function settingsCache() {
  cached ??= createSiteSettingsCache(
    async () => {
      const config = useRuntimeConfig();
      const base = (config.apiBaseInternal || config.public.apiBase).replace(/\/$/, '');
      const response = await $fetch<{ data: SiteSettings }>(`${base}/site/settings`, {
        timeout: 3000
      });
      if (!response?.data?.crawlers) throw new Error('invalid site settings response');
      return response.data;
    },
    Date.now,
    {
      readSignal: async () => {
        if (!sharedRedisActive()) return undefined;
        return useStorage('cache').getItem<number>(SITE_SETTINGS_SIGNAL_KEY);
      },
      writeSignal: async marker => {
        if (!sharedRedisActive()) return;
        await useStorage('cache').setItem(SITE_SETTINGS_SIGNAL_KEY, marker, { ttl: PAGE_CACHE_TTL_SECONDS });
      },
      onRemoteInvalidate: async () => {
        if (!sharedRedisActive()) return;
        await clearSitemapStorage();
      }
    }
  );
  return cached;
}

export function getSiteSettings(): Promise<SiteSettings> {
  return settingsCache()();
}

/** Acknowledges invalidation only after a successful API load, including cold starts. */
export function reloadSiteSettings(): Promise<boolean> {
  return settingsCache().reload();
}
