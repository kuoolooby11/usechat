// @vitest-environment node
import {webcrypto} from 'node:crypto';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {LOCAL_ATTACHMENT_CHUNK_BYTES, openEncryptedAttachment, writeEncryptedAttachment} from '@lib/phantomchat/local-data-attachment';
import {createWrappedLocalDataKey, LocalDataVault, type LocalDataEnvelope} from '@lib/phantomchat/local-data-vault';

beforeAll(() => { vi.stubGlobal('crypto', webcrypto); });
afterAll(() => { vi.unstubAllGlobals(); });

describe('local attachment streaming', () => {
  async function fixture() {
    const owner = 'a'.repeat(64);
    const secret = new Uint8Array(32).fill(3);
    const vault = await LocalDataVault.unlock(owner, secret, await createWrappedLocalDataKey(owner, secret));
    const chunks = new Map<string, LocalDataEnvelope>();
    const blob = new Blob([new Uint8Array(LOCAL_ATTACHMENT_CHUNK_BYTES).fill(1), new Uint8Array([2, 3])]);
    const envelope = await writeEncryptedAttachment(vault, 'media-1', blob, async(key, chunk) => { chunks.set(key, chunk); });
    return {vault, chunks, envelope};
  }

  it('reads bounded chunks on demand and authenticates size and order', async() => {
    const {vault, chunks, envelope} = await fixture();
    const read = vi.fn(async(key: string) => chunks.get(key));
    const file = await openEncryptedAttachment(vault, 'media-1', envelope, read);
    expect(read).not.toHaveBeenCalled();
    const reader = file.stream.getReader();
    const first = (await reader.read()).value!;
    expect(first.length).toBe(LOCAL_ATTACHMENT_CHUNK_BYTES);
    expect(first[0]).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect((await reader.read()).value).toEqual(new Uint8Array([2, 3]));
    expect((await reader.read()).done).toBe(true);
  });

  it('rejects a substituted manifest, a swapped chunk, or a missing chunk', async() => {
    const {vault, chunks, envelope} = await fixture();
    await expect(openEncryptedAttachment(vault, 'media-2', envelope, async() => undefined)).rejects.toThrow();
    const swapped = await openEncryptedAttachment(vault, 'media-1', envelope, async() => [...chunks.values()][1]);
    await expect(swapped.stream.getReader().read()).rejects.toThrow();
    const missing = await openEncryptedAttachment(vault, 'media-1', envelope, async() => undefined);
    await expect(missing.stream.getReader().read()).rejects.toThrow('Missing');
  });
});
