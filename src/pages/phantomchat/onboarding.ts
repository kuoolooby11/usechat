import {decodePubkey, generateNostrIdentity, importFromMnemonic, importFromNsec, type NostrIdentity} from '@lib/phantomchat/nostr-identity';
import {generateBrowserScopedKey, encryptKeys, loadEncryptedIdentity, readIdentitySessionRevision, startIdentitySession, type EncryptedIdentityRecord} from '@lib/phantomchat/key-storage';
import {startLocalSession, type IdentitySessionProfile} from '@lib/phantomchat/identity-session';
import {needsMigration, migrateOwnIdToNpub} from '@lib/phantomchat/migration';
import {changeIdentityProtection, recoverIdentity, unlockIdentity} from '@lib/phantomchat/identity-protection';
import Button from '@components/button';
import './onboarding.css';

export class PhantomChatOnboarding {
  public container: HTMLElement;
  public onIdentityCreated: ((record: IdentitySessionProfile, identity: NostrIdentity) => void) | null = null;
  private failedAttempts = 0;
  private retryAt = 0;


  constructor() {
    this.container = document.createElement('div');
    this.container.className = 'phantomchat-onboarding';
    this.container.lang = 'zh-CN';
  }

  public async init(): Promise<void> {
    try {
      let record = await loadEncryptedIdentity();
      if(!record && await needsMigration()) {
        await migrateOwnIdToNpub();
        record = await loadEncryptedIdentity();
      }
      if(!record) {
        this.showWelcome();
      } else if(record.protectionType === 'none') {
        try {
          this.notifyIdentityCreated(record, await unlockIdentity(record));
          return;
        } catch{
          this.showUnlock(record, '浏览器密钥无法解锁此账号。');
        }
      } else {
        this.showUnlock(record);
      }
    } catch{
      this.showUnavailable('无法读取已保存的账号，请重试。');
    }
    requestAnimationFrame(() => (window as any).__hideBootSplash?.());
  }

  private notifyIdentityCreated(record: IdentitySessionProfile, identity: NostrIdentity, temporary = false): void {
    if(!startLocalSession(identity, temporary)) return;
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = '正在加载聊天…';
    this.container.replaceChildren(status);
    this.onIdentityCreated?.(record, identity);
  }

