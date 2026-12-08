import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { packageSitemaps } from '../../shared/utils/sitemapBuckets';

export const SITEMAP_WARMUP_LOCK_TTL_SECONDS = 180;

export const SITEMAP_WARMUP_PATHS = [
  '/sitemap_index.xml',
  ...Object.keys(packageSitemaps).map(name => `/__sitemap__/${name}.xml`)
];

export interface WarmupLock {
  release: () => Promise<void>;
}

export interface WarmupOptions {
  signal?: AbortSignal;
  ready?: (signal: AbortSignal) => Promise<boolean>;
  includeVersions?: boolean | (() => Promise<boolean>);
  /**
   * Optional cross-replica coordination lock. Returning null skips warmup because another replica
   * of the same build already claimed the shared Redis warmup slot.
   */
  acquireLock?: (signal: AbortSignal) => Promise<WarmupLock | null>;
}

const RELEASE_LOCK_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

export interface RedisLockClient {
  connect?: () => Promise<unknown>;
  on?: (event: 'error', listener: (error: unknown) => void) => unknown;
  set: (key: string, value: string, expiryMode: 'EX', time: number, setMode: 'NX') => Promise<'OK' | null>;
  eval: (script: string, numkeys: number, ...args: string[]) => Promise<unknown>;
  quit: () => Promise<unknown>;
  disconnect: () => void;
}

export function createRedisLockClient(redisUrl: string): RedisLockClient {
  const client = new Redis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 1000,
    commandTimeout: 1000,
    enableOfflineQueue: false
  });
  client.on('error', () => {});
  return client as unknown as RedisLockClient;
}

async function closeLockClient(client: RedisLockClient): Promise<void> {
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

/**
 * Claims a short-TTL `SET ... NX EX` lock in shared Redis so multiple web replicas booting together
 * do not simultaneously stampede api-ssr and Redis rendering the same 25 sitemaps.
 */
export async function acquireRedisWarmupLock(
  redisUrl: string,
  lockKey: string,
  ttlSeconds = SITEMAP_WARMUP_LOCK_TTL_SECONDS,
  clientFactory: (url: string) => RedisLockClient = createRedisLockClient
): Promise<WarmupLock | null> {
  const token = randomUUID();
  const client = clientFactory(redisUrl);
  client.on?.('error', () => {});
  let acquired: 'OK' | null;
  try {
    await client.connect?.();
    acquired = await client.set(lockKey, token, 'EX', ttlSeconds, 'NX');
  } finally {
    await closeLockClient(client);
  }
  if (acquired !== 'OK') return null;
  return {
    release: async () => {
      const releaser = clientFactory(redisUrl);
      releaser.on?.('error', () => {});
      try {
        await releaser.connect?.();
        await releaser.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
      } finally {
        await closeLockClient(releaser);
      }
    }
  };
}

/** Abort both waits and our ownership of in-flight work, even if a transport ignores cancellation. */
function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Warmup cancelled'));
    };
    work.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(new Error('Warmup cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** Readiness probes bypass Nitro; XML rendering remains sequential and yields to foreground work. */
export async function warmSitemaps(
  fetch: (path: string, signal?: AbortSignal) => Promise<{ status: number }>,
  stopped: () => boolean = () => false,
  hasCapacity: () => boolean = () => true,
  includeFonts: boolean | (() => Promise<boolean>) = true,
  options: WarmupOptions = {}
): Promise<void> {
  const signal = options.signal ?? new AbortController().signal;
  const started = Date.now();
  let paths = SITEMAP_WARMUP_PATHS;
  let success = 0;
  let failed = 0;
  let outcome = 'complete';
  let lock: WarmupLock | null | undefined;
  const cancelled = () => signal.aborted || stopped();
  try {
    if (options.ready) {
      const deadline = started + 10 * 60_000;
      let ready = false;
      while (!cancelled() && Date.now() < deadline) {
        const probe = new AbortController();
        const abort = () => probe.abort();
        signal.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, Math.min(5000, deadline - Date.now()));
        try {
          ready = await cancellable(options.ready(probe.signal), probe.signal);
        } catch {
          /* Connection refusal and timeout are expected while the API starts. */
        } finally {
          clearTimeout(timeout);
          signal.removeEventListener('abort', abort);
        }
        if (ready) break;
        await pause(Math.min(15_000, Math.max(0, deadline - Date.now())), signal);
      }
      if (!ready && !cancelled()) {
        outcome = 'readiness_timeout';
        const versionsEnabled = typeof options.includeVersions !== 'boolean' || options.includeVersions;
        failed = paths.filter(
          path =>
            (typeof includeFonts !== 'boolean' || includeFonts || !path.includes('/fonts-bucket-')) &&
            (versionsEnabled || !path.includes('/versions-bucket-'))
        ).length;
        return;
      }
    }
    if (cancelled()) return;
    if (options.acquireLock) {
      try {
        lock = await cancellable(options.acquireLock(signal), signal);
      } catch {
        if (cancelled()) return;
        // Fail open when Redis is unreachable so sitemaps still warm rather than staying cold.
        lock = undefined;
      }
      if (lock === null) {
        outcome = 'skipped_locked';
        return;
      }
    }
    const fontsEnabled = typeof includeFonts === 'function' ? await cancellable(includeFonts(), signal) : includeFonts;
    const versionsEnabled =
      options.includeVersions === undefined
        ? true
        : typeof options.includeVersions === 'function'
          ? await cancellable(options.includeVersions(), signal)
          : options.includeVersions;
    paths = paths.filter(
      path =>
        (fontsEnabled || !path.includes('/fonts-bucket-')) && (versionsEnabled || !path.includes('/versions-bucket-'))
    );
    for (const path of paths) {
      if (cancelled()) return;
      let ok = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        await pause(attempt ? 15_000 : 0, signal);
        while (!cancelled() && !hasCapacity()) await pause(100, signal);
        if (cancelled()) return;
        try {
          const response = await cancellable(fetch(path, signal), signal);
          if (cancelled()) return;
          ok = response.status === 200;
          if (ok || response.status < 500) break;
        } catch {
          if (cancelled()) return;
        }
      }
      if (ok) success++;
      else {
        failed++;
        console.warn(`[opennavo] sitemap warmup failed: ${path}`);
      }
    }
  } catch {
    if (!cancelled()) outcome = 'error';
  } finally {
    if (cancelled()) outcome = 'cancelled';
    if (lock && (outcome !== 'complete' || failed > 0)) {
      await lock.release().catch(() => undefined);
    }
    console.info(
      `[opennavo] sitemap warmup summary: success=${success} failed=${failed} durationMs=${Date.now() - started} outcome=${outcome}`
    );
  }
}
