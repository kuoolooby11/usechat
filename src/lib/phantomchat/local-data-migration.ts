import {closeOnVersionChange} from './idb-close-on-versionchange';
import type {LocalDataEnvelope, LocalDataVault} from './local-data-vault';

export class StorageUpgradeBlocked extends Error {
  constructor() {
    super('本地数据升级被旧标签页或后台任务阻塞。请关闭其他 UseChat 标签页，然后重试。');
    this.name = 'StorageUpgradeBlocked';
  }
}

/**
 * An explicit version pins the minimum reader/writer generation. A successful
 * open means all connections at lower versions have closed; opening with their
 * old explicit version then fails with VersionError.
 */
export function openVersionedLocalStore(name: string, version: number, upgrade: (db: IDBDatabase) => void) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    let blocked = false;
    request.onupgradeneeded = () => upgrade(request.result);
    request.onblocked = () => {
      blocked = true;
      reject(new StorageUpgradeBlocked());
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = closeOnVersionChange(request.result);
      if(blocked) db.close();
      else resolve(db);
    };
  });
}

/**
 * Produce a validated replacement outside the IDB transaction: WebCrypto
 * waits would otherwise let an idle write transaction auto-commit.
 */
export async function sealMigrationRecord(
  vault: LocalDataVault, namespace: string, stableKey: string, snapshot: string
): Promise<LocalDataEnvelope> {
  const sealed = await vault.encrypt(namespace, stableKey, snapshot);
  if(await vault.decrypt(namespace, stableKey, sealed) !== snapshot) throw new Error('Migration integrity check failed');
  return sealed;
}

/**
 * Persist, read back and compare the encrypted replacement in one transaction.
 * Abort leaves the original intact, including when quota is exceeded.
 */
export function replaceMigratedRecord<T>(
  db: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  replace: (current: T | undefined) => T | undefined,
  verify: (candidate: T) => boolean
): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Migration transaction aborted'));

    const read = store.get(key);
    read.onsuccess = () => {
      try {
        const candidate = replace(read.result);
        if(candidate === undefined) return;
        const put = store.keyPath === null ? store.put(candidate, key) : store.put(candidate);
        put.onsuccess = () => {
          const check = store.get(key);
          check.onsuccess = () => {
            try {
              if(!check.result || !verify(check.result)) transaction.abort();
            } catch {
              transaction.abort();
            }
          };
        };
      } catch {
        try { transaction.abort(); } catch { /* A failing write may already have aborted. */ }
      }
    };
  });
}
