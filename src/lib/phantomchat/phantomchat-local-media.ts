/** Account-scoped encrypted cache for outgoing attachment bytes. */
import {openEncryptedAttachment, writeEncryptedAttachment} from './local-data-attachment';
import {openVersionedLocalStore} from './local-data-migration';
import {getLocalDataSession} from './local-data-session';
import type {LocalDataEnvelope} from './local-data-vault';

const DB_NAME = 'phantomchat-local-media';
const MANIFESTS = 'encrypted-media';
const CHUNKS = 'encrypted-media-chunks';
const MAX_ENTRIES = 200;

type MediaManifest = {owner: string; id: string; generation: string; savedAt: number; sealed: LocalDataEnvelope};
type MediaChunk = {owner: string; generation: string; key: string; sealed: LocalDataEnvelope};

function openDB() {
  return openVersionedLocalStore(DB_NAME, 2, db => {
    // The old media store has no owner field. Preserve it for explicit,
    // ownership-verified recovery, and never return its unauthenticated bytes.
    if(!db.objectStoreNames.contains(MANIFESTS)) {
      const store = db.createObjectStore(MANIFESTS, {keyPath: ['owner', 'id']});
      store.createIndex('savedAt', ['owner', 'savedAt']);
      db.createObjectStore(CHUNKS, {keyPath: ['owner', 'generation', 'key']});
    }
  });
}

function read<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function commit(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Local media write aborted'));
  });
}

function removeChunks(tx: IDBTransaction, owner: string, generation: string) {
  tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([owner, generation], [owner, generation, []]));
}

/** Save chunks first and publish the manifest only after their commits. */
export async function putLocalMedia(id: string, blob: Blob): Promise<void> {
  const session = getLocalDataSession();
  if(!session) return;
  const {owner} = session;
  let db: IDBDatabase | undefined;
  const generation = crypto.randomUUID();
  try {
    const vault = await session.vault;
    const connection = db = await openDB();
    const manifest = await writeEncryptedAttachment(vault, id, blob, async(key, sealed) => {
      if(getLocalDataSession() !== session) throw new Error('Local data session ended');
      const tx = connection.transaction(CHUNKS, 'readwrite');
      const finished = commit(tx);
      const row: MediaChunk = {owner, generation, key, sealed};
      tx.objectStore(CHUNKS).put(row);
      await finished;
    });
    if(getLocalDataSession() !== session) throw new Error('Local data session ended');

    const tx = connection.transaction([MANIFESTS, CHUNKS], 'readwrite');
    const finished = commit(tx);
    const store = tx.objectStore(MANIFESTS);
    const lookup = store.get([owner, id]);
    lookup.onsuccess = () => {
      if(getLocalDataSession() !== session) { tx.abort(); return; }
      if(lookup.result) {
        // The id is a content hash. Keep any already published generation so
        // concurrent readers can finish streaming it without missing chunks.
        removeChunks(tx, owner, generation);
        return;
      }
      const row: MediaManifest = {owner, id, generation, savedAt: Date.now(), sealed: manifest};
      store.put(row);
      const index = store.index('savedAt');
      const range = IDBKeyRange.bound([owner, 0], [owner, Infinity]);
      const count = index.count(range);
      count.onsuccess = () => {
        let excess = count.result - MAX_ENTRIES;
        if(excess <= 0) return;
        const oldest = index.openCursor(range);
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if(!cursor || excess-- <= 0) return;
          removeChunks(tx, owner, (cursor.value as MediaManifest).generation);
          cursor.delete();
          cursor.continue();
        };
      };
    };
    await finished;
  } catch{
    // Local cache failure must not interrupt the independent encrypted upload.
    if(db) {
      try {
        const tx = db.transaction(CHUNKS, 'readwrite');
        const finished = commit(tx);
        removeChunks(tx, owner, generation);
        await finished;
      } catch{}
    }
  } finally {
    db?.close();
  }
}

/** Read at most one encrypted chunk per pull. Cancel the stream to release the handle. */
export async function streamLocalMedia(id: string): Promise<{stream: ReadableStream<Uint8Array>; size: number; type: string} | null> {
  const session = getLocalDataSession();
  if(!session) return null;
  const {owner} = session;
  let db: IDBDatabase | undefined;
  try {
    const vault = await session.vault;
    const connection = db = await openDB();
    const row = await read<MediaManifest | undefined>(connection.transaction(MANIFESTS).objectStore(MANIFESTS).get([owner, id]));
    if(!row || getLocalDataSession() !== session) { connection.close(); return null; }
    const file = await openEncryptedAttachment(vault, id, row.sealed, async(key) => {
      if(getLocalDataSession() !== session) throw new Error('Local data session ended');
      const chunk = await read<MediaChunk | undefined>(connection.transaction(CHUNKS).objectStore(CHUNKS).get([owner, row.generation, key]));
      return chunk?.sealed;
    });
    const reader = file.stream.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const {done, value} = await reader.read();
          if(done) { connection.close(); controller.close(); }
          else controller.enqueue(value);
        } catch(error) {
          connection.close();
          throw error;
        }
      },
      async cancel() { connection.close(); await reader.cancel(); }
    }, {highWaterMark: 0});
    return {size: file.size, type: file.type, stream};
  } catch{
    db?.close();
    return null;
  }
}

export async function getLocalMedia(id: string): Promise<Blob | null> {
  try {
    const file = await streamLocalMedia(id);
    return file ? await new Response(file.stream, {headers: {'Content-Type': file.type}}).blob() : null;
  } catch{
    return null;
  }
}

async function deleteMedia(id?: string) {
  const session = getLocalDataSession();
  if(!session) return;
  let db: IDBDatabase | undefined;
  try {
    db = await openDB();
    const tx = db.transaction([MANIFESTS, CHUNKS], 'readwrite');
    const finished = commit(tx);
    const store = tx.objectStore(MANIFESTS);
    const range = id === undefined ? IDBKeyRange.bound([session.owner], [session.owner, []]) : IDBKeyRange.only([session.owner, id]);
    const request = store.openCursor(range);
    request.onsuccess = () => {
      const cursor = request.result;
      if(!cursor) return;
      const row = cursor.value as MediaManifest;
      removeChunks(tx, row.owner, row.generation);
      cursor.delete();
      cursor.continue();
    };
    await finished;
  } catch{} finally {
    db?.close();
  }
}

export function deleteLocalMedia(id: string) { return deleteMedia(id); }
export function clearLocalMedia() { return deleteMedia(); }
