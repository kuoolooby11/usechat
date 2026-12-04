import {SliderSuperTab} from '@components/slider';
import SettingSection from '@components/settingSection';
import Button from '@components/button';
import usePhantomChatIdentity from '@stores/phantomchatIdentity';
import {getTemporaryIdentity} from '@lib/phantomchat/identity-session';
import {loadEncryptedIdentity, type EncryptedIdentityRecord} from '@lib/phantomchat/key-storage';
import {unlockIdentity} from '@lib/phantomchat/identity-protection';

export default class AppPhantomChatSeedPhraseTab extends SliderSuperTab {
  private panel: HTMLElement;
  private hideTimer: ReturnType<typeof setTimeout>;
  private revision = 0;

  public init() {
    this.setTitle('身份备份' as any);
    const section = new SettingSection({
      name: '身份备份' as any,
      caption: '备份个人 ID 和登录密钥，换设备时可用它们恢复账号。请勿分享登录密钥。' as any
    });
    const npub = usePhantomChatIdentity().npub();
    const id = document.createElement('p');
    id.style.overflowWrap = 'anywhere';
    id.textContent = npub ?? '';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const reveal = this.button('查看登录密钥', () => this.reveal(status));
    const copyId = this.button('复制个人 ID', () => this.copy(npub, status));
    copyId.disabled = !npub;
    this.panel = document.createElement('div');
    section.content.append(id, copyId, reveal, this.panel, status);
    this.scrollable.append(section.container);
  }

  protected onClose() {
    this.hide();
    super.onClose();
  }

  private async reveal(status: HTMLElement) {
    this.hide();
    const revision = this.revision;
    try {
      const record = await loadEncryptedIdentity();
      if(this.revision !== revision) return;
      if(record?.protectionType === 'pin' || record?.protectionType === 'passphrase') {
        this.prompt(record, status);
        return;
      }
      const identity = record ? await unlockIdentity(record) : getTemporaryIdentity();
      if(this.revision !== revision) return;
      if(!identity) throw new Error('Identity unavailable');
      this.showBackup(identity.nsec, identity.mnemonic, status);
    } catch {
      status.textContent = '无法读取身份备份，请重试。';
    }
  }

  private prompt(record: EncryptedIdentityRecord, status: HTMLElement) {
    const form = document.createElement('form');
    const label = document.createElement('label');
    const input = document.createElement('input');
    const isPin = record.protectionType === 'pin';
    label.append(isPin ? '输入 PIN' : '输入口令', input);
    input.className = 'input-field-input';
    input.type = 'password';
    input.autocomplete = 'off';
    if(isPin) input.inputMode = 'numeric';
    const confirm = Button('btn-primary btn-color-primary');
    confirm.type = 'submit';
    confirm.textContent = '确认';
    form.append(label, confirm, this.button('取消', () => { input.value = ''; this.hide(); }));
    this.panel.replaceChildren(form);
    input.focus();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if(confirm.disabled) return;
      const revision = this.revision;
      confirm.disabled = true;
      const pending = unlockIdentity(record, input.value);
      input.value = '';
      try {
        const identity = await pending;
        if(this.revision === revision) this.showBackup(identity.nsec, identity.mnemonic, status);
      } catch {
        if(this.revision === revision) status.textContent = isPin ? 'PIN 错误，请重试。' : '口令错误，请重试。';
      } finally {
        confirm.disabled = false;
      }
    });
  }

  private showBackup(nsec: string, mnemonic: string, status: HTMLElement) {
    const key = document.createElement('p');
    key.style.overflowWrap = 'anywhere';
    key.textContent = nsec;
    const hide = this.button('隐藏登录密钥', () => this.hide());
    this.panel.replaceChildren(key, this.button('复制登录密钥', () => this.copy(nsec, status)), hide);
    if(mnemonic) {
      const advanced = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = '高级恢复：查看助记词';
      const words = document.createElement('p');
      advanced.addEventListener('toggle', () => { words.textContent = advanced.open ? mnemonic : ''; });
      advanced.append(heading, words, this.button('复制助记词', () => this.copy(mnemonic, status)));
      this.panel.append(advanced);
    }
    this.hideTimer = setTimeout(() => this.hide(), 60000);
  }

  private hide() {
    ++this.revision;
    clearTimeout(this.hideTimer);
    this.panel?.replaceChildren();
  }

  private button(text: string, action: () => void) {
    const button = Button('btn-primary btn-transparent');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', action);
    return button;
  }

  private async copy(value: string, status: HTMLElement) {
    try {
      await navigator.clipboard.writeText(value);
      status.textContent = '已复制';
    } catch {
      status.textContent = '复制失败，请手动复制。';
    }
  }
}
