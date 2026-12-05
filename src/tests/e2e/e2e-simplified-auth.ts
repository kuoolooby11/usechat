/** Run after pnpm build with CHROMIUM_PATH set to a local Chromium executable. */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import {chromium, expect, type BrowserContext, type Page} from '@playwright/test';
import {decode} from 'nostr-tools/nip19';
import {getPublicKey} from 'nostr-tools/pure';
import {assertOfflineMessage, writeOfflineMessage} from '../../../scripts/channels/runtime-identity.mjs';

const welcome = (page: Page) => page.getByRole('heading', {name: '欢迎使用 UseChat'});

async function openLogin(page: Page) {
  await page.getByRole('button', {name: '登录', exact: true}).click();
  return page.locator('.usechat-auth-form');
}

async function fillLogin(page: Page, npub: string, nsec: string) {
  await page.getByLabel('个人 ID（npub）').fill(npub);
  await page.getByLabel('登录密钥（nsec）').fill(nsec);
}

async function expectChat(page: Page, pubkey: string) {
  await page.waitForFunction(key => Reflect.get(window, '__phantomchatOwnPubkey') === key &&
    !!window.__phantomchatChatAPI && !!Reflect.get(window, 'appImManager')?.chat, pubkey, {timeout: 45000});
}

async function signOut(page: Page) {
  await page.locator('.sidebar-tools-button:visible').first().click();
  await page.locator('.btn-menu-item:visible').filter({hasText: 'Settings'}).first().click();
  await page.locator('.settings-container:visible .btn-menu-toggle').first().click();
  await page.locator('.btn-menu-item:visible').filter({hasText: '退出登录'}).first().click();
  await page.getByRole('button', {name: '退出登录', exact: true}).click();
  await expect(welcome(page)).toBeVisible({timeout: 30000});
}

async function storageSecrets(page: Page, nsec: string, hex: string) {
  return page.evaluate(async({nsec, hex}) => {
    const request = indexedDB.open('PhantomChat.chat');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction(['nostr-identity', 'nostr-keys', 'identity']);
      const all = await Promise.all(['nostr-identity', 'nostr-keys', 'identity'].map(name => new Promise<any[]>((resolve, reject) => {
        const read = tx.objectStore(name).getAll();
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      })));
      const text = JSON.stringify([all, {...localStorage}, {...sessionStorage}, location.href]);
      return {
        plaintext: text.includes(nsec) || text.includes(hex),
        remembered: all[0].some(record => record.id === 'current') || all[1].length > 0 || all[2].length > 0
      };
    } finally { db.close(); }
  }, {nsec, hex});
}

