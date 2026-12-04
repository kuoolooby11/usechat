import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {importFromMnemonic, importFromNsec} from '@lib/phantomchat/nostr-identity';
import {PhantomChatOnboarding} from '@/pages/phantomchat/onboarding';

const fixtures = vi.hoisted(() => ({
  load: vi.fn(), unlock: vi.fn(), start: vi.fn(), migration: vi.fn(), migrate: vi.fn()
}));
vi.mock('@lib/phantomchat/key-storage', () => ({
  loadEncryptedIdentity: fixtures.load,
  readIdentitySessionRevision: async(): Promise<undefined> => undefined,
  startIdentitySession: fixtures.start,
  generateBrowserScopedKey: async() => ({}),
  encryptKeys: async() => ({iv: new Uint8Array(12), ciphertext: new ArrayBuffer(1)})
}));
vi.mock('@lib/phantomchat/identity-session', () => ({startLocalSession: () => true}));
vi.mock('@lib/phantomchat/identity-protection', () => ({unlockIdentity: fixtures.unlock}));
vi.mock('@lib/phantomchat/migration', () => ({needsMigration: fixtures.migration, migrateOwnIdToNpub: fixtures.migrate}));
vi.mock('@components/button', () => ({default: () => document.createElement('button')}));

const first = importFromNsec('12'.repeat(32));
const second = importFromNsec('13'.repeat(32));
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('UseChat onboarding', () => {
  let onboarding: PhantomChatOnboarding;
  let start: ReturnType<typeof vi.fn>;
  const button = (text: string) => Array.from(onboarding.container.querySelectorAll('button')).find(b => b.textContent === text)!;
  const fields = () => Array.from(onboarding.container.querySelectorAll('input'));
  const submit = () => onboarding.container.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));

  beforeEach(() => {
    vi.resetAllMocks();
    fixtures.load.mockResolvedValue(null);
    fixtures.migration.mockResolvedValue(false);
    fixtures.unlock.mockResolvedValue(first);
    fixtures.start.mockResolvedValue(undefined);
    onboarding = new PhantomChatOnboarding();
    start = vi.fn();
    onboarding.onIdentityCreated = start;
    document.body.append(onboarding.container);
  });

  afterEach(() => onboarding.destroy());

  it('hides the new login key and requires confirmed backup before entering', async() => {
    await onboarding.init();
    button('创建账号').click();
    const [id, key, , confirmed] = fields();
    expect(id.value).toMatch(/^npub1/);
    expect(key.value).toBe('');
    expect(button('进入聊天').disabled).toBe(true);
    button('查看密钥').click();
    expect(importFromNsec(key.value).npub).toBe(id.value);
    button('隐藏密钥').click();
    expect(key.value).toBe('');
    confirmed.click();
    button('进入聊天').click();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(fixtures.start.mock.calls[0][2].record.npub).toBe(id.value);
  });

  it('rejects mismatched credentials and only keeps unchecked login in memory', async() => {
    await onboarding.init();
    button('登录').click();
    const [id, key, remember] = fields();
    expect(remember.checked).toBe(false);
    id.value = first.npub;
    key.value = second.nsec;
    submit();
    expect(onboarding.container.textContent).toContain('登录密钥与个人 ID 不匹配');
    expect(key.value).toBe('');
    expect(fixtures.start).not.toHaveBeenCalled();

    key.value = first.nsec;
    submit();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(fixtures.start).toHaveBeenCalledWith(first.npub, undefined);
  });

  it('restores a mnemonic through advanced recovery', async() => {
    await onboarding.init();
    button('登录').click();
    button('高级恢复：使用助记词').click();
    fields()[0].value = mnemonic;
    submit();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(fixtures.start).toHaveBeenCalledWith(importFromMnemonic(mnemonic).npub, undefined);
  });

  it('requires a valid PIN before starting an existing identity', async() => {
    fixtures.load.mockResolvedValue({protectionType: 'pin'});
    fixtures.unlock.mockRejectedValueOnce(new Error('wrong PIN'));
    await onboarding.init();
    expect(fields()[0].type).toBe('password');
    fields()[0].value = '1234';
    submit();
    await vi.waitFor(() => expect(onboarding.container.textContent).toContain('PIN错误'));
    expect(start).not.toHaveBeenCalled();
    fields()[0].value = '246810';
    submit();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  });

  it('does not offer registration after an identity storage read error', async() => {
    fixtures.load.mockRejectedValueOnce(new Error('storage unavailable'));
    await onboarding.init();
    expect(onboarding.container.textContent).toContain('无法读取已保存的账号');
    expect(button('创建账号')).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });

  it('migrates and unlocks an existing legacy identity', async() => {
    fixtures.migration.mockResolvedValueOnce(true);
    fixtures.load.mockResolvedValueOnce(null).mockResolvedValueOnce({protectionType: 'none'});
    await onboarding.init();
    expect(fixtures.migrate).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
  });
});
