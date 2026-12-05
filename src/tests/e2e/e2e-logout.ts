/** Dev-server smoke for sign-out without deleting local chat history. */
import assert from 'node:assert/strict';
import {chromium, expect} from '@playwright/test';
import {writeOfflineMessage, assertOfflineMessage} from '../../../scripts/channels/runtime-identity.mjs';

const url = process.env.E2E_APP_URL || 'http://localhost:8080';

async function main() {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  try {
    const context = await browser.newContext();
    await context.addInitScript(() => { Reflect.set(window, '__phantomchatTestRelays', []); });
    await context.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin ?
      route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(url);
    await page.getByRole('button', {name: '创建账号', exact: true}).click();
    await page.getByLabel('我已妥善备份登录密钥').check();
    await page.getByRole('button', {name: '进入聊天', exact: true}).click();
    await writeOfflineMessage(page, 'logout-history-fixture', 123);
    await page.locator('.sidebar-tools-button:visible').first().click();
    await page.locator('.btn-menu-item:visible').filter({hasText: 'Settings'}).first().click();
    await page.locator('.settings-container:visible .btn-menu-toggle').first().click();
    await page.locator('.btn-menu-item:visible').filter({hasText: '退出登录'}).first().click();
    await page.getByRole('button', {name: '退出登录', exact: true}).click();
    await expect(page.getByRole('heading', {name: '欢迎使用 UseChat'})).toBeVisible({timeout: 30000});
    await assertOfflineMessage(page, 'logout-history-fixture', 123);
    const remembered = await page.evaluate(async() => {
      const {loadEncryptedIdentity, loadBrowserKey} = await import(String('/src/lib/phantomchat/key-storage.ts'));
      return Boolean(await loadEncryptedIdentity() || await loadBrowserKey());
    });
    assert.equal(remembered, false);
    console.log('PASS: logout removed credentials and retained history');
  } finally {
    await browser.close();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
