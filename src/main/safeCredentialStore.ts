import { safeStorage } from 'electron';
import { FileCredentialStore, ICredentialStore } from '../core/credentialStore';
import { AppLog } from '../core/log';
import { AppPaths } from '../core/paths';

/**
 * Uses Electron's safeStorage (backed by libsecret / GNOME Keyring / KWallet on Linux)
 * when available, falling back to a 0600 file if no desktop keyring daemon is running.
 */
export function createLinuxCredentialStore(): ICredentialStore {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const backend =
        typeof safeStorage.getSelectedStorageBackend === 'function'
          ? safeStorage.getSelectedStorageBackend()
          : 'system';
      AppLog.info(`Credential store: Electron safeStorage (${backend})`);
      return new FileCredentialStore(AppPaths.encryptedCredentialsFile, {
        encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
        decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
      });
    }
  } catch (err) {
    AppLog.error('safeStorage check failed; falling back to 0600 file store', err);
  }

  AppLog.info('Credential store: 0600 file fallback (no system keyring daemon detected)');
  return new FileCredentialStore(AppPaths.credentialsFile);
}
