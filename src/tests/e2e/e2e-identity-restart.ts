/** Run against a combined pnpm build. Each restart closes the Chromium process. */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import {chromium, expect, type BrowserContext, type Page} from '@playwright/test';
import {getPublicKey} from 'nostr-tools/pure';
import {hexToBytes} from 'nostr-tools/utils';

const backup = '12'.repeat(32); // Disposable fixture, never use for a real account.
const ownPubkey = getPublicKey(hexToBytes(backup));
const pin = '418267';
const passphrase = '  orchard glass north  ';
const historyId = 'chat-restart-fixture-0';

async function openSecurity(page: Page) {
  const row = (name: string) => page.locator('.row:visible').filter({
    has: page.locator('.row-title', {hasText: name})
  }).first();
  await page.locator('.sidebar-tools-button:visible').first().click();
  await page.locator('.btn-menu-item:visible').filter({hasText: 'Settings'}).first().click();
  await row('Privacy & Security').click();
  await row('PIN / Passphrase').click();
  await expect(page.locator('.phantomchat-security-settings:visible')).toBeVisible();
}

async function record(page: Page) {
  return page.evaluate(async() => {
    const req = indexedDB.open('PhantomChat.chat');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const req = db.transaction('nostr-identity').objectStore('nostr-identity').get('current');
      return await new Promise<{npub: string; protectionType: string; iv: Uint8Array}>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally { db.close(); }
  });
}

async function expectChat(page: Page) {
  await page.waitForFunction(pubkey => Reflect.get(window, '__phantomchatOwnPubkey') === pubkey &&
    !!window.__phantomchatChatAPI && !!Reflect.get(window, 'appImManager')?.chat, ownPubkey);
}

async function expectLocked(page: Page, label: string, sockets: string[]) {
  await expect(page.getByLabel(label, {exact: true})).toBeVisible();
  assert.equal(await page.evaluate(() => !!window.__phantomchatChatAPI), false);
  assert.deepEqual(sockets, []);
}

