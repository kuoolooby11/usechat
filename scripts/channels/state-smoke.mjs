import 'fake-indexeddb/auto';
import {build} from 'esbuild';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

export async function stateSmoke(stableTree, previewTree) {
  mkdirSync('.channel-build', {recursive: true});
  const dir = mkdtempSync(resolve('.channel-build/state-'));
  const stores = [];
  const keys = [];
  try {
    for(const [name, tree] of [['stable', stableTree], ['preview', previewTree]]) {
      const outfile = join(dir, name + '.mjs');
      await build({entryPoints: [join(tree, 'src/lib/phantomchat/message-store.ts')], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'silent'});
      const {MessageStore} = await import(pathToFileURL(outfile).href);
      stores.push(MessageStore);
      const keyFile = join(dir, name + '-keys.mjs');
      await build({entryPoints: [join(tree, 'src/lib/phantomchat/key-storage.ts')], bundle: true, platform: 'node', format: 'esm', outfile: keyFile, logLevel: 'silent'});
      keys.push(await import(pathToFileURL(keyFile).href));
    }
    const [stableKeys, previewKeys] = keys;
    const wrappingKey = await stableKeys.generateBrowserScopedKey();
    await stableKeys.saveBrowserKey(wrappingKey);
    const secret = {seed: 'disposable-fixture-seed', nsec: 'disposable-fixture-nsec'};
    const encrypted = await stableKeys.encryptKeys(secret, wrappingKey);
    await stableKeys.saveEncryptedIdentity({id: 'current', npub: 'fixture-public-key', protectionType: 'none', iv: encrypted.iv, encryptedKeys: encrypted.ciphertext, createdAt: 1});
    const identity = await previewKeys.loadEncryptedIdentity();
    assert.deepEqual(await previewKeys.decryptKeys(identity.iv, identity.encryptedKeys, await previewKeys.loadBrowserKey()), secret);
    await previewKeys.saveEncryptedIdentity({...identity, displayName: 'Preview edit'});
    const restored = await stableKeys.loadEncryptedIdentity();
    assert.equal(restored.displayName, 'Preview edit');
    assert.deepEqual(await stableKeys.decryptKeys(restored.iv, restored.encryptedKeys, await stableKeys.loadBrowserKey()), secret);
    const [Stable, Preview] = stores;
    let store = new Stable();
    const row = {eventId: 'a'.repeat(64), conversationId: 'channel-fixture', senderPubkey: 'b'.repeat(64), content: 'existing history', type: 'text', timestamp: 1700000000, deliveryState: 'sent', mid: 100, twebPeerId: 1000000000000001};
    const stablePending = {...row, eventId: 'chat-stable-fixture', content: 'pending Stable send', timestamp: row.timestamp + 1, mid: 101, msSlot: 234, isOutgoing: true, deliveryState: 'sending'};
    const stableRumor = 'c'.repeat(64);
    const previewPending = {...stablePending, eventId: 'chat-preview-fixture', content: 'pending Preview send', timestamp: row.timestamp + 2, mid: 102};
    const previewRumor = 'd'.repeat(64);
    await store.saveMessage(row);
    await store.saveMessage(stablePending);
    await store.setReadCursor(row.conversationId, 100);
    await store.destroy();
    store = new Preview();
    try {
      assert.deepEqual(await store.getByEventId(row.eventId), row);
      assert.equal(await store.getReadCursor(row.conversationId), 100);
      assert.equal(await store.reKeyEventId(stablePending.eventId, stableRumor), true);
      await store.saveMessage(previewPending);
      await store.setReadCursor(row.conversationId, 101);
    } finally { await store.destroy(); }
    store = new Stable();
    try {
      assert.equal(await store.getByEventId(stablePending.eventId), null);
      assert.deepEqual(await store.getByEventId(stableRumor), {...stablePending, eventId: stableRumor, appMessageId: stablePending.eventId});
      assert.deepEqual(await store.getByEventId(previewPending.eventId), previewPending);
      assert.equal(await store.getReadCursor(row.conversationId), 101);
      assert.equal(await store.reKeyEventId(previewPending.eventId, previewRumor), true);
      await store.setReadCursor(row.conversationId, 102);
    } finally { await store.destroy(); }
    store = new Preview();
    try {
      assert.equal(await store.getByEventId(previewPending.eventId), null);
      assert.deepEqual(await store.getByEventId(previewRumor), {...previewPending, eventId: previewRumor, appMessageId: previewPending.eventId});
      assert.equal((await store.getMessages(row.conversationId)).length, 3);
      assert.equal(await store.getReadCursor(row.conversationId), 102);
    } finally { await store.destroy(); }
    console.log('Stable ↔ Preview: encrypted identity/key recovery, outgoing message rekeying and read cursors passed');
  } finally { rmSync(dir, {recursive: true, force: true}); }
}
