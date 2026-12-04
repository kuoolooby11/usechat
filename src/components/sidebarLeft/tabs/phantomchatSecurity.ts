/*
 * PhantomChat.chat -- Key Protection Settings UI
 *
 * Settings > Key Protection tab: choose PIN/passphrase protection
 * and forgot-PIN recovery via seed phrase import.
 * The seed phrase viewer lives in a separate tab (phantomchatSeedPhrase.ts).
 */

import {SliderSuperTab} from '@components/slider';
import SettingSection from '@components/settingSection';
import Row from '@components/row';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import Button from '@components/button';
import {toast} from '@components/toast';
import usePhantomChatIdentity from '@stores/phantomchatIdentity';
import rootScope from '@lib/rootScope';
import {loadEncryptedIdentity, type EncryptedIdentityRecord} from '@lib/phantomchat/key-storage';
import {changeIdentityProtection, recoverIdentity, unlockIdentity} from '@lib/phantomchat/identity-protection';

type Protection = EncryptedIdentityRecord['protectionType'];

export default class AppPhantomChatSecurityTab extends SliderSuperTab {
  private busy = false;

  public init() {
    this.container.classList.add('phantomchat-security-settings');
    this.setTitle('Key Protection' as any);

    const identity = usePhantomChatIdentity();

    // Section 1: Key Protection
    const protectionSection = new SettingSection({
      name: 'Key Protection' as any,
      caption: 'A PIN limits casual access. Use a strong passphrase to better protect against offline guessing.' as any
    });

    const currentType = identity.protectionType();

    // Protection type options
    const options: Array<{label: string; value: 'none' | 'pin' | 'passphrase'}> = [
      {label: 'None (browser-scoped)', value: 'none'},
      {label: 'PIN (6 digits)', value: 'pin'},
      {label: 'Passphrase', value: 'passphrase'}
    ];

    const radioGroup = document.createElement('div');
    radioGroup.classList.add('protection-radio-group');

    const fields = new Map<Protection, Row['checkboxField']>();
    const refresh = () => {
      for(const [type, field] of fields) field.input.checked = type === identity.protectionType();
    };
    this.listenerSetter.add(rootScope)('phantomchat_identity_updated', refresh);

    for(const option of options) {
      const row = new Row({
        title: option.label,
        clickable: true,
        checkboxFieldOptions: {
          round: true,
          name: 'protectionType',
          checked: currentType === option.value
        }
      });

      fields.set(option.value, row.checkboxField);
      attachClickEvent(row.container, () => {
        void this.handleProtectionChange(option.value).finally(refresh);
      }, {listenerSetter: this.listenerSetter});

      radioGroup.append(row.container);
    }

    protectionSection.content.append(radioGroup);

    // Section 2: Recovery
    const recoverySection = new SettingSection({
      name: 'Recovery' as any
    });

    const forgotRow = new Row({
      title: 'Forgot PIN/Passphrase?',
      subtitle: 'Recover access using your recovery phrase or private key',
      clickable: true
    });

    attachClickEvent(forgotRow.container, () => {
      this.handleForgotPin();
    }, {listenerSetter: this.listenerSetter});

    recoverySection.content.append(forgotRow.container);

    this.scrollable.append(
      protectionSection.container,
      recoverySection.container
    );
  }

  /**
   * Handle changing protection type.
   * Requires decrypting current keys, then re-encrypting with new protection.
   */
  private async handleProtectionChange(newType: Protection): Promise<void> {
    if(this.busy) return;
    this.busy = true;
    try {
      const record = await loadEncryptedIdentity();
      if(!record) {
        toast('临时登录未保存密钥。请使用记住登录状态后再设置本地解锁。');
        return;
      }
      if(newType === record.protectionType) return;
      const currentSecret = record.protectionType === 'none' ? undefined :
        await this.promptForSecret(record.protectionType);
      if(currentSecret === null) return;
      let unlocked;
      try {
        unlocked = await unlockIdentity(record, currentSecret);
      } catch{
        toast(record.protectionType === 'none' ? 'Could not unlock with the browser key' :
          record.protectionType === 'pin' ? 'Incorrect PIN' : 'Incorrect passphrase');
        return;
      }
      const secret = newType === 'pin' ? await this.promptForNewPin() :
        newType === 'passphrase' ? await this.promptForNewPassphrase() : undefined;
      if(secret === null) return;
      await changeIdentityProtection(record, unlocked, newType, secret);
      rootScope.dispatchEvent('phantomchat_identity_updated', {protectionType: newType});
      toast('Key protection updated');
    } catch{
      toast('Could not save key protection. Try again.');
    } finally {
      this.busy = false;
    }
  }

  private async handleForgotPin(): Promise<void> {
    if(this.busy) return;
    this.busy = true;
    try {
      const record = await loadEncryptedIdentity();
      if(!record) return;
      const backup = await this.promptForBackup();
      if(!backup) return;
      const identity = recoverIdentity(record, backup);
      await changeIdentityProtection(record, identity, 'none');
      rootScope.dispatchEvent('phantomchat_identity_updated', {protectionType: 'none'});
      toast('Browser key protection restored');
    } catch{
      toast('Could not recover this identity. Check that the backup belongs to this account.');
    } finally {
      this.busy = false;
    }
  }

  // ==================== Prompt Helpers ====================

