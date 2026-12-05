/*
 * PhantomChat.chat Onboarding — tweb auth-page style
 *
 * Uses tweb's Button, InputField, and auth-page layout pattern
 * instead of custom vanilla DOM with gradient background.
 */

import {
  generateNostrIdentity,
  importFromMnemonic,
  importFromNsec,
  validateMnemonic,
  NostrIdentity
} from '@lib/phantomchat/nostr-identity';
import {
  generateBrowserScopedKey,
  encryptKeys,
  commitIdentityProtection,
  loadEncryptedIdentity,
  EncryptedIdentityRecord
} from '@lib/phantomchat/key-storage';
import {needsMigration, migrateOwnIdToNpub} from '@lib/phantomchat/migration';
import {changeIdentityProtection, recoverIdentity, unlockIdentity} from '@lib/phantomchat/identity-protection';
import Button from '@components/button';
import InputField from '@components/inputField';
import toggleDisability from '@helpers/dom/toggleDisability';
import {putPreloader} from '@components/putPreloader';
import {copyTextToClipboard} from '@helpers/clipboard';

import './onboarding.css';
import {generateDicebearAvatar} from '@helpers/generateDicebearAvatar';
import {decodePubkey} from '@lib/phantomchat/nostr-identity';

type OnboardingStep = 'welcome' | 'create' | 'import' | 'display-name';

export class PhantomChatOnboarding {
  public container: HTMLElement;
  public onIdentityCreated: ((record: EncryptedIdentityRecord, identity: NostrIdentity) => void) | null = null;
  private failedAttempts = 0;
  private retryAt = 0;

  private currentStep: OnboardingStep = 'welcome';
  private identity: NostrIdentity | null = null;