async function main() {
  const desktop = await mkdtemp(join(tmpdir(), 'usechat-auth-desktop-'));
  const phone = await mkdtemp(join(tmpdir(), 'usechat-auth-phone-'));
  const app = express();
  app.use(express.static(process.env.CHANNEL_SMOKE_DIST || 'dist'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  let context: BrowserContext | undefined;
  const networkPayloads: string[] = [];
  async function launch(profile: string, path: string, width = 1366) {
    await context?.close();
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_PATH,
      viewport: {width, height: 900}
    });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {origin});
    await context.addInitScript(() => { Reflect.set(window, '__phantomchatTestRelays', []); });
    await context.route('**/*', route => {
      const request = route.request();
      networkPayloads.push(request.url(), request.postData() ?? '');
      return request.url().startsWith(origin + '/') ? route.continue() : route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      networkPayloads.push(socket.url());
      socket.onMessage(message => networkPayloads.push(String(message)));
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin + path);
    return page;
  }

  try {
    let page = await launch(desktop, '/?channel=stable');
    console.log('Register on Stable');
    await page.getByRole('button', {name: '创建账号'}).click();
    const npub = await page.getByLabel('个人 ID（npub）').inputValue();
    const keyField = page.getByLabel('登录密钥（nsec）');
    assert.equal(await keyField.inputValue(), '');
    await expect(keyField).toHaveAttribute('type', 'password');
    await expect(page.getByRole('button', {name: '进入聊天'})).toBeDisabled();
    await page.getByRole('button', {name: '复制个人 ID'}).click();
    await expect.poll(() => page.evaluate(async expected => await navigator.clipboard.readText() === expected, npub)).toBe(true);
    await page.getByRole('button', {name: '查看密钥'}).click();
    const nsec = await keyField.inputValue();
    const secret = decode(nsec);
    const publicKey = decode(npub);
    assert.ok(secret.type === 'nsec' && publicKey.type === 'npub');
    assert.equal(getPublicKey(secret.data), publicKey.data);
    const hex = Buffer.from(secret.data).toString('hex');
    const pubkey = publicKey.data;
    await page.getByRole('button', {name: '复制登录密钥'}).click();
    await expect.poll(() => page.evaluate(async expected => await navigator.clipboard.readText() === expected, nsec)).toBe(true);
    await page.getByRole('button', {name: '隐藏密钥'}).click();
    assert.equal(await keyField.inputValue(), '');
    await page.getByLabel('我已妥善备份登录密钥').check();
    await page.getByRole('button', {name: '进入聊天'}).click();
    await expectChat(page, pubkey);
    await writeOfflineMessage(page, 'auth-history-fixture', 101);

    console.log('Sign out from both channels, retaining local history');
    const sibling = await context!.newPage();
    await sibling.goto(origin + '/preview/index.html?channel=preview');
    await expectChat(sibling, pubkey);
    await signOut(page);
    await expect(welcome(sibling)).toBeVisible({timeout: 30000});
    assert.deepEqual(await storageSecrets(page, nsec, hex), {plaintext: false, remembered: false});

    console.log('Reject wrong credentials and verify temporary login');
    const login = await openLogin(page);
    await fillLogin(page, npub, 'invalid');
    await login.getByRole('button', {name: '登录', exact: true}).click();
    await expect(login.getByRole('status')).toContainText('登录密钥无效');
    await fillLogin(page, npub, '13'.repeat(32));
    await login.getByRole('button', {name: '登录', exact: true}).click();
    await expect(login.getByRole('status')).toContainText('与个人 ID 不匹配');
    await fillLogin(page, npub, nsec);
    await page.getByRole('button', {name: '查看密钥'}).click();
    await expect(keyField).toHaveAttribute('type', 'text');
    await page.getByRole('button', {name: '隐藏密钥'}).click();
    await login.getByRole('button', {name: '登录', exact: true}).click();
    await expectChat(page, pubkey);
    await assertOfflineMessage(page, 'auth-history-fixture', 101);
    assert.deepEqual(await storageSecrets(page, nsec, hex), {plaintext: false, remembered: false});
    const separateTab = await context!.newPage();
    await separateTab.goto(origin + '/?channel=stable');
    await expect(welcome(separateTab)).toBeVisible();
    page = await launch(desktop, '/preview/index.html?channel=preview');
    await expect(welcome(page)).toBeVisible();
    const remembered = await openLogin(page);
    await fillLogin(page, npub, nsec);
    await page.getByLabel('记住登录状态').check();
    await remembered.getByRole('button', {name: '登录', exact: true}).click();
    await expectChat(page, pubkey);
    page = await launch(desktop, '/?channel=stable');
    await expectChat(page, pubkey);
    await assertOfflineMessage(page, 'auth-history-fixture', 101);
    assert.deepEqual(await storageSecrets(page, nsec, hex), {plaintext: false, remembered: true});

    console.log('Restore the identity on a fresh mobile browser profile');
    page = await launch(phone, '/preview/index.html?channel=preview', 390);
    const mobile = await openLogin(page);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await fillLogin(page, npub, nsec);
    await mobile.getByRole('button', {name: '登录', exact: true}).click();
    await expectChat(page, pubkey);
    assert.deepEqual(await storageSecrets(page, nsec, hex), {plaintext: false, remembered: false});
    assert.ok(networkPayloads.every(value => !value.includes(nsec) && !value.includes(hex)), 'no private key in network requests');
    console.log('PASS: registration, logout, temporary and remembered login, and cross-device recovery');
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([desktop, phone].map(path => rm(path, {recursive: true, force: true})));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
