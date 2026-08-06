export { SecretsManager } from './secrets.js';

import { SecretsManager } from './secrets.js';

let manager: SecretsManager | null = null;

/**
 * Initialise the SecretsManager singleton.
 * Uses the provided key, falling back to env vars, then the Telegram bot token.
 */
export function initSecrets(masterKey?: string): void {
    const key = masterKey
        || process.env.ENCRYPTION_KEY
        || process.env.TELEGRAM_BOT_TOKEN
        || 'default-insecure-key';

    if (key === 'default-insecure-key') {
        console.warn('[security] WARNING: Using default insecure encryption key. Set ENCRYPTION_KEY env var for production.');
    }

    manager = new SecretsManager(key);
}

/**
 * Get the initialised SecretsManager singleton.
 * Throws if initSecrets() has not been called.
 */
export function getSecretsManager(): SecretsManager {
    if (!manager) throw new Error('SecretsManager not initialized. Call initSecrets() first.');
    return manager;
}

/**
 * Check whether the SecretsManager has been initialized.
 */
export function isSecretsInitialized(): boolean {
    return manager !== null;
}
