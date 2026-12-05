/** Run after pnpm build. Each account uses its own Chromium profile directory. */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import {chromium, expect, type BrowserContext, type Page} from '@playwright/test';
import {startRetainingRelay} from './helpers/retaining-relay';

async function openRequests(page: Page) {
  await page.getByRole('button', {name: /^好友申请/}).click();
  return page.getByRole('dialog', {name: '好友申请'});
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
  app.use(express.static(process.env.CHANNEL_SMOKE_DIST || 'dist'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = `http://127.0.0.1:${addr.port}`;
  const root = await mkdtemp(join(tmpdir(), 'usechat-friends-'));
  const contexts = new Set<BrowserContext>();
  try {
    for(const [channel, path] of [['stable', '/?channel=stable'], ['preview', '/preview/index.html?channel=preview']]) {
      async function profile(label: string, register = true) {
        const ctx = await chromium.launchPersistentContext(join(root, channel + label), {executablePath: process.env.CHROMIUM_PATH});
        contexts.add(ctx);
        const close = async() => { await ctx.close(); contexts.delete(ctx); };
        await ctx.addInitScript(urls => {
          Reflect.set(window, '__phantomchatTestRelays', urls.map(url => ({url, read: true, write: true})));
        }, relays.map(relay => relay.url));
        await ctx.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
        const page = ctx.pages()[0] ?? await ctx.newPage();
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
      await sendRequest(alice.page, bobNpub, '离线时发送');
      bob = await profile('Bob', false);
      await expect(bob.page.getByRole('button', {name: '好友申请，1 条待处理'})).toBeVisible({timeout: 35000});
      const reopened = await openRequests(bob.page);
      await reopened.getByTestId('friend-request').filter({hasText: '离线时发送'})
      .getByRole('button', {name: '同意'}).click();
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
      relays.forEach(relay => relay.reconnect());
      for(const [account, friend] of [[alice, 'Bob'], [bob, 'Alice']] as const) {
        await account.page.reload();
        const requests = await openRequests(account.page);
        await requests.getByRole('button', {name: friend, exact: true}).click();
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
