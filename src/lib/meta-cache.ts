import type { Provider, SessionMeta } from '@/types';
import {
  openJournalDB,
  SESSION_META_CACHE_PROVIDER_INDEX,
  SESSION_META_CACHE_STORE_NAME,
} from '@/lib/journal-db';

export const META_CACHE_SCHEMA_VERSION = 1;

export interface CachedSessionMetaRecord {
  cacheKey: string;
  provider: Provider;
  schemaVersion: number;
  mtimeMs: number;
  size: number;
  workspaceKey?: string;
  meta: SessionMeta;
}

export function makeMetaCacheKey(provider: Provider, fileKey: string): string {
  return `${provider}:${fileKey}`;
}

export async function loadProviderMetaCache(
  provider: Provider,
): Promise<Map<string, CachedSessionMetaRecord>> {
  try {
    const database = await openJournalDB();
    return await new Promise<Map<string, CachedSessionMetaRecord>>((resolve, reject) => {
      const transaction = database.transaction(SESSION_META_CACHE_STORE_NAME, 'readonly');
      const index = transaction
        .objectStore(SESSION_META_CACHE_STORE_NAME)
        .index(SESSION_META_CACHE_PROVIDER_INDEX);
      const request = index.getAll(IDBKeyRange.only(provider));

      request.onsuccess = () => {
        const result = new Map<string, CachedSessionMetaRecord>();
        for (const record of (request.result ?? []) as CachedSessionMetaRecord[]) {
          if (record?.schemaVersion === META_CACHE_SCHEMA_VERSION && record.cacheKey) {
            result.set(record.cacheKey, record);
          }
        }
        resolve(result);
      };
      request.onerror = () => reject(request.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Meta cache read aborted'));
    });
  } catch {
    return new Map();
  }
}

export async function saveProviderMetaCache(
  provider: Provider,
  updates: readonly CachedSessionMetaRecord[],
  validCacheKeys?: ReadonlySet<string>,
): Promise<void> {
  if (updates.length === 0 && !validCacheKeys) return;

  try {
    const database = await openJournalDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SESSION_META_CACHE_STORE_NAME, 'readwrite');
      const store = transaction.objectStore(SESSION_META_CACHE_STORE_NAME);

      const writeUpdates = () => {
        for (const record of updates) {
          store.put(record);
        }
      };

      if (validCacheKeys) {
        const index = store.index(SESSION_META_CACHE_PROVIDER_INDEX);
        const keysRequest = index.getAllKeys(IDBKeyRange.only(provider));
        keysRequest.onsuccess = () => {
          for (const key of keysRequest.result) {
            if (typeof key === 'string' && !validCacheKeys.has(key)) {
              store.delete(key);
            }
          }
          writeUpdates();
        };
        keysRequest.onerror = () => reject(keysRequest.error);
      } else {
        writeUpdates();
      }

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Meta cache write aborted'));
    });
  } catch {
    // Persistence failures must not break folder loading.
  }
}