  constructor() {
    this.container = document.createElement('div');
    this.container.className = 'phantomchat-onboarding';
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
          this.showUnlock(record, 'The browser key could not unlock this identity.');
        }
      } else {
        this.showUnlock(record);
      }
    } catch{
      this.showUnavailable('Could not read the saved identity. Try again.');
    }
    requestAnimationFrame(() => (window as any).__hideBootSplash?.());
  }

  private notifyIdentityCreated(record: EncryptedIdentityRecord, identity: NostrIdentity): void {
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading chats…';
    this.container.replaceChildren(status);
    this.identity = null;
    this.onIdentityCreated?.(record, identity);
  }

  private showUnavailable(message: string): void {
    const heading = document.createElement('h1');
    heading.textContent = 'Identity locked';
    const status = document.createElement('p');
    status.textContent = message;
    const retry = Button('btn-primary btn-color-primary');
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => {
      retry.disabled = true;
      void this.init();
    });
    this.container.replaceChildren(heading, status, retry);
  }

  private showUnlock(record: EncryptedIdentityRecord, message = '', recovery = false): void {
    const credential = record.protectionType === 'pin' ? 'PIN' : 'passphrase';
    const form = document.createElement('form');
    form.className = 'input-wrapper';
    const heading = document.createElement('h1');
    heading.textContent = recovery ? 'Recover identity' : 'Unlock your identity';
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
    label.textContent = recovery ? 'Recovery phrase or private key (nsec)' : `Enter ${credential}`;

    const submit = Button('btn-primary btn-color-primary');
    submit.type = 'submit';
    submit.textContent = recovery ? 'Recover' : record.protectionType === 'none' ? 'Try again' : 'Unlock';
    const cancel = Button('btn-primary btn-transparent');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => {
      input.value = '';
      if(recovery) this.showUnlock(record);
      else this.showUnavailable('Unlock to access your chats.');
    });
    const recover = Button('btn-primary btn-transparent');
    recover.type = 'button';
    recover.textContent = 'Use a recovery backup';
    recover.addEventListener('click', () => {
      input.value = '';
      this.showUnlock(record, 'Use a backup belonging to this identity. This resets its protection to the browser key.', true);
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
        status.textContent = `Try again in ${remaining} seconds.`;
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
        status.textContent = recovery ? 'Could not recover this identity. Check that the backup belongs to this account.' :
          record.protectionType === 'none' ? 'The browser key could not unlock this identity.' : `Incorrect ${credential}.`;
      } finally {
        value = '';
        submit.disabled = recover.disabled = input.disabled = cancel.disabled = false;
      }
    });
    if(input.isConnected) input.focus();
  }

  // ─── Step 1: Welcome ────────────────────────────────────────────────

  private showWelcome(): void {
    this.currentStep = 'welcome';
    this.container.innerHTML = '';

    const hero = document.createElement('div');
    hero.classList.add('phantomchat-welcome-hero');

    const logo = document.createElement('img');
    logo.classList.add('phantomchat-welcome-logo');
    logo.src = 'assets/img/logo_512.png?v=jw3mK7G9Ry';
    logo.alt = '';
    logo.width = 88;
    logo.height = 88;

    const title = document.createElement('h1');
    title.classList.add('phantomchat-welcome-title');
    const accent = document.createElement('span');
    accent.textContent = 'Chat';
    title.append(document.createTextNode('Welcome to Phantom'), accent);

    const description = document.createElement('p');
    description.classList.add('phantomchat-welcome-description');
    description.textContent = 'Private and encrypted messaging using the decentralized Nostr protocol. Your keys, your data. No phone number or email required.';

    const divider = document.createElement('div');
    divider.classList.add('phantomchat-welcome-divider');
    divider.setAttribute('aria-hidden', 'true');

    hero.append(logo, title, description, divider);

    const inputWrapper = document.createElement('div');
    inputWrapper.classList.add('input-wrapper');

    const btnCreate = Button('btn-primary btn-color-primary');
    btnCreate.textContent = 'Create New Identity';
    btnCreate.addEventListener('click', () => this.handleCreate());

    const btnImport = Button('btn-primary btn-secondary btn-primary-transparent primary');
    btnImport.textContent = 'Import Seed Phrase';
    btnImport.addEventListener('click', () => this.showImport());

    inputWrapper.append(btnCreate, btnImport);
    this.container.append(hero, inputWrapper);
  }

  // ─── Step 2a: Create ────────────────────────────────────────────────

  private handleCreate(): void {
    this.identity = generateNostrIdentity();
    this.showCreateResult();
  }

  private showCreateResult(): void {
    this.currentStep = 'create';
    this.container.innerHTML = '';
    const npub = this.identity!.npub;

    const h4 = document.createElement('h4');
    h4.classList.add('text-center');
    h4.textContent = 'Your Identity';

    const subtitle = document.createElement('div');
    subtitle.classList.add('subtitle', 'text-center');
    subtitle.textContent = 'Share your npub with friends to start messaging';

    const npubBox = document.createElement('div');
    npubBox.classList.add('phantomchat-npub-box');

    const npubLabel = document.createElement('div');
    npubLabel.classList.add('phantomchat-npub-label');
    npubLabel.textContent = 'YOUR PUBLIC KEY';

    const npubValue = document.createElement('div');
    npubValue.classList.add('phantomchat-npub-value');
    npubValue.textContent = npub;

    const btnCopy = Button('btn-primary btn-secondary btn-primary-transparent primary');
    btnCopy.textContent = 'Copy npub';
    btnCopy.addEventListener('click', () => {
      copyTextToClipboard(npub);
      btnCopy.textContent = 'Copied!';
      setTimeout(() => {
        btnCopy.textContent = 'Copy npub';
      }, 2000);
    });

    npubBox.append(npubLabel, npubValue, btnCopy);

    const inputWrapper = document.createElement('div');
    inputWrapper.classList.add('input-wrapper');

    const btnNext = Button('btn-primary btn-color-primary');
    btnNext.textContent = 'Continue';
    btnNext.addEventListener('click', () => this.showDisplayName());

    inputWrapper.append(btnNext);
    this.container.append(h4, subtitle, npubBox, inputWrapper);
  }

  // ─── Step 2b: Import ───────────────────────────────────────────────

  private showImport(): void {
    this.currentStep = 'import';
    this.container.innerHTML = '';

    const h4 = document.createElement('h4');
    h4.classList.add('text-center');
    h4.textContent = 'Import Seed Phrase';

    const subtitle = document.createElement('div');
    subtitle.classList.add('subtitle', 'text-center');
    subtitle.textContent = 'Enter your 12-word recovery phrase — or paste an nsec into the first box to import a key from another Nostr app (e.g. 0xchat)';

    const grid = document.createElement('div');
    grid.classList.add('phantomchat-seed-grid');

    const inputs: HTMLInputElement[] = [];
    const fields: HTMLDivElement[] = [];
    const words: string[] = Array(12).fill('');

    for(let i = 0; i < 12; i++) {
      const field = document.createElement('div');
      field.classList.add('phantomchat-seed-field');

      const label = document.createElement('span');
      label.classList.add('phantomchat-seed-num');
      label.textContent = String(i + 1);

      const input = document.createElement('input');
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.setAttribute('autocapitalize', 'none');
      input.setAttribute('autocorrect', 'off');
      input.classList.add('phantomchat-seed-input');

      field.append(label, input);
      grid.append(field);
      inputs.push(input);
      fields.push(field);
    }

    const errorEl = document.createElement('div');
    errorEl.classList.add('phantomchat-error');

    const inputWrapper = document.createElement('div');
    inputWrapper.classList.add('input-wrapper');

    const btnContinue = Button('btn-primary btn-color-primary');
    btnContinue.textContent = 'Continue';
    btnContinue.disabled = true;

    const btnScan = Button('btn-primary btn-secondary btn-primary-transparent primary');
    btnScan.textContent = 'Scan QR';
    btnScan.addEventListener('click', async() => {
      // Parser: accept a recovery-phrase QR (12-word mnemonic) or an nsec QR
      // — mirrors what the first-box paste path already accepts.
      const parse = (raw: string): {value: string} | {error: string; message: string} => {
        const trimmed = (raw || '').trim().toLowerCase();
        if(!trimmed) return {error: 'invalid', message: 'Empty QR code'};
        if(trimmed.startsWith('nsec1') || /^[0-9a-f]{64}$/.test(trimmed)) return {value: trimmed};
        const w = trimmed.split(/\s+/);
        if(w.length === 12 && validateMnemonic(w.join(' '))) return {value: w.join(' ')};
        return {error: 'invalid', message: 'Not a valid recovery-phrase QR'};
      };

      const onDetected = (value: string) => {
        if(value.startsWith('nsec1') || /^[0-9a-f]{64}$/.test(value)) {
          try {
            this.identity = importFromNsec(value);
            this.showDisplayName();
          } catch{
            errorEl.textContent = 'Invalid private key.';
          }
          return;
        }
        const scanned = value.split(/\s+/);
        scanned.forEach((word, idx) => {
          words[idx] = word;
          inputs[idx].value = word;
        });
        updateValidation();
        try {
          this.identity = importFromMnemonic(words.join(' ').trim());
          this.showDisplayName();
        } catch{
          errorEl.textContent = 'Invalid recovery phrase.';
        }
      };

      try {
        const {launchQRScanner} = await import('@components/phantomchat/QRScanner');
        launchQRScanner({onDetected, parse, hint: 'Scan the Recovery Phrase QR from your other device'});
      } catch(err) {
        errorEl.textContent = 'Could not open camera scanner';
      }
    });

    const btnBack = Button('btn-primary btn-secondary btn-primary-transparent primary');
    btnBack.textContent = 'Back';
    btnBack.addEventListener('click', () => this.showWelcome());

    const updateValidation = () => {
      const mnemonic = words.join(' ').trim();
      const allFilled = words.every(w => w.length > 0);
      const valid = allFilled && validateMnemonic(mnemonic);
      btnContinue.disabled = !valid;
      for(let i = 0; i < 12; i++) {
        fields[i].classList.toggle('is-filled', words[i].length > 0);
      }
      if(allFilled && !valid) {
        errorEl.textContent = 'Invalid seed phrase. Please check your words.';
      } else {
        errorEl.textContent = '';
      }
    };

    inputs.forEach((input, i) => {
      input.addEventListener('input', () => {
        const value = input.value.trim().toLowerCase();
        // Paste an nsec (or 64-hex secret) into the first box → import a key from
        // another Nostr app (0xchat). No 12-word seed; the account has no recovery
        // phrase (its backup is the nsec).
        if(i === 0 && (value.startsWith('nsec1') || /^[0-9a-f]{64}$/.test(value))) {
          try {
            this.identity = importFromNsec(value);
            errorEl.textContent = '';
            this.showDisplayName();
          } catch{
            errorEl.textContent = 'Invalid private key.';
          }
          return;
        }
        const pastedWords = value.split(/\s+/);
        if(pastedWords.length === 12 && i === 0) {
          pastedWords.forEach((w, idx) => {
            words[idx] = w;
            inputs[idx].value = w;
          });
          inputs[11].focus();
          updateValidation();
          return;
        }
        if(value.includes(' ')) {
          const word = value.split(' ')[0];
          words[i] = word;
          input.value = word;
          if(i < 11) inputs[i + 1].focus();
          updateValidation();
          return;
        }
        words[i] = value;
        updateValidation();
      });

      input.addEventListener('keydown', (e) => {
        if(e.key === ' ' && words[i].length > 0) {
          e.preventDefault();
          if(i < 11) inputs[i + 1].focus();
        }
        if(e.key === 'Backspace' && words[i] === '' && i > 0) {
          e.preventDefault();
          inputs[i - 1].focus();
        }
      });
    });

    btnContinue.addEventListener('click', () => {
      const mnemonic = words.join(' ').trim();
      try {
        this.identity = importFromMnemonic(mnemonic);
        this.showDisplayName();
      } catch{
        errorEl.textContent = 'Invalid recovery phrase.';
      }
    });

    inputWrapper.append(btnContinue, btnScan, btnBack);
    this.container.append(h4, subtitle, grid, errorEl, inputWrapper);
  }

  // ─── Step 3: Display name ─────────────────────────────────────────

  private showDisplayName(): void {
    this.currentStep = 'display-name';
    this.container.innerHTML = '';

    const hero = document.createElement('div');
    hero.classList.add('phantomchat-welcome-hero');

    const avatarPreview = document.createElement('div');
    avatarPreview.classList.add('phantomchat-avatar-preview');

    const avatarImg = document.createElement('img');
    avatarImg.classList.add('phantomchat-avatar-img');
    avatarPreview.append(avatarImg);

    if(this.identity?.npub) {
      const hex = decodePubkey(this.identity.npub);
      generateDicebearAvatar(hex).then((url) => {
        avatarImg.src = url;
      });
    }

    const title = document.createElement('h1');
    title.classList.add('phantomchat-welcome-title');
    title.textContent = 'You\'re all set';

    const description = document.createElement('p');
    description.classList.add('phantomchat-welcome-description');
    description.textContent = 'Pick how others will see you';

    hero.append(avatarPreview, title, description);

    const nameField = new InputField({
      label: 'Display Name' as any,
      name: 'display-name',
      maxLength: 50,
      plainText: true
    });

    const inputWrapper = document.createElement('div');
    inputWrapper.classList.add('input-wrapper');

    const btnFinish = Button('btn-primary btn-color-primary');
    btnFinish.textContent = 'Get Started';
    btnFinish.addEventListener('click', async() => {
      const displayName = nameField.value.trim() || undefined;
      await this.completeOnboarding(displayName, btnFinish);
    });

    const btnSkip = Button('btn-primary btn-secondary btn-primary-transparent primary');
    btnSkip.textContent = 'Skip';
    btnSkip.addEventListener('click', async() => {
      await this.completeOnboarding(undefined, btnSkip);
    });

    inputWrapper.append(nameField.container, btnFinish, btnSkip);
    this.container.append(hero, inputWrapper);
    setTimeout(() => nameField.input.focus(), 100);
  }

  // ─── Completion ────────────────────────────────────────────────────

  private async completeOnboarding(displayName?: string, clickedBtn?: HTMLButtonElement): Promise<void> {
    if(!this.identity) return;

    const buttons = this.container.querySelectorAll('button');
    toggleDisability([...buttons] as HTMLButtonElement[], true);
    if(clickedBtn) {
      clickedBtn.textContent = '';
      putPreloader(clickedBtn);
    }

    try {
      const browserKey = await generateBrowserScopedKey();
      const {iv, ciphertext} = await encryptKeys(
        {seed: this.identity.mnemonic, nsec: this.identity.nsec},
        browserKey
      );

      const record: EncryptedIdentityRecord = {
        id: 'current',
        npub: this.identity.npub,
        displayName,
        protectionType: 'none',
        iv,
        encryptedKeys: ciphertext,
        createdAt: Date.now()
      };

      await commitIdentityProtection(record, null, browserKey);
      this.notifyIdentityCreated(record, this.identity);
    } catch{
      toggleDisability([...buttons] as HTMLButtonElement[], false);
      this.showUnavailable('Could not safely save the identity. Try again.');
    }
  }

  public destroy(): void {
    if(this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    this.onIdentityCreated = null;
    this.identity = null;
  }
}
