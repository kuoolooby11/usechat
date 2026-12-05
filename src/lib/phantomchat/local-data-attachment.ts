import type {LocalDataEnvelope, LocalDataVault} from './local-data-vault';

export const LOCAL_ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
const manifestNamespace = 'local-attachment/manifest';
const chunkNamespace = 'local-attachment/chunk';
type AttachmentManifest = {generation: string; size: number; type: string};
type WriteChunk = (key: string, chunk: LocalDataEnvelope) => Promise<void>;
type ReadChunk = (key: string) => Promise<LocalDataEnvelope | undefined>;

function chunkKey(primaryKey: string, generation: string, index: number) {
  return JSON.stringify([primaryKey, generation, index]);
}

/**
 * Writes bounded encrypted chunks under a fresh generation. Persist the
 * returned manifest only after the write completes. Callers can collect
 * unpublished generations following an interrupted write.
 */
export async function writeEncryptedAttachment(vault: LocalDataVault, primaryKey: string, blob: Blob, write: WriteChunk) {
  const generation = crypto.randomUUID();
  for(let start = 0, index = 0; start < blob.size; start += LOCAL_ATTACHMENT_CHUNK_BYTES, ++index) {
    const bytes = new Uint8Array(await blob.slice(start, start + LOCAL_ATTACHMENT_CHUNK_BYTES).arrayBuffer());
    try {
      const key = chunkKey(primaryKey, generation, index);
      await write(key, await vault.encryptBytes(chunkNamespace, key, bytes));
    } finally {
      bytes.fill(0);
    }
  }
  const manifest: AttachmentManifest = {generation, size: blob.size, type: blob.type};
  return vault.encrypt(manifestNamespace, primaryKey, JSON.stringify(manifest));
}

export async function openEncryptedAttachment(
  vault: LocalDataVault, primaryKey: string, envelope: LocalDataEnvelope, read: ReadChunk
) {
  const manifest: AttachmentManifest = JSON.parse(await vault.decrypt(manifestNamespace, primaryKey, envelope));
  if(!Number.isSafeInteger(manifest.size) || manifest.size < 0 || typeof manifest.type !== 'string' ||
    typeof manifest.generation !== 'string') throw new Error('Invalid attachment manifest');

  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if(offset === manifest.size) {
        controller.close();
        return;
      }
      const key = chunkKey(primaryKey, manifest.generation, offset / LOCAL_ATTACHMENT_CHUNK_BYTES);
      const envelope = await read(key);
      if(!envelope) throw new Error('Missing encrypted attachment chunk');
      const bytes = await vault.decryptBytes(chunkNamespace, key, envelope);
      if(bytes.length !== Math.min(LOCAL_ATTACHMENT_CHUNK_BYTES, manifest.size - offset)) {
        bytes.fill(0);
        throw new Error('Invalid attachment chunk length');
      }
      offset += bytes.length;
      controller.enqueue(bytes);
    }
  }, {highWaterMark: 0});
  return {size: manifest.size, type: manifest.type, stream};
}
