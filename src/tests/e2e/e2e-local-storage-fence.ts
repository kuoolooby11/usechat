import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import express from 'express';
import {build} from 'esbuild';
import {chromium} from '@playwright/test';

const legacy = `
async function openLegacy() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('usechat-friendships', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('proofs', {keyPath: 'id'});
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
async function checkLegacyOpen() {
  try { (await openLegacy()).close(); return 'opened'; }
  catch (error) { return error.name; }
}`;

async function main() {
  const bundle = await build({
    stdin: {
      contents: `export * from './src/lib/phantomchat/local-data-migration';
        export * from './src/lib/phantomchat/local-data-vault';
        export * from './src/lib/phantomchat/local-data-session';
        export * from './src/lib/phantomchat/phantomchat-local-media';`,
      resolveDir: process.cwd()
    },
    bundle: true, format: 'esm', write: false, platform: 'browser'
  });
  const app = express();
  app.get('/migration.js', (_, response) => response.type('js').send(bundle.outputFiles[0].text));
  app.get('/legacy-sw.js', (_, response) => response.type('js').send(`${legacy}
    let connection;
    self.addEventListener('message', event => {
      event.waitUntil((async () => {
        if(event.data === 'hold') { connection = await openLegacy(); event.ports[0].postMessage('held'); }
        if(event.data === 'version') event.ports[0].postMessage(connection.version);
        if(event.data === 'release') { connection.close(); event.ports[0].postMessage('released'); }
        if(event.data === 'open') event.ports[0].postMessage(await checkLegacyOpen());
      })());
    });`));
  app.get('*', (_, response) => response.send(`<!doctype html><body>
    <main><h1>IndexedDB 写入屏障</h1><pre id="evidence"></pre></main>
    <script>${legacy}</script></body>`));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  try {
    const context = await browser.newContext();
    await context.addInitScript('globalThis.__name = (fn) => fn;');
    const oldTab = await context.newPage();
    const stable = await context.newPage();
    const preview = await context.newPage();
    await Promise.all([oldTab.goto(origin + '/legacy'), stable.goto(origin + '/'), preview.goto(origin + '/preview/')]);
    await oldTab.evaluate(async() => {
      const legacyOpen = Reflect.get(window, 'openLegacy');
      const connection: IDBDatabase = await legacyOpen();
      Reflect.set(window, 'legacyConnection', connection);
      await new Promise<void>(resolve => {
        const tx = connection.transaction('proofs', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.objectStore('proofs').put({id: 'record', json: 'legacy private note'});
      });
    });
    const worker = (message: string) => oldTab.evaluate(async message => {
      const registration = await navigator.serviceWorker.register('/legacy-sw.js');
      const {active} = await navigator.serviceWorker.ready;
      return new Promise(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = event => resolve(event.data);
        (active ?? registration.active)!.postMessage(message, [channel.port2]);
      });
    }, message);
    assert.equal(await worker('hold'), 'held');

    const upgrade = () => import('/migration.js' as string).then(async({openVersionedLocalStore}) => {
      try {
        const db: IDBDatabase = await openVersionedLocalStore('usechat-friendships', 2, () => {});
        db.close();
        return 'opened';
      } catch(error) {
        return (error as Error).name;
      }
    });
    assert.equal(await stable.evaluate(upgrade), 'StorageUpgradeBlocked');
    await oldTab.evaluate(() => Reflect.get(window, 'legacyConnection').close());
    assert.equal(await worker('version'), 1);
    assert.equal(await worker('release'), 'released');
    assert.deepEqual(await Promise.all([stable.evaluate(upgrade), preview.evaluate(upgrade)]), ['opened', 'opened']);
    assert.equal(await oldTab.evaluate(() => Reflect.get(window, 'checkLegacyOpen')()), 'VersionError');
    assert.equal(await worker('open'), 'VersionError');

    const evidence = await stable.evaluate(async() => {
      const {openVersionedLocalStore, sealMigrationRecord, replaceMigratedRecord, createWrappedLocalDataKey, LocalDataVault} =
        await import('/migration.js' as string);
      const owner = 'a'.repeat(64);
      const secret = new Uint8Array(32).fill(9);
      const vault = await LocalDataVault.unlock(owner, secret, await createWrappedLocalDataKey(owner, secret));
      const db: IDBDatabase = await openVersionedLocalStore('usechat-friendships', 2, () => {});
      const read = () => new Promise(resolve => {
        const request = db.transaction('proofs').objectStore('proofs').get('record');
        request.onsuccess = () => resolve(request.result);
      });
      const before = await read() as {id: string; json: string};
      const sealed = await sealMigrationRecord(vault, 'proofs', before.id, before.json);
      const replace = (row: typeof before) => row.json === before.json ? {id: row.id, json: '', sealed} : undefined;
      let abortPreserved = false;
      try {
        await replaceMigratedRecord(db, 'proofs', before.id, replace, () => false);
      } catch {
        abortPreserved = (await read() as typeof before).json === before.json;
      }
      const verify = (candidate: {json: string; sealed: typeof sealed}) => candidate.json === '' &&
        new Uint8Array(candidate.sealed.ciphertext).every((byte, i) => byte === new Uint8Array(sealed.ciphertext)[i]);
      await replaceMigratedRecord(db, 'proofs', before.id, replace, verify);
      await replaceMigratedRecord(db, 'proofs', before.id, replace, verify);
      const after = await read() as {id: string; json: string; sealed: typeof sealed};
      db.close();
      const restored = await vault.decrypt('proofs', after.id, after.sealed);
      return {before: {id: before.id, json: before.json}, encrypted: after.json === '',
        version: after.sealed.version, ivBytes: after.sealed.iv.length, abortPreserved, restored: restored === before.json};
    });
    assert.deepEqual(evidence, {
      before: {id: 'record', json: 'legacy private note'},
      encrypted: true, version: 1, ivBytes: 12, abortPreserved: true, restored: true
    });
    await oldTab.evaluate(async() => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('phantomchat-local-media', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('media', {keyPath: 'id'});
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('media', 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          tx.objectStore('media').put({id: 'legacy-media', bytes: new Uint8Array([4, 2]).buffer});
        });
      } finally {
        db.close();
      }
    });
    const mediaEvidence = await stable.evaluate(async() => {
      const {startLocalDataSession, putLocalMedia, streamLocalMedia, getLocalMedia} = await import('/migration.js' as string);
      await startLocalDataSession('a'.repeat(64), new Uint8Array(32).fill(25));
      const size = 1024 * 1024 + 8;
      const bytes = new Uint8Array(size).fill(57);
      await putLocalMedia('media-1', new Blob([bytes], {type: 'image/png'}));
      const file = await streamLocalMedia('media-1');
      const reader = file.stream.getReader();
      const first = await reader.read(), second = await reader.read();
      const streamed = first.value.length === 1024 * 1024 && second.value.length === 8 &&
        first.value.every((byte: number) => byte === 57) && second.value.every((byte: number) => byte === 57) &&
        (await reader.read()).done && file.type === 'image/png';
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('phantomchat-local-media', 2);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const records = (store: string) => new Promise<any[]>((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const legacy = await records('media');
      const chunks = await records('encrypted-media-chunks');
      const manifests = await records('encrypted-media');
      db.close();
      const ciphertextOnly = chunks.length === 2 && manifests.length === 1 &&
        [...chunks, ...manifests].every(row => !row.bytes && !row.mimeType &&
          row.sealed.iv.length === 12 && row.sealed.ciphertext.byteLength > 16);
      await startLocalDataSession('b'.repeat(64), new Uint8Array(32).fill(26));
      return {ciphertextOnly, streamed, otherOwnerBlocked: await getLocalMedia('media-1') === null,
        ambiguousLegacyPreserved: legacy.length === 1 && new Uint8Array(legacy[0].bytes)[1] === 2};
    });
    assert.deepEqual(mediaEvidence, {
      ciphertextOnly: true, streamed: true, otherOwnerBlocked: true, ambiguousLegacyPreserved: true
    });
    assert.equal(await oldTab.evaluate(() => new Promise(resolve => {
      const request = indexedDB.open('phantomchat-local-media', 1);
      request.onerror = () => resolve(request.error?.name);
      request.onsuccess = () => { request.result.close(); resolve('opened'); };
    })), 'VersionError');
    await stable.locator('#evidence').evaluate((element, report) => {
      element.textContent = JSON.stringify(report, null, 2);
    }, {oldTab: 'VersionError', oldServiceWorker: 'VersionError', stable: 'v2', preview: 'v2', ...evidence, media: mediaEvidence});
    const directory = process.env.FRIENDSHIP_SCREENSHOTS;
    if(directory) {
      await mkdir(directory, {recursive: true});
      await stable.screenshot({path: join(directory, 'indexeddb-fence.png')});
    }
    console.log('PASS old tab and Service Worker fenced, atomic rollback and retry:', evidence);
    console.log('PASS media cache and legacy fence:', mediaEvidence);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
