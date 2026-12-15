// IPC — settings (generic key/value; used for plugin config + state), and the
// secret store main keeps beside them.
import { ipcMain, safeStorage } from 'electron';
import * as fs from 'fs';
import { encodeSecret, decodeSecret, hasStoredSecret, carriesApiKey, migrateSecretSettings, rendererSettingsValue, noKeychainError, type SecretCodec } from '../secret-storage';
import { APPROVALS_KEY as VIEW_TRUST_KEY } from '../htmx';
import { checkRendererSetting } from '../settings-schema';
import {
  appWindows, entryOf, readSettings, writeSettings, writeSettingsAtomically, settingsFile, legacySettingsFile, safeSettingsKey, isRecord,
} from './context';

// Secrets live under this one key and are readable ONLY by the main process.
// Everything else in the settings file is renderer-readable through
// settings:get, which is exactly how API keys leaked: plugin config -- apiKey
// included -- was loaded into renderer state and then handed back to main on
// every ai:complete call. Any renderer code could read every plugin's key, and
// plugins are not sandboxed (risk R3), so one plugin could read another's.
const SECRETS_KEY = '__secrets';

export function secretCodec(): SecretCodec {
  return {
    available: safeStorage.isEncryptionAvailable()
      && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
    encrypt: (value) => safeStorage.encryptString(value),
    decrypt: (value) => safeStorage.decryptString(value),
  };
}

/** The saved form of a secret, still encrypted. Own properties only. */
function storedSecret(scope: string, field: string): unknown {
  const store = readSettings()[SECRETS_KEY];
  if (!store || typeof store !== 'object' || !Object.hasOwn(store, scope)) return null;
  const scoped = (store as Record<string, unknown>)[scope];
  if (!scoped || typeof scoped !== 'object' || !Object.hasOwn(scoped, field)) return null;
  return (scoped as Record<string, unknown>)[field];
}

export function readSecret(scope: string, field: string): string | null {
  return decodeSecret(storedSecret(scope, field), secretCodec());
}

export function migrateConnectorSecrets(): void {
  const codec = secretCodec();
  if (!codec.available) return;
  // Rewrite both names: the former copy-based migration left a plaintext backup.
  for (const file of [settingsFile(), legacySettingsFile()]) {
    if (!fs.existsSync(file)) continue;
    try {
      const original = JSON.parse(fs.readFileSync(file, 'utf-8'));
      // Not a settings object: readSettings moves it aside, so leave it as it is.
      if (!isRecord(original)) continue;
      const migrated = migrateSecretSettings(original, codec);
      if (JSON.stringify(migrated) !== JSON.stringify(original)) writeSettingsAtomically(file, migrated);
    } catch {
      console.error('Could not migrate saved keys to the system keychain.');
    }
  }
}

export function registerSettingsIpc(): void {
  ipcMain.handle('settings:get', (_event, key: string) => {
    if (!entryOf(_event) || !safeSettingsKey(key)) return null;
    // The renderer may never read the secret namespace, by any key that resolves
    // to it. Without this the store would be one settings.get('__secrets') away
    // from being exactly as exposed as before.
    if (key === SECRETS_KEY) return null;
    const settings = readSettings();
    if (Object.hasOwn(settings, key)) {
      const value = settings[key];
      return rendererSettingsValue(key, value);
    }
    return null;
  });
  ipcMain.handle('settings:set', (event, key: string, value: unknown) => {
    const sender = entryOf(event);
    if (key === 'connectors' && sender?.kind !== 'settings') return { success: false, error: 'Change this in Settings.' };
    if (!sender) return { success: false, error: 'Not available here.' };
    if (!safeSettingsKey(key)) return { success: false, error: 'Invalid settings key.' };
    if (key === SECRETS_KEY) return { success: false, error: 'Reserved key.' };
    // Which HTML views are trusted is written by the trust prompt in main only
    // (htmx/index.ts); a renderer write here would trust a view nobody saw.
    if (key === VIEW_TRUST_KEY) return { success: false, error: 'Reserved key.' };
    // Not only where keys used to live: an apiKey anywhere in any value would be
    // plain text on disk and readable back by every renderer.
    if (carriesApiKey(value)) return { success: false, error: 'Use the secret store for keys.' };
    // Every key has a rule (P0-2): unknown keys, main-only keys (`sync`,
    // `repositories`...) and values that do not fit their key write nothing.
    const verdict = checkRendererSetting(key, value);
    if (!verdict.ok) return { success: false, error: verdict.error };
    const settings = readSettings();
    settings[key] = value;
    // Not saved is not success: the caller keeps showing the change as unsaved,
    // and no other window is told to reload it.
    if (!writeSettings(settings)) return { success: false, error: 'Could not save the settings file.' };
    // Settings are shared by every window; the others reload what changed. Only
    // the key is sent, never the value.
    for (const [id, entry] of appWindows) {
      if (id !== event.sender.id && !entry.window.isDestroyed()) entry.window.webContents.send('settings:changed', key);
    }
    return { success: true };
  });

  // Write-only from the renderer's side: it can set a secret and ask whether one
  // exists, and it can never read the value back.
  ipcMain.handle('settings:set-secret', (event, scope: string, field: string, value: string) => {
    if (entryOf(event)?.kind !== 'settings') return { success: false, error: 'Change this in Settings.' };
    if (!safeSettingsKey(scope) || !safeSettingsKey(field) || !scope || !field || typeof value !== 'string') {
      return { success: false, error: 'Invalid secret reference.' };
    }
    const settings = readSettings();
    const store = (settings[SECRETS_KEY] && typeof settings[SECRETS_KEY] === 'object'
      ? settings[SECRETS_KEY]
      : {}) as Record<string, Record<string, unknown>>;
    const scoped = { ...(store[scope] ?? {}) };
    if (typeof value === 'string' && value.length > 0) {
      const codec = secretCodec();
      if (!codec.available) return { success: false, error: noKeychainError(process.platform) };
      try { scoped[field] = encodeSecret(value, codec); }
      catch { return { success: false, error: 'Could not encrypt the key with the system keychain.' }; }
    }
    else delete scoped[field];
    settings[SECRETS_KEY] = { ...store, [scope]: scoped };
    return writeSettings(settings) ? { success: true } : { success: false, error: 'Could not save the key.' };
  });

  // Answered from the saved shape: asking whether a key exists never decrypts it.
  ipcMain.handle('settings:has-secret', (_event, scope: string, field: string) => !!entryOf(_event)
    && safeSettingsKey(scope) && safeSettingsKey(field) && hasStoredSecret(storedSecret(scope, field), secretCodec()));
}
