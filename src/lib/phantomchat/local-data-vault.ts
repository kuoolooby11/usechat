/**
 * Web Crypto primitives for account-scoped persistent records.
 * Storage callers supply a canonical namespace and primary key for each record.
 */
export type LocalDataEnvelope = Readonly<{
  version: 1;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}>;

export type WrappedLocalDataKey = LocalDataEnvelope & Readonly<{salt: Uint8Array}>;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const algorithm = {name: 'AES-GCM', length: 256} as const;
const recordUsages: KeyUsage[] = ['encrypt', 'decrypt'];

function assertOwner(owner: string) {
  if(!/^[0-9a-f]{64}$/.test(owner)) throw new TypeError('Expected a full lowercase Nostr public key');
}

function context(...fields: string[]): Uint8Array {
  return encoder.encode(JSON.stringify(fields));
}

function parameters(iv: Uint8Array, additionalData: Uint8Array): AesGcmParams {
  return {name: 'AES-GCM', iv, additionalData, tagLength: 128};
}

function checkEnvelope(envelope: LocalDataEnvelope) {
  if(envelope.version !== 1 || envelope.iv.byteLength !== 12 || envelope.ciphertext.byteLength < 16) {
    throw new TypeError('Invalid local data envelope');
  }
}

async function deriveWrappingKey(owner: string, unlockedSecret: Uint8Array, salt: Uint8Array) {
  assertOwner(owner);
  if(unlockedSecret.byteLength !== 32 || salt.byteLength !== 32) throw new TypeError('Invalid key input');
  const material = await crypto.subtle.importKey('raw', unlockedSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt,
    info: context('usechat-local-data-key-v1', owner)
  }, material, algorithm, false, ['wrapKey', 'unwrapKey']);
}

/** Takes an already authenticated identity secret. The secret is HKDF input only. */
export async function createWrappedLocalDataKey(owner: string, unlockedSecret: Uint8Array): Promise<WrappedLocalDataKey> {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const wrappingKey = await deriveWrappingKey(owner, unlockedSecret, salt);
  const dataKey = await crypto.subtle.generateKey(algorithm, true, recordUsages);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.wrapKey(
    'raw', dataKey, wrappingKey, parameters(iv, context('usechat-local-data-wrap-v1', owner))
  );
  return {version: 1, salt, iv, ciphertext};
}

export class LocalDataVault {
  private constructor(readonly owner: string, private key: CryptoKey | undefined) {}

  static async unlock(owner: string, unlockedSecret: Uint8Array, wrapped: WrappedLocalDataKey) {
    checkEnvelope(wrapped);
    const wrappingKey = await deriveWrappingKey(owner, unlockedSecret, wrapped.salt);
    const key = await crypto.subtle.unwrapKey(
      'raw', wrapped.ciphertext, wrappingKey,
      parameters(wrapped.iv, context('usechat-local-data-wrap-v1', owner)),
      algorithm, false, recordUsages
    );
    return new LocalDataVault(owner, key);
  }

  lock() {
    this.key = undefined;
  }

  private requireKey() {
    if(!this.key) throw new Error('Local data vault is locked');
    return this.key;
  }

  async encrypt(namespace: string, primaryKey: string, value: string): Promise<LocalDataEnvelope> {
    const bytes = encoder.encode(value);
    try {
      return await this.encryptBytes(namespace, primaryKey, bytes);
    } finally {
      bytes.fill(0);
    }
  }

  async encryptBytes(namespace: string, primaryKey: string, bytes: Uint8Array): Promise<LocalDataEnvelope> {
    const key = this.requireKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      parameters(iv, context('usechat-local-data-record-v1', this.owner, namespace, primaryKey)),
      key, bytes
    );
    this.requireKey();
    return {version: 1, iv, ciphertext};
  }

  async decrypt(namespace: string, primaryKey: string, envelope: LocalDataEnvelope): Promise<string> {
    const plaintext = await this.decryptBytes(namespace, primaryKey, envelope);
    try {
      return decoder.decode(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  async decryptBytes(namespace: string, primaryKey: string, envelope: LocalDataEnvelope): Promise<Uint8Array> {
    const key = this.requireKey();
    checkEnvelope(envelope);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
      parameters(envelope.iv, context('usechat-local-data-record-v1', this.owner, namespace, primaryKey)),
      key, envelope.ciphertext
    ));
    try {
      this.requireKey();
      return plaintext;
    } catch(error) {
      plaintext.fill(0);
      throw error;
    }
  }
}
