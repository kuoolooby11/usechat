import {
  commitIdentityProtection, decryptKeys, deriveKeyFromPassphrase, deriveKeyFromPin, encryptKeys,
  generateBrowserScopedKey, loadBrowserKey, type EncryptedIdentityRecord
} from './key-storage';
import {importFromMnemonic, importFromNsec, importFromStored, type NostrIdentity} from './nostr-identity';

export async function unlockIdentity(record: EncryptedIdentityRecord, secret?: string): Promise<NostrIdentity> {
  const {protectionType, salt} = record;
  let key: CryptoKey;
  if(protectionType === 'none') {
    key = await loadBrowserKey();
    if(!key) throw new Error('Browser key unavailable');
  } else {
    if(!secret || !salt || salt.length < 16) throw new Error('Missing protection credentials');
    switch(protectionType) {
      case 'pin':
        if(!/^\d{4,6}$/.test(secret)) throw new Error('Invalid PIN');
        key = await deriveKeyFromPin(secret, salt);
        break;
      case 'passphrase':
        key = await deriveKeyFromPassphrase(secret, salt);
        break;
      default:
        throw new Error('Unsupported protection type');
    }
  }
  const identity = importFromStored(await decryptKeys(record.iv, record.encryptedKeys, key));
  if(identity.npub !== record.npub) throw new Error('Identity mismatch');
  return identity;
}

export async function changeIdentityProtection(
  record: EncryptedIdentityRecord,
  identity: NostrIdentity,
  type: EncryptedIdentityRecord['protectionType'],
  secret?: string
): Promise<EncryptedIdentityRecord> {
  if(identity.npub !== record.npub) throw new Error('Identity mismatch');
  if(type === 'pin' && !/^\d{6}$/.test(secret ?? '')) throw new Error('A new PIN must contain six digits');
  if(type === 'passphrase' && (secret?.trim().length ?? 0) < 12) throw new Error('Passphrase is too short');
  const salt = type === 'none' ? undefined : crypto.getRandomValues(new Uint8Array(16));
  const key = type === 'none' ? await generateBrowserScopedKey() :
    type === 'pin' ? await deriveKeyFromPin(secret, salt) : await deriveKeyFromPassphrase(secret, salt);
  const {iv, ciphertext} = await encryptKeys({seed: identity.mnemonic, nsec: identity.nsec}, key);
  const updated = {...record, protectionType: type, salt, iv, encryptedKeys: ciphertext};
  await commitIdentityProtection(updated, record, type === 'none' ? key : undefined);
  return updated;
}

export function recoverIdentity(record: EncryptedIdentityRecord, backup: string): NostrIdentity {
  const normalized = backup.trim().replace(/\s+/g, ' ');
  const identity = normalized.includes(' ') ? importFromMnemonic(normalized) : importFromNsec(normalized);
  if(identity.npub !== record.npub) throw new Error('Backup does not match this identity');
  return identity;
}