  private showUnavailable(message: string): void {
    const heading = document.createElement('h1');
    heading.textContent = '账号已锁定';
    const status = document.createElement('p');
    status.textContent = message;
    const retry = Button('btn-primary btn-color-primary');
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      retry.disabled = true;
      void this.init();
    });
    this.container.replaceChildren(heading, status, retry);
  }

  private showUnlock(record: EncryptedIdentityRecord, message = '', recovery = false): void {
    const credential = record.protectionType === 'pin' ? 'PIN' : '口令';
    const form = document.createElement('form');
    form.className = 'input-wrapper';
    const heading = document.createElement('h1');
    heading.textContent = recovery ? '恢复账号' : '解锁账号';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = message;

    const input = document.createElement('input');
    input.type = 'password';
    input.id = 'phantomchat-unlock-secret';
    input.className = 'input-field-input';
    input.autocomplete = 'off';
    input.spellcheck = false;
    if(!recovery && record.protectionType === 'pin') input.inputMode = 'numeric';
    const label = document.createElement('label');
    label.htmlFor = input.id;
    label.textContent = recovery ? '助记词或登录密钥（nsec）' : `输入${credential}`;

    const submit = Button('btn-primary btn-color-primary');
    submit.type = 'submit';
    submit.textContent = recovery ? '恢复' : record.protectionType === 'none' ? '重试' : '解锁';
    const cancel = Button('btn-primary btn-transparent');
    cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => {
      input.value = '';
      if(recovery) this.showUnlock(record);
      else this.showUnavailable('解锁后即可查看聊天。');
    });
    const recover = Button('btn-primary btn-transparent');
    recover.type = 'button';
    recover.textContent = '使用备份恢复';
    recover.addEventListener('click', () => {
      input.value = '';
      this.showUnlock(record, '请使用此账号的备份。恢复后将改用浏览器密钥解锁。', true);
    });

    form.append(heading, status);
    if(recovery || record.protectionType !== 'none') form.append(label, input);
    form.append(submit, cancel);
    if(!recovery) form.append(recover);
    this.container.replaceChildren(form);

    form.addEventListener('submit', async(event) => {
      event.preventDefault();
      if(submit.disabled) return;
      const remaining = Math.ceil((this.retryAt - Date.now()) / 1000);
      if(!recovery && remaining > 0) {
        status.textContent = `请在 ${remaining} 秒后重试。`;
        return;
      }
      submit.disabled = true;
      recover.disabled = true;
      input.disabled = true;
      // Recovery writes disk state. Keep the form active until that transaction settles.
      cancel.disabled = recovery;
      let value = input.value;
      input.value = '';
      try {
        const identity = recovery ? recoverIdentity(record, value) : await unlockIdentity(record, value);
        if(!form.isConnected) return;
        const current = recovery ? await changeIdentityProtection(record, identity, 'none') : record;
        if(form.isConnected) this.notifyIdentityCreated(current, identity);
      } catch{
        if(!form.isConnected) return;
        if(!recovery && record.protectionType !== 'none') {
          ++this.failedAttempts;
          if(this.failedAttempts >= 3) {
            this.retryAt = Date.now() + Math.min(30, 2 ** (this.failedAttempts - 2)) * 1000;
          }
        }
        status.textContent = recovery ? '无法恢复，请确认备份属于此账号。' :
          record.protectionType === 'none' ? '浏览器密钥无法解锁此账号。' : `${credential}错误，请重试。`;
      } finally {
        value = '';
        submit.disabled = recover.disabled = input.disabled = cancel.disabled = false;
      }
    });
    if(input.isConnected) input.focus();
  }

  private showWelcome(): void {
    const form = this.screen('欢迎使用 UseChat');
    const description = document.createElement('p');
    description.textContent = '用个人 ID 和登录密钥登录，或创建账号开始聊天。';
    form.append(description,
      this.button('登录', () => this.showLogin()),
      this.button('创建账号', () => this.showRegistration(generateNostrIdentity()), false));
  }

  private showRegistration(identity: NostrIdentity): void {
    const form = this.screen('账号已创建');
    const id = this.field(form, '个人 ID（npub）');
    id.readOnly = true;
    id.value = identity.npub;
    const status = this.status(form);
    form.append(this.button('复制个人 ID', () => this.copy(identity.npub, status), false));
    const key = this.field(form, '登录密钥（nsec）', true);
    key.readOnly = true;
    key.placeholder = '登录密钥已隐藏';
    form.append(
      this.visibilityButton(key, () => identity.nsec),
      this.button('复制登录密钥', () => this.copy(identity.nsec, status), false)
    );
    const warning = document.createElement('p');
    warning.textContent = '请把登录密钥保存在密码管理器或安全的离线位置。它可以在其他设备恢复账号，请勿分享。';
    form.append(warning);
    const name = this.field(form, '昵称（可选）');
    name.maxLength = 50;
    const backedUp = this.checkbox(form, '我已妥善备份登录密钥');
    const enter = this.button('进入聊天', () => {
      if(!backedUp.checked) return;
      key.value = '';
      void this.enter(form, identity, true, status, name.value.trim() || undefined);
    });
    enter.disabled = true;
    backedUp.addEventListener('change', () => { enter.disabled = !backedUp.checked; });
    form.append(enter, this.button('返回', () => { key.value = ''; this.showWelcome(); }, false));
  }

  private showLogin(advanced = false): void {
    const form = this.screen(advanced ? '高级恢复' : '登录');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if(submit.disabled) return;
      const npub = id?.value.trim().toLowerCase();
      let identity: NostrIdentity;
      if(id) {
        try {
          if(!npub.startsWith('npub1') || decodePubkey(npub).length !== 64) throw new Error('Invalid npub');
        } catch {
          status.textContent = '请输入有效的个人 ID（npub）。';
          return;
        }
      }
      try {
        identity = advanced ? importFromMnemonic(secret.value.trim().toLowerCase().replace(/\s+/g, ' ')) :
          importFromNsec(secret.value.trim());
      } catch{
        status.textContent = advanced ? '助记词无效，请检查顺序和拼写。' : '登录密钥无效，请检查后重试。';
        return;
      } finally {
        secret.value = '';
      }
      if(id && identity.npub !== npub) {
        status.textContent = '登录密钥与个人 ID 不匹配。';
        return;
      }
      void this.enter(form, identity, remember.checked, status);
    });
    const id = advanced ? undefined : this.field(form, '个人 ID（npub）');
    const secret = this.field(form, advanced ? '助记词' : '登录密钥（nsec）', true);
    const remember = this.checkbox(form, '记住登录状态');
    const hint = document.createElement('p');
    hint.textContent = '未勾选时，仅在当前页面保持登录。关闭或刷新页面后需重新登录。';
    const status = this.status(form);
    const submit = Button('btn-primary btn-color-primary');
    submit.type = 'submit';
    submit.textContent = advanced ? '恢复并登录' : '登录';
    form.append(this.visibilityButton(secret), hint, submit);
    if(!advanced) form.append(this.button('高级恢复：使用助记词', () => {
      secret.value = '';
      this.showLogin(true);
    }, false));
    form.append(this.button('返回', () => {
      secret.value = '';
      if(advanced) this.showLogin();
      else this.showWelcome();
    }, false));
  }

  private async enter(form: HTMLFormElement, identity: NostrIdentity, remember: boolean, status: HTMLElement, displayName?: string): Promise<void> {
    const controls = [...form.querySelectorAll('button, input')] as Array<HTMLButtonElement | HTMLInputElement>;
    controls.forEach(control => { control.disabled = true; });
    status.textContent = '正在登录…';
    try {
      const revision = await readIdentitySessionRevision();
      const profile: IdentitySessionProfile = {npub: identity.npub, displayName, protectionType: 'none'};
      if(remember) {
        const key = await generateBrowserScopedKey();
        const {iv, ciphertext} = await encryptKeys({seed: identity.mnemonic, nsec: identity.nsec}, key);
        const record: EncryptedIdentityRecord = {...profile, id: 'current', iv, encryptedKeys: ciphertext, createdAt: Date.now()};
        await startIdentitySession(identity.npub, revision, {record, browserKey: key});
      } else {
        await startIdentitySession(identity.npub, revision);
      }
      this.notifyIdentityCreated(profile, identity, !remember);
    } catch(error) {
      status.textContent = error instanceof Error && error.message === 'identity-profile-conflict' ?
        '此浏览器配置已有账号或聊天记录。请登录原账号，或在独立的浏览器配置中使用其他账号。' :
        '无法保存登录状态，请重试。';
      controls.forEach(control => { control.disabled = false; });
    }
  }

  private screen(title: string): HTMLFormElement {
    const form = document.createElement('form');
    form.className = 'input-wrapper usechat-auth-form';
    form.lang = 'zh-CN';
    const heading = document.createElement('h1');
    heading.textContent = title;
    form.append(heading);
    this.container.replaceChildren(form);
    return form;
  }

  private field(form: HTMLElement, name: string, secret = false): HTMLInputElement {
    const label = document.createElement('label');
    const input = document.createElement('input');
    label.append(name, input);
    input.type = secret ? 'password' : 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.autocapitalize = 'off';
    form.append(label);
    return input;
  }

  private checkbox(form: HTMLElement, name: string): HTMLInputElement {
    const label = document.createElement('label');
    label.className = 'usechat-auth-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    label.append(input, name);
    form.append(label);
    return input;
  }

  private status(form: HTMLElement): HTMLElement {
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    form.append(status);
    return status;
  }

  private visibilityButton(input: HTMLInputElement, getSecret?: () => string): HTMLButtonElement {
    const button = this.button('查看密钥', () => {
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      if(getSecret) input.value = reveal ? getSecret() : '';
      button.textContent = reveal ? '隐藏密钥' : '查看密钥';
    }, false);
    return button;
  }

  private button(text: string, action: () => void, primary = true): HTMLButtonElement {
    const button = Button(primary ? 'btn-primary btn-color-primary' : 'btn-primary btn-transparent');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', action);
    return button;
  }

  private async copy(value: string, status: HTMLElement): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      status.textContent = '已复制';
    } catch{
      status.textContent = '无法访问剪贴板，请手动复制。';
    }
  }

  public destroy(): void {
    this.container.replaceChildren();
    this.container.remove();
    this.onIdentityCreated = null;
  }
}
