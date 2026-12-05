/** Run after pnpm build. Each account uses its own Chromium profile directory. */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import {finalizeEvent, generateSecretKey} from 'nostr-tools/pure';
import {decode} from 'nostr-tools/nip19';
import {chromium, expect, type BrowserContext, type Page} from '@playwright/test';
import {startRetainingRelay} from './helpers/retaining-relay';

async function openRequests(page: Page) {
  await page.getByRole('button', {name: /^好友申请/}).click();
  return page.getByRole('dialog', {name: '好友申请'});
}

async function verifyNavigation(page: Page, mobile: boolean) {
  const nav = page.locator(mobile ? '#folders-tabs' : '#folders-sidebar');
  const entry = nav.getByRole('button', {name: '好友申请', exact: true});
  await expect(entry).toBeInViewport();
  await entry.click({trial: true});
  await expect(entry.locator('.usechat-friend-count')).toBeHidden();
  const chats = await nav.locator('[data-filter-id="0"]').boundingBox();
  const groups = await nav.locator('[data-filter-id="3"]').boundingBox();
  const requests = await entry.boundingBox();
  assert.ok(chats && groups && requests);
  const axis = mobile ? 'x' : 'y';
  assert.ok(chats[axis] < requests[axis] && requests[axis] < groups[axis],
    '好友申请 must be between Chats and Groups');
}

async function sendRequest(page: Page, npub: string, note: string) {
  const dialog = page.getByRole('dialog', {name: '好友申请'});
  await dialog.getByTestId('friend-search').locator('input, [contenteditable=true]').fill(npub);
  await dialog.getByTestId('friend-note').locator('input, [contenteditable=true]').fill(note);
  await dialog.getByRole('button', {name: '发送好友申请'}).click();
  await expect(dialog.getByTestId('friend-request').filter({hasText: note})).toContainText('等待对方同意');
}

