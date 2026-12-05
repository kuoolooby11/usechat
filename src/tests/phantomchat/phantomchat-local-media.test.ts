// @vitest-environment node
/*
 * Local media store: persists own outgoing blobs for instant playback,
 * decoupled from the Blossom upload. Uses fake-indexeddb for real IDB behavior.
 */
import 'fake-indexeddb/auto';
import {webcrypto} from 'node:crypto';
import {beforeAll, afterAll, describe, it, expect, vi} from 'vitest';
import {startLocalDataSession} from '@lib/phantomchat/local-data-session';
import {
  putLocalMedia,
  getLocalMedia,
  deleteLocalMedia,
  clearLocalMedia
} from '@lib/phantomchat/phantomchat-local-media';

beforeAll(async() => {
  vi.stubGlobal('crypto', webcrypto);
  await startLocalDataSession('a'.repeat(64), new Uint8Array(32).fill(12));
});
afterAll(() => { vi.unstubAllGlobals(); });

describe('phantomchat-local-media', () => {
  it('round-trips a blob by id (keyed by ciphertext sha256)', async() => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], {type: 'audio/ogg'});
    await putLocalMedia('sha-abc', blob);
    const got = await getLocalMedia('sha-abc');
    expect(got).not.toBeNull();
    expect(got!.size).toBe(4);
    expect([...new Uint8Array(await got!.arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });

  it('stores only authenticated envelopes and separates owners using the same id', async() => {
    const id = 'sha-owner-scope';
    await putLocalMedia(id, new Blob(['unique-plaintext'], {type: 'text/plain'}));
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('phantomchat-local-media', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const chunk = await new Promise<any>((resolve, reject) => {
      const request = database.transaction('encrypted-media-chunks').objectStore('encrypted-media-chunks').getAll();
      request.onsuccess = () => resolve(request.result.at(-1));
      request.onerror = () => reject(request.error);
    });
    database.close();
    expect(chunk.bytes).toBeUndefined();
    expect(chunk.sealed.iv).toHaveLength(12);
    expect(Buffer.from(chunk.sealed.ciphertext).includes(Buffer.from('unique-plaintext'))).toBe(false);
    await startLocalDataSession('b'.repeat(64), new Uint8Array(32).fill(13));
    try {
      expect(await getLocalMedia(id)).toBeNull();
    } finally {
      await startLocalDataSession('a'.repeat(64), new Uint8Array(32).fill(12));
    }
    expect(await (await getLocalMedia(id))?.text()).toBe('unique-plaintext');
  });

  it('returns null for a missing id (renderer falls back to Blossom)', async() => {
    expect(await getLocalMedia('missing-' + Date.now())).toBeNull();
  });

  it('deletes an entry', async() => {
    await putLocalMedia('sha-del', new Blob([new Uint8Array([9])]));
    await deleteLocalMedia('sha-del');
    expect(await getLocalMedia('sha-del')).toBeNull();
  });

  it('clear wipes the store (logout)', async() => {
    await putLocalMedia('sha-clear', new Blob([new Uint8Array([7])]));
    await clearLocalMedia();
    expect(await getLocalMedia('sha-clear')).toBeNull();
  });
});
