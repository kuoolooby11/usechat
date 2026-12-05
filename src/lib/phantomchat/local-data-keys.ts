import {closeOnVersionChange} from './idb-close-on-versionchange';
import {createWrappedLocalDataKey, LocalDataVault, type WrappedLocalDataKey} from './local-data-vault';

async function openKeys(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('usechat-local-data-keys', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('wrapped-keys'); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(closeOnVersionChange(request.result));
  });
}

/** Concurrent tabs always reopen the winning wrapped key before encrypting records. */
export async function openLocalDataVault(owner: string, identitySecret: Uint8Array) {
  const db = await openKeys();
  try {
    const existing = await new Promise<WrappedLocalDataKey | undefined>((resolve, reject) => {
      const request = db.transaction('wrapped-keys').objectStore('wrapped-keys').get(owner);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    if(existing) return await LocalDataVault.unlock(owner, identitySecret, existing);

    const candidate = await createWrappedLocalDataKey(owner, identitySecret);
    const chosen = await new Promise<WrappedLocalDataKey>((resolve, reject) => {
      const tx = db.transaction('wrapped-keys', 'readwrite');
      const store = tx.objectStore('wrapped-keys');
      const lookup = store.get(owner);
      let key = candidate;
      lookup.onsuccess = () => {
        if(lookup.result) key = lookup.result;
        else store.add(candidate, owner);
      };
      tx.oncomplete = () => resolve(key);
      tx.onabort = () => reject(tx.error);
    });
    return await LocalDataVault.unlock(owner, identitySecret, chosen);
  } finally {
    db.close();
  }
}