  /**
   * Prompt user for current PIN or passphrase.
   * Returns the entered secret, or null if cancelled.
   */
  private promptForSecret(type: string): Promise<string | null> {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.classList.add('prompt-overlay');

      const dialog = document.createElement('div');
      dialog.classList.add('prompt-dialog');

      const label = document.createElement('label');
      label.textContent = type === 'pin' ? 'Enter current PIN:' : 'Enter current passphrase:';

      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      if(type === 'pin') input.inputMode = 'numeric';
      input.classList.add('input-clear');
      if(type === 'pin') {
        input.pattern = '[0-9]*';
        input.maxLength = 6;
      }

      const btnRow = document.createElement('div');
      btnRow.classList.add('prompt-buttons');

      const cancelBtn = Button('btn-primary btn-transparent');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        overlay.remove();
        resolve(null);
      });

      const confirmBtn = Button('btn-primary btn-color-primary');
      confirmBtn.textContent = 'Confirm';
      confirmBtn.addEventListener('click', () => {
        const val = input.value;
        input.value = '';
        overlay.remove();
        resolve(val || null);
      });

      btnRow.append(cancelBtn, confirmBtn);
      dialog.append(label, input, btnRow);
      overlay.append(dialog);
      document.body.append(overlay);
      input.focus();
    });
  }

  /**
   * Prompt user for a new PIN (6 digits, with confirmation).
   */
  private promptForNewPin(): Promise<string | null> {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.classList.add('prompt-overlay');

      const dialog = document.createElement('div');
      dialog.classList.add('prompt-dialog');

      const label1 = document.createElement('label');
      label1.textContent = 'Enter new PIN (6 digits):';

      const input1 = document.createElement('input');
      input1.type = 'password';
      input1.inputMode = 'numeric';
      input1.pattern = '[0-9]*';
      input1.maxLength = 6;
      input1.autocomplete = 'off';
      input1.classList.add('input-clear');

      const label2 = document.createElement('label');
      label2.textContent = 'Confirm PIN:';

      const input2 = document.createElement('input');
      input2.type = 'password';
      input2.inputMode = 'numeric';
      input2.pattern = '[0-9]*';
      input2.maxLength = 6;
      input2.autocomplete = 'off';
      input2.classList.add('input-clear');

      const error = document.createElement('div');
      error.classList.add('prompt-error');

      const btnRow = document.createElement('div');
      btnRow.classList.add('prompt-buttons');

      const cancelBtn = Button('btn-primary btn-transparent');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        overlay.remove();
        resolve(null);
      });

      const confirmBtn = Button('btn-primary btn-color-primary');
      confirmBtn.textContent = 'Set PIN';
      confirmBtn.addEventListener('click', () => {
        const pin = input1.value.trim();
        const confirm = input2.value.trim();

        if(pin.length !== 6) {
          error.textContent = 'PIN must be 6 digits';
          return;
        }
        if(!/^\d+$/.test(pin)) {
          error.textContent = 'PIN must contain only digits';
          return;
        }
        if(pin !== confirm) {
          error.textContent = 'PINs do not match';
          return;
        }

        overlay.remove();
        input1.value = input2.value = '';
        resolve(pin);
      });

      btnRow.append(cancelBtn, confirmBtn);
      dialog.append(label1, input1, label2, input2, error, btnRow);
      overlay.append(dialog);
      document.body.append(overlay);
      input1.focus();
    });
  }

  /**
   * Prompt user for a new passphrase (with confirmation).
   */
  private promptForNewPassphrase(): Promise<string | null> {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.classList.add('prompt-overlay');

      const dialog = document.createElement('div');
      dialog.classList.add('prompt-dialog');

      const label1 = document.createElement('label');
      label1.textContent = 'Enter new passphrase:';

      const input1 = document.createElement('input');
      input1.type = 'password';
      input1.autocomplete = 'off';
      input1.classList.add('input-clear');

      const label2 = document.createElement('label');
      label2.textContent = 'Confirm passphrase:';

      const input2 = document.createElement('input');
      input2.type = 'password';
      input2.autocomplete = 'off';
      input2.classList.add('input-clear');

      const error = document.createElement('div');
      error.classList.add('prompt-error');

      const btnRow = document.createElement('div');
      btnRow.classList.add('prompt-buttons');

      const cancelBtn = Button('btn-primary btn-transparent');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        overlay.remove();
        resolve(null);
      });

      const confirmBtn = Button('btn-primary btn-color-primary');
      confirmBtn.textContent = 'Set Passphrase';
      confirmBtn.addEventListener('click', () => {
        const pp = input1.value;
        const confirm = input2.value;

        if(pp.trim().length < 12) {
          error.textContent = 'Use a passphrase of at least 12 characters';
          return;
        }
        if(pp !== confirm) {
          error.textContent = 'Passphrases do not match';
          return;
        }

        overlay.remove();
        input1.value = input2.value = '';
        resolve(pp);
      });

      btnRow.append(cancelBtn, confirmBtn);
      dialog.append(label1, input1, label2, input2, error, btnRow);
      overlay.append(dialog);
      document.body.append(overlay);
      input1.focus();
    });
  }

  private promptForBackup(): Promise<string | null> {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.classList.add('prompt-overlay');
      const dialog = document.createElement('div');
      dialog.classList.add('prompt-dialog', 'prompt-dialog--wide');
      const label = document.createElement('label');
      label.textContent = 'Recovery phrase or private key (nsec)';
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.classList.add('input-clear');
      label.append(input);

      const finish = (value: string | null) => {
        input.value = '';
        overlay.remove();
        resolve(value);
      };
      const cancel = Button('btn-primary btn-transparent');
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => finish(null));
      const confirm = Button('btn-primary btn-color-primary');
      confirm.textContent = 'Recover';
      confirm.addEventListener('click', () => finish(input.value || null));
      const buttons = document.createElement('div');
      buttons.classList.add('prompt-buttons');
      buttons.append(cancel, confirm);
      dialog.append(label, buttons);
      overlay.append(dialog);
      document.body.append(overlay);
      input.focus();
    });
  }
}