async function main() {
  const profile = await mkdtemp(join(tmpdir(), 'usechat-unlock-'));
  const app = express();
  app.use(express.static(process.env.CHANNEL_SMOKE_DIST || 'dist'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const relay = `ws://127.0.0.1:${address.port}/unlock-fixture-relay`;
  const sockets: string[] = [];
  let context: BrowserContext | undefined;
  async function restart(path: string) {
    await context?.close();
    sockets.length = 0;
    console.log('Launching Chromium at', path);
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_PATH,
      viewport: {width: 1366, height: 900}
    });
    context.setDefaultTimeout(45000);
    await context.addInitScript(({relay}) => {
      Reflect.set(window, '__phantomchatTestRelays', [{url: relay, read: true, write: true}]);
    }, {relay});
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await context.routeWebSocket('**/unlock-fixture-relay', socket => {
      sockets.push(socket.url());
      socket.onMessage(message => {
        const [type, id] = JSON.parse(String(message));
        if(type === 'REQ') socket.send(JSON.stringify(['EOSE', id]));
      });
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin + path);
    return page;
  }
  try {
    console.log('Importing a disposable identity in Stable');
    let page = await restart('/?channel=stable');
    await page.getByRole('button', {name: 'Import Seed Phrase'}).click();
    await page.locator('.phantomchat-seed-input').first().fill(backup);
    await page.getByRole('button', {name: 'Skip', exact: true}).click();
    await expectChat(page);
    const original = await record(page);
    assert.equal(original.protectionType, 'none');
    await page.evaluate(async({id, peer}) => {
      const api = window.__phantomchatChatAPI!;
      await api.connect(peer);
      await api.sendText('Retain this history', {messageId: id, mid: 1100, twebPeerId: 1000000000000001});
    }, {id: historyId, peer: getPublicKey(hexToBytes('13'.repeat(32)))});

    page = await restart('/?channel=stable');
    await expectChat(page);
    await openSecurity(page);
    await page.locator('.phantomchat-security-settings .row:visible').filter({hasText: 'PIN (6 digits)'}).click();
    let prompt = page.locator('.prompt-dialog');
    await prompt.locator('input').nth(0).fill(pin);
    await prompt.locator('input').nth(1).fill(pin);
    await prompt.getByRole('button', {name: 'Set PIN'}).click();
    await expect.poll(async() => (await record(page)).protectionType).toBe('pin');

    page = await restart('/preview/index.html?channel=preview');
    await expectLocked(page, 'Enter PIN', sockets);
    await page.getByRole('button', {name: 'Cancel', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Identity locked'})).toBeVisible();
    assert.deepEqual(sockets, []);
    await page.getByRole('button', {name: 'Try again'}).click();
    const savedPin = await record(page);
    await page.getByLabel('Enter PIN').fill('418268');
    await page.getByRole('button', {name: 'Unlock', exact: true}).click();
    await expect(page.locator('.phantomchat-onboarding form').getByRole('status')).toHaveText('Incorrect PIN.');
    assert.deepEqual(await record(page), savedPin);
    await expectLocked(page, 'Enter PIN', sockets);
    await page.getByLabel('Enter PIN').fill(pin);
    await page.getByRole('button', {name: 'Unlock', exact: true}).click();
    await expectChat(page);

    await openSecurity(page);
    await page.locator('.phantomchat-security-settings .row:visible').filter({has: page.getByText('Passphrase', {exact: true})}).click();
    prompt = page.locator('.prompt-dialog');
    await prompt.locator('input').fill(pin);
    await prompt.getByRole('button', {name: 'Confirm', exact: true}).click();
    await prompt.locator('input').nth(0).fill(passphrase);
    await prompt.locator('input').nth(1).fill(passphrase);
    await prompt.getByRole('button', {name: 'Set Passphrase'}).click();
    await expect.poll(async() => (await record(page)).protectionType).toBe('passphrase');

    page = await restart('/?channel=stable');
    await expectLocked(page, 'Enter passphrase', sockets);
    await page.getByLabel('Enter passphrase').fill(passphrase.trim());
    await page.getByRole('button', {name: 'Unlock', exact: true}).click();
    await expect(page.locator('.phantomchat-onboarding form').getByRole('status')).toHaveText('Incorrect passphrase.');
    await page.getByLabel('Enter passphrase').fill(passphrase);
    await page.getByRole('button', {name: 'Unlock', exact: true}).click();
    await expectChat(page);

    page = await restart('/preview/index.html?channel=preview');
    await expectLocked(page, 'Enter passphrase', sockets);
    await page.getByRole('button', {name: 'Use a recovery backup'}).click();
    const savedPassphrase = await record(page);
    await page.getByLabel('Recovery phrase or private key (nsec)').fill('13'.repeat(32));
    await page.getByRole('button', {name: 'Recover', exact: true}).click();
    await expect(page.locator('.phantomchat-onboarding form').getByRole('status')).toContainText('Could not recover');
    assert.deepEqual(await record(page), savedPassphrase);
    assert.deepEqual(sockets, []);
    await page.getByLabel('Recovery phrase or private key (nsec)').fill(backup);
    await page.getByRole('button', {name: 'Recover', exact: true}).click();
    await expectChat(page);
    assert.equal((await record(page)).npub, original.npub);

    page = await restart('/?channel=stable');
    await expectChat(page);
    assert.equal((await record(page)).protectionType, 'none');
    const retained = await page.evaluate(async id => {
      const open = indexedDB.open('phantomchat-messages');
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        const req = db.transaction('messages').objectStore('messages').getAll();
        return await new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result.find(row => row.eventId === id || row.appMessageId === id)?.content);
          req.onerror = () => reject(req.error);
        });
      } finally { db.close(); }
    }, historyId);
    assert.equal(retained, 'Retain this history');
    console.log('PASS: Chromium restarts across Stable and Preview preserve identity and history');
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, {recursive: true, force: true});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