async function main() {
  const relays = await Promise.all([startRetainingRelay(), startRetainingRelay()]);
  const app = express();
  app.get('/legacy-storage-fixture', (_, response) => response.send('<!doctype html><title>Legacy writer fixture</title>'));
  app.use(express.static(process.env.CHANNEL_SMOKE_DIST || 'dist'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = `http://127.0.0.1:${addr.port}`;
  const root = await mkdtemp(join(tmpdir(), 'usechat-friends-'));
  const contexts = new Set<BrowserContext>();
  const screenshots = process.env.FRIENDSHIP_SCREENSHOTS;
  if(screenshots) await mkdir(screenshots, {recursive: true});
  try {
    for(const [channel, path] of [['stable', '/?channel=stable'], ['preview', '/preview/index.html?channel=preview']]) {
      const capture = (page: Page, step: string) =>
        screenshots && page.screenshot({path: join(screenshots, `${channel}-${step}.png`), animations: 'disabled'});
      async function profile(label: string, register = true) {
        const mobile = label === 'Bob';
        const ctx = await chromium.launchPersistentContext(join(root, channel + label), {
          executablePath: process.env.CHROMIUM_PATH,
          viewport: mobile ? {width: 390, height: 844} : {width: 1440, height: 960},
          isMobile: mobile,
          hasTouch: mobile,
          deviceScaleFactor: 1
        });
        contexts.add(ctx);
        const close = async() => { await ctx.close(); contexts.delete(ctx); };
        await ctx.addInitScript(urls => {
          Reflect.set(window, '__phantomchatTestRelays', urls.map(url => ({url, read: true, write: true})));
        }, relays.map(relay => relay.url));
        await ctx.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
        const page = ctx.pages()[0] ?? await ctx.newPage();
        const oldTab = register && !mobile && process.env.FRIENDSHIP_EXPECT_FENCE ? await ctx.newPage() : undefined;
        if(oldTab) {
          await oldTab.goto(origin + '/legacy-storage-fixture');
          await oldTab.evaluate(() => new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('usechat-friendships', 1);
            request.onupgradeneeded = () => {
              request.result.createObjectStore('proofs', {keyPath: ['own', 'id']}).createIndex('own', 'own');
            };
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              Reflect.set(window, 'legacyConnection', request.result);
              resolve();
            };
          }));
        }
        page.on('pageerror', error => console.error(channel, 'page error', error.message));
        await page.goto(origin + path);
        let npub = '';
        if(register) {
          await page.getByRole('button', {name: '创建账号', exact: true}).click();
          npub = await page.getByLabel('个人 ID（npub）').inputValue();
          await page.getByLabel('昵称（可选）').fill(label);
          await page.getByLabel('我已妥善备份登录密钥').check();
          await page.getByRole('button', {name: '进入聊天'}).click();
        }
        try {
          await expect(page.getByRole('button', {name: /^好友申请/})).toBeVisible({timeout: 25000});
        } catch(error) {
          const headings = await page.getByRole('heading').allTextContents();
          console.error('Friendship UI unavailable', channel, register ? 'registration' : 'restart', headings);
          throw error;
        }
        if(register) await verifyNavigation(page, mobile);
        if(oldTab) {
          const dialog = await openRequests(page);
          await expect(dialog.getByRole('status')).toContainText('本地数据升级被旧标签页');
          await capture(page, 'upgrade-blocked');
          console.log('Storage upgrade blocked by old tab', channel);
          await oldTab.evaluate(() => Reflect.get(window, 'legacyConnection').close());
          const retryUpgrade = dialog.getByRole('button', {name: '重试数据升级'});
          if(await retryUpgrade.isVisible()) {
            try {
              await retryUpgrade.click({timeout: 3000});
            } catch(error) {
              if(await retryUpgrade.isVisible()) throw error;
            }
          }
          await expect(retryUpgrade).toBeHidden();
          console.log('Storage upgrade retried', channel);
          const legacy = await oldTab.evaluate(() => new Promise<string>(resolve => {
            const request = indexedDB.open('usechat-friendships', 1);
            request.onerror = () => resolve(request.error?.name ?? '');
            request.onsuccess = () => { request.result.close(); resolve('opened'); };
          }));
          assert.equal(legacy, 'VersionError');
          console.log('Legacy tab rejected after upgrade', channel);
          await oldTab.close();
          await dialog.getByRole('button', {name: '关闭'}).click();
        }
        return {page, npub, close};
      }
      console.log('Registering independent Chromium profiles', channel);
      const alice = await profile('Alice');
      let bob = await profile('Bob');
      const bobNpub = bob.npub;
      console.log('Testing withdrawal and refusal', channel);
      const a = await openRequests(alice.page);
      await sendRequest(alice.page, bobNpub, '可撤回的申请');
      const aRow = (note: string) => a.getByTestId('friend-request').filter({hasText: note});
      const b = await openRequests(bob.page);
      await expect(b.getByTestId('friend-request').filter({hasText: '可撤回的申请'})).toContainText('待处理', {timeout: 30000});
      await aRow('可撤回的申请').getByRole('button', {name: '撤回'}).click();
      await expect(aRow('可撤回的申请')).toContainText('已撤回');
      await expect(b.getByTestId('friend-request').filter({hasText: '可撤回的申请'})).toContainText('已撤回', {timeout: 30000});
      await sendRequest(alice.page, bobNpub, '可拒绝的申请');
      const incoming = b.getByTestId('friend-request').filter({hasText: '可拒绝的申请'});
      await expect(incoming).toContainText(alice.npub, {timeout: 30000});
      await expect(incoming).toContainText('Alice');
      await incoming.getByRole('button', {name: '拒绝'}).click();
      await expect(aRow('可拒绝的申请')).toContainText('已拒绝', {timeout: 30000});
      await expect(a.getByRole('button', {name: 'Bob', exact: true})).toHaveCount(0);
      console.log('Testing offline delivery and mutual acceptance', channel);
      await bob.close();
      await sendRequest(alice.page, bobNpub, '你好，我是 Alice。');
      await capture(alice.page, 'sent-desktop');
      bob = await profile('Bob', false);
      const unreadEntry = bob.page.getByRole('button', {name: '好友申请，1 条待处理'});
      await expect(unreadEntry).toBeVisible({timeout: 35000});
      await unreadEntry.click({trial: true});
      await capture(bob.page, 'badge-mobile');
      const reopened = await openRequests(bob.page);
      const pending = reopened.getByTestId('friend-request').filter({hasText: '你好，我是 Alice。'});
      await expect(pending).toContainText(alice.npub);
      await expect(pending).toContainText('Alice');
      await expect(pending.getByRole('button', {name: '拒绝'})).toBeInViewport();
      if(process.env.FRIENDSHIP_EXPECT_ENCRYPTED) {
        for(const page of [alice.page, bob.page]) {
          const proofs = await page.evaluate(async() => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const request = indexedDB.open('usechat-friendships');
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
            try {
              return await new Promise<{count: number; sealed: boolean}>((resolve, reject) => {
                const read = db.transaction('proofs').objectStore('proofs').getAll();
                read.onerror = () => reject(read.error);
                read.onsuccess = () => resolve({count: read.result.length, sealed: read.result.every(row =>
                  row.json === '' && row.sealed?.iv?.length === 12 && row.sealed?.ciphertext?.byteLength > 16)});
              });
            } finally {
              db.close();
            }
          });
          assert.ok(proofs.count > 0 && proofs.sealed, 'friendship proof bodies must be encrypted in IndexedDB');
        }
      }
      await capture(bob.page, 'received-mobile');
      await pending.getByRole('button', {name: '同意'}).click();
      await expect(reopened.getByRole('button', {name: 'Alice', exact: true})).toBeVisible();
      await capture(bob.page, 'accepted-mobile');
      await a.getByRole('button', {name: 'Bob', exact: true}).click({timeout: 35000});
      await reopened.getByRole('button', {name: 'Alice', exact: true}).click();
      console.log('Testing first sends and reload', channel);
      for(const [page, count] of [[alice.page, 1], [bob.page, 2], [alice.page, 3]] as const) {
        await page.locator('.chat-input [contenteditable="true"]:visible').first().fill('好友聊天测试');
        await page.locator('.chat-input button.btn-send:visible').first().click();
        await Promise.all([alice.page, bob.page].map(page =>
          expect(page.locator('.bubbles .bubble[data-mid]:visible').filter({hasText: '好友聊天测试'}))
          .toHaveCount(count, {timeout: 45000})));
      }
      if(process.env.FRIENDSHIP_EXPECT_ENCRYPTED) {
        const own = decode(alice.npub);
        assert.equal(own.type, 'npub');
        const legacy = finalizeEvent({
          kind: 24190,
          created_at: Math.floor(Date.now() / 1000) - 8 * 86400,
          tags: [['p', own.data]],
          content: JSON.stringify({action: 'request', nickname: '旧版联系人', note: '旧版验证留言'})
        }, generateSecretKey());
        await alice.page.evaluate(async row => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('usechat-friendships');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          try {
            await new Promise<void>((resolve, reject) => {
              const transaction = db.transaction('proofs', 'readwrite');
              transaction.oncomplete = () => resolve();
              transaction.onabort = () => reject(transaction.error);
              transaction.objectStore('proofs').put(row);
            });
          } finally {
            db.close();
          }
        }, {own: own.data, id: legacy.id, json: JSON.stringify(legacy)});
        await alice.page.evaluate(id => sessionStorage.setItem('test-friendship-quota-id', id), legacy.id);
        await alice.page.addInitScript(() => {
          const target = sessionStorage.getItem('test-friendship-quota-id');
          if(!target) return;
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function(value, key) {
            if(this.name === 'proofs' && value.id === target && value.sealed) {
              sessionStorage.setItem('test-friendship-quota-hit', 'true');
              this.transaction.abort();
              throw new DOMException('Test disk full', 'QuotaExceededError');
            }
            return put.call(this, value, key);
          };
        });
        await alice.page.reload();
        await alice.page.waitForFunction(() => sessionStorage.getItem('test-friendship-quota-hit') === 'true');
        const preserved = await alice.page.evaluate(async ({own, id}) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('usechat-friendships');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          try {
            return await new Promise<string>((resolve, reject) => {
              const read = db.transaction('proofs').objectStore('proofs').get([own, id]);
              read.onsuccess = () => resolve(read.result?.json);
              read.onerror = () => reject(read.error);
            });
          } finally {
            db.close();
          }
        }, {own: own.data, id: legacy.id});
        assert.equal(preserved, JSON.stringify(legacy), 'failed migration must leave the original signed row intact');
        await alice.page.evaluate(() => sessionStorage.removeItem('test-friendship-quota-id'));
      }
      relays.forEach(relay => relay.reconnect());
      for(const [account, friend] of [[alice, 'Bob'], [bob, 'Alice']] as const) {
        await account.page.reload();
        if(account === alice) {
          const requests = await openRequests(account.page);
          if(process.env.FRIENDSHIP_EXPECT_ENCRYPTED) {
            await expect(requests.getByTestId('friend-request').filter({hasText: '旧版验证留言'})).toContainText('已过期');
            const plaintextRows = await account.page.evaluate(async() => {
              const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('usechat-friendships');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
              });
              try {
                return await new Promise<number>((resolve, reject) => {
                  const read = db.transaction('proofs').objectStore('proofs').getAll();
                  read.onsuccess = () => resolve(read.result.filter(row => row.json).length);
                  read.onerror = () => reject(read.error);
                });
              } finally {
                db.close();
              }
            });
            assert.equal(plaintextRows, 0);
          }
          await requests.getByRole('button', {name: friend, exact: true}).click();
        }
        // Mobile restores the current chat over the navigation when reloaded.
        await expect(account.page.locator('.bubbles .bubble[data-mid]:visible').filter({hasText: '好友聊天测试'}))
        .toHaveCount(3, {timeout: 45000});
      }
      await Promise.all([alice.close(), bob.close()]);
      console.log('PASS signed friendship, withdrawal, refusal, offline acceptance and first sends', channel);
    }
  } catch(error) {
    console.error(error);
    throw error;
  } finally {
    await Promise.all([...contexts].map(context => context.close()));
    await Promise.all(relays.map(relay => relay.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, {recursive: true, force: true});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
