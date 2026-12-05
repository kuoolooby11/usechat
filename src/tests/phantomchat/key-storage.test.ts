import 'fake-indexeddb/auto';
import {describe, it, expect, beforeEach} from 'vitest';
import {
  generateBrowserScopedKey,
  deriveKeyFromPin,
  deriveKeyFromPassphrase,
  encryptKeys,
  decryptKeys,
  saveEncryptedIdentity,
  loadEncryptedIdentity,
  loadBrowserKey,
  commitIdentityProtection,
  startIdentitySession,
  forgetIdentitySession,
  readIdentitySessionRevision,
  deleteEncryptedIdentity
} from '@lib/phantomchat/key-storage';
import {changeIdentityProtection, recoverIdentity, unlockIdentity} from '@lib/phantomchat/identity-protection';
import {importFromMnemonic, importFromNsec} from '@lib/phantomchat/nostr-identity';

describe('key-storage', () => {
  describe('generateBrowserScopedKey', () => {
    it('returns a CryptoKey', async() => {
      const key = await generateBrowserScopedKey();
      expect(key).toBeInstanceOf(CryptoKey);
    });

    it('returns a non-exportable key', async() => {
      const key = await generateBrowserScopedKey();
      expect(key.extractable).toBe(false);
    });

    it('key supports encrypt and decrypt', async() => {
      const key = await generateBrowserScopedKey();
      expect(key.usages).toContain('encrypt');
      expect(key.usages).toContain('decrypt');
    });
  });

  describe('deriveKeyFromPin', () => {
    it('returns a CryptoKey derived via PBKDF2', async() => {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKeyFromPin('1234', salt);
      expect(key).toBeInstanceOf(CryptoKey);
    });

    it('produces deterministic key for same pin and salt', async() => {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key1 = await deriveKeyFromPin('1234', salt);
      const key2 = await deriveKeyFromPin('1234', salt);
      // Encrypt same data with both keys, results should decrypt with either
      const testData = {seed: 'test seed', nsec: 'nsec1test'};
      const encrypted = await encryptKeys(testData, key1);
      const decrypted = await decryptKeys(encrypted.iv, encrypted.ciphertext, key2);
      expect(decrypted).toEqual(testData);
    });
  });

  describe('deriveKeyFromPassphrase', () => {
    it('returns a CryptoKey via PBKDF2', async() => {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKeyFromPassphrase('mypassword', salt);
      expect(key).toBeInstanceOf(CryptoKey);
    });
  });

  describe('encryptKeys / decryptKeys', () => {
    it('roundtrip returns original data', async() => {
      const key = await generateBrowserScopedKey();
      const data = {seed: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', nsec: 'nsec1abc123'};
      const {iv, ciphertext} = await encryptKeys(data, key);
      const result = await decryptKeys(iv, ciphertext, key);
      expect(result).toEqual(data);
    });

    it('wrong key throws on decrypt', async() => {
      const key1 = await generateBrowserScopedKey();
      const key2 = await generateBrowserScopedKey();
      const data = {seed: 'test seed', nsec: 'nsec1test'};
      const {iv, ciphertext} = await encryptKeys(data, key1);
      await expect(decryptKeys(iv, ciphertext, key2)).rejects.toThrow();
    });

    it('iv is a Uint8Array of length 12', async() => {
      const key = await generateBrowserScopedKey();
      const data = {seed: 'test', nsec: 'nsec1test'};
      const {iv} = await encryptKeys(data, key);
      expect(iv).toBeInstanceOf(Uint8Array);
      expect(iv.length).toBe(12);
    });
  });

  describe('IndexedDB storage', () => {
    beforeEach(async() => {
      await deleteEncryptedIdentity();
    });

    it('saveEncryptedIdentity and loadEncryptedIdentity roundtrip', async() => {
      const key = await generateBrowserScopedKey();
      const data = {seed: 'test seed phrase', nsec: 'nsec1test'};
      const {iv, ciphertext} = await encryptKeys(data, key);

      const record = {
        id: 'current' as const,
        npub: 'npub1test',
        protectionType: 'none' as const,
        iv,
        encryptedKeys: ciphertext,
        createdAt: Date.now()
      };

      await saveEncryptedIdentity(record);
      const loaded = await loadEncryptedIdentity();
      expect(loaded).not.toBeNull();
      expect(loaded!.npub).toBe('npub1test');
      expect(loaded!.protectionType).toBe('none');
    });

    it('loadEncryptedIdentity returns null when nothing stored', async() => {
      const result = await loadEncryptedIdentity();
      expect(result).toBeNull();
    });

    it('deleteEncryptedIdentity removes stored data', async() => {
      const key = await generateBrowserScopedKey();
      const data = {seed: 'test', nsec: 'nsec1test'};
      const {iv, ciphertext} = await encryptKeys(data, key);

      await saveEncryptedIdentity({
        id: 'current',
        npub: 'npub1test',
        protectionType: 'none' as const,
        iv,
        encryptedKeys: ciphertext,
        createdAt: Date.now()
      });

      await deleteEncryptedIdentity();
      const result = await loadEncryptedIdentity();
      expect(result).toBeNull();
    });

    it('full roundtrip: generate key -> encrypt -> store -> load -> decrypt', async() => {
      const key = await generateBrowserScopedKey();
      const originalData = {seed: 'leader monkey parrot ring guide accident before fence cannon height naive bean', nsec: 'nsec1xyz'};
      const {iv, ciphertext} = await encryptKeys(originalData, key);

      await saveEncryptedIdentity({
        id: 'current',
        npub: 'npub1full',
        protectionType: 'none' as const,
        iv,
        encryptedKeys: ciphertext,
        createdAt: Date.now()
      });

      const loaded = await loadEncryptedIdentity();
      expect(loaded).not.toBeNull();

      const decrypted = await decryptKeys(loaded!.iv, loaded!.encryptedKeys, key);
      expect(decrypted).toEqual(originalData);
    });
  });

  it('unlocks legacy PINs and commits recovery without overwriting a newer revision', async() => {
    await deleteEncryptedIdentity();
    const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const identity = importFromMnemonic(phrase);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const {iv, ciphertext} = await encryptKeys({seed: phrase, nsec: identity.nsec}, await deriveKeyFromPin('0472', salt));
    const legacy = {id: 'current' as const, npub: identity.npub, protectionType: 'pin' as const, salt, iv,
      encryptedKeys: ciphertext, createdAt: 10, displayName: 'Fixture'};
    const snapshot = ({iv, encryptedKeys, salt, ...metadata}: typeof legacy | Awaited<ReturnType<typeof loadEncryptedIdentity>>) => ({
      ...metadata, iv: Array.from(iv), encryptedKeys: Array.from(new Uint8Array(encryptedKeys)), salt: salt && Array.from(salt)
    });
    await commitIdentityProtection(legacy, null);
    expect(await loadBrowserKey()).toBeNull();
    await expect(unlockIdentity(legacy, '0473')).rejects.toThrow();
    expect(snapshot(await loadEncryptedIdentity())).toEqual(snapshot(legacy));
    expect((await unlockIdentity(legacy, '0472')).npub).toBe(identity.npub);
    expect(() => recoverIdentity(legacy, importFromNsec('13'.repeat(32)).nsec)).toThrow();
    expect(recoverIdentity(legacy, phrase).npub).toBe(identity.npub);
    const passphrase = '  driftwood and moss  ';
    const protectedRecord = await changeIdentityProtection(legacy, identity, 'passphrase', passphrase);
    await expect(unlockIdentity(protectedRecord, passphrase.trim())).rejects.toThrow();
    expect((await unlockIdentity(protectedRecord, passphrase)).npub).toBe(identity.npub);
    await expect(changeIdentityProtection(legacy, identity, 'none')).rejects.toThrow();
    expect(await loadBrowserKey()).toBeNull();
    expect(snapshot(await loadEncryptedIdentity())).toEqual(snapshot(protectedRecord));
    const recovered = await changeIdentityProtection(protectedRecord, recoverIdentity(protectedRecord, identity.nsec), 'none');
    expect((await unlockIdentity(recovered)).npub).toBe(identity.npub);
    expect(recovered.displayName).toBe('Fixture');
    expect(recovered.createdAt).toBe(10);
    expect((await loadBrowserKey())?.extractable).toBe(false);
  });
  it('forgets remembered credentials without allowing stale login or another account to claim the profile', async() => {
    await deleteEncryptedIdentity();
    const identity = importFromNsec('12'.repeat(32));
    const revision = await readIdentitySessionRevision();
    const browserKey = await generateBrowserScopedKey();
    const {iv, ciphertext} = await encryptKeys({seed: '', nsec: identity.nsec}, browserKey);
    const record = {id: 'current' as const, npub: identity.npub, protectionType: 'none' as const,
      iv, encryptedKeys: ciphertext, createdAt: 1};
    await startIdentitySession(identity.npub, revision, {record, browserKey});
    expect((await loadEncryptedIdentity())?.npub).toBe(identity.npub);
    await forgetIdentitySession(identity.npub);
    expect(await loadEncryptedIdentity()).toBeNull();
    expect(await loadBrowserKey()).toBeNull();
    await expect(startIdentitySession(identity.npub, revision, {record, browserKey})).rejects.toThrow('identity-session-ended');

    const currentRevision = await readIdentitySessionRevision();
    const other = importFromNsec('13'.repeat(32));
    await expect(startIdentitySession(other.npub, currentRevision)).rejects.toThrow('identity-profile-conflict');
    await startIdentitySession(identity.npub, currentRevision);
    expect(await loadEncryptedIdentity()).toBeNull();
    expect(await loadBrowserKey()).toBeNull();
  });

});
