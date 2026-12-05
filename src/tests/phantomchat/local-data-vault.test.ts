import {webcrypto} from 'node:crypto';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {createWrappedLocalDataKey, LocalDataVault} from '@lib/phantomchat/local-data-vault';

beforeAll(() => { vi.stubGlobal('crypto', webcrypto); });
afterAll(() => { vi.unstubAllGlobals(); });

const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const secret = new Uint8Array(32).fill(2);
const wrongSecret = new Uint8Array(32).fill(3);

describe('local data vault', () => {
  it('restores authenticated records after reopening and gives repeated writes fresh IVs', async() => {
    const wrapped = await createWrappedLocalDataKey(owner, secret);
    const vault = await LocalDataVault.unlock(owner, secret, wrapped);
    const text = '本地敏感内容';
    const first = await vault.encrypt('messages', 'record-1', text);
    const second = await vault.encrypt('messages', 'record-1', text);
    expect(first.iv).not.toEqual(second.iv);
    expect([...new Uint8Array(first.ciphertext)]).not.toEqual([...new Uint8Array(second.ciphertext)]);
    vault.lock();
    const reopened = await LocalDataVault.unlock(owner, secret, wrapped);
    expect(await reopened.decrypt('messages', 'record-1', first)).toBe(text);
  });

  it('rejects a different identity, corrupted ciphertext, and substitution across records and stores', async() => {
    const wrapped = await createWrappedLocalDataKey(owner, secret);
    await expect(LocalDataVault.unlock(owner, wrongSecret, wrapped)).rejects.toThrow();
    await expect(LocalDataVault.unlock(other, secret, wrapped)).rejects.toThrow();
    const vault = await LocalDataVault.unlock(owner, secret, wrapped);
    const encrypted = await vault.encrypt('friendship', 'r1', 'nickname and note');
    await expect(vault.decrypt('messages', 'r1', encrypted)).rejects.toThrow();
    await expect(vault.decrypt('friendship', 'r2', encrypted)).rejects.toThrow();
    new Uint8Array(encrypted.ciphertext)[0] ^= 1;
    await expect(vault.decrypt('friendship', 'r1', encrypted)).rejects.toThrow();
  });

  it('rejects in-flight and future reads when the vault locks', async() => {
    const vault = await LocalDataVault.unlock(owner, secret, await createWrappedLocalDataKey(owner, secret));
    const encrypted = await vault.encrypt('messages', 'r1', 'local history');
    const pending = vault.decrypt('messages', 'r1', encrypted);
    vault.lock();
    await expect(pending).rejects.toThrow('locked');
    await expect(vault.encrypt('messages', 'r2', 'new message')).rejects.toThrow('locked');
  });
});
