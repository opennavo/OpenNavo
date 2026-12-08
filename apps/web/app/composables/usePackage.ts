import { ApiError, unwrap } from '@opennavo/api';
import type { PublicComponents } from '@opennavo/api';
import { isValidToken } from '@opennavo/shared';
import type { PackageKind } from '@opennavo/shared';
import {
  getCachedPackageLookup,
  setCachedPackageKind,
  setCachedPackageMissing
} from '../../shared/utils/packageLookupCache';
import { slimPackage } from '~/utils/packageFacts';
import { PACKAGE_SUBPAGES, packagePath } from '~/utils/packageView';
import { withVariantNames } from '~/utils/seoTitles';

type RemovedPackage = PublicComponents['schemas']['RemovedPackage'];

/**
 * Detail data (05 §3): parent route and tabs share one key/request. When the detail is missing
 * (WP2) the lifecycle endpoint decides: a renamed app redirects permanently to its current token
 * with the same language and tab, a removed app renders a 410 summary, anything else is a 404. If
 * that check itself fails the page shows the retryable error state with a 503, so an outage is never
 * cached as 404 or 410. Link apps (store/security plan §4) live under /apps too: tokens are unique
 * across casks and links, so a cask miss is looked up as a link before it counts as missing. Callers
 * use the returned detail's kind for everything after that.
 */
export async function usePackage(kind: PackageKind) {
  const { locale } = useI18n();
  const api = useApi();
  const route = useRoute();
  const localePath = useLocalePath();
  // Composables below run after awaits, where the Nuxt context is gone unless restored.
  const nuxtApp = useNuxtApp();
  const event = useRequestEvent();
  const token = computed(() => String(route.params.token ?? ''));
  const removed = ref<RemovedPackage | null>(null);

  if (!isValidToken(token.value))
    throw createError({ statusCode: 404, statusMessage: 'Package not found', fatal: true });

  const runtimeConfig = import.meta.server ? useRuntimeConfig() : undefined;
  const apiBase = runtimeConfig ? String(runtimeConfig.apiBaseInternal || runtimeConfig.public.apiBase || '') : '';
  const userAgent = import.meta.server && event ? String(event.node.req.headers['user-agent'] ?? '') : '';
  // Multi-replica production uses shared Redis page cache (`redisUrl`), while `/cache/invalidate` hits
  // a single replica and `/cache/probe` sends `OpenNavo-Probe`. Never serve or store cross-request
  // in-process negative 404s when shared Redis is active or during a probe, preventing a sibling
  // replica's stale negative entry from skipping warmup or dropping valid shared Redis page cache.
  const allowNegativeCache = import.meta.server && !runtimeConfig?.redisUrl && !userAgent.includes('OpenNavo-Probe');

  const cachedLookup = import.meta.server ? getCachedPackageLookup(apiBase, kind, token.value) : undefined;
  if (allowNegativeCache && cachedLookup?.state === 'missing') {
    throw createError({ statusCode: 404, statusMessage: 'Package not found', fatal: true });
  }

  // Kinds a token may belong to on this route, in lookup order (preferring cached link resolution).
  const kinds: PackageKind[] =
    kind === 'cask'
      ? cachedLookup?.state === 'kind' && cachedLookup.kind === 'link'
        ? ['link', 'cask']
        : ['cask', 'link']
      : [kind];
  const isNotFound = (error: unknown) => error instanceof ApiError && (error.isNotFound || error.status === 404);

  const result = await useAsyncData(
    () => `package:${kind}:${token.value}:${locale.value}`,
    async () => {
      for (const candidate of kinds) {
        try {
          const detail = await unwrap(
            api.GET('/packages/{kind}/{token}', { params: { path: { kind: candidate, token: token.value } } })
          );
          if (import.meta.server && kind === 'cask') {
            setCachedPackageKind(apiBase, kind, token.value, candidate);
          }
          return detail;
        } catch (error) {
          // Convert business 404s into page 404s; other errors remain retryable page states.
          if (!isNotFound(error)) throw error;
        }
      }
      throw createError({ statusCode: 404, statusMessage: 'Package not found' });
    },
    // T6: the payload keeps only what the pages read; facts carries what the dropped copies held.
    // A variant cask's name says its variant (aerial@beta: "Aerial Beta") for every page that reads it, and so
    // do the apps the detail lists (alternatives).
    { transform: detail => slimPackage(withVariantNames(detail)) }
  );

  if (result.error.value?.statusCode === 404) {
    const lifecycle = await nuxtApp.runWithContext(() =>
      useAsyncData(
        () => `package-lifecycle:${kind}:${token.value}:${locale.value}`,
        async () => {
          const values = await Promise.all(
            kinds.map(candidate =>
              unwrap(
                api.GET('/packages/{kind}/{token}/lifecycle', {
                  params: { path: { kind: candidate, token: token.value } }
                })
              ).catch((error: unknown) => {
                if (isNotFound(error)) return null;
                throw error;
              })
            )
          );
          return values.find(Boolean) ?? null;
        }
      )
    );
    const value = lifecycle.data.value;
    // A failed check keeps the retryable error state; plugins/ssr-errors answers 503 (no-store).
    if (lifecycle.error.value) return { ...result, token, removed };
    if (value?.state === 'renamed') {
      // The same page under the new token: a tab, the troubleshooting page or an intent page.
      const last = route.path.split('/').at(-1);
      const tab = PACKAGE_SUBPAGES.find(page => page === last);
      await nuxtApp.runWithContext(() => navigateTo(localePath(packagePath(value.token, tab)), { redirectCode: 301 }));
    } else if (value?.state === 'removed' && value.removed) {
      removed.value = withVariantNames(value.removed);
      if (event) setResponseStatus(event, 410);
    } else {
      if (allowNegativeCache && value === null) {
        setCachedPackageMissing(apiBase, kind, token.value);
      }
      throw createError({ statusCode: 404, statusMessage: 'Package not found', fatal: true });
    }
  }

  return { ...result, token, removed };
}
