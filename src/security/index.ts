export { SecretsManager } from './secrets.js';

import { SecretsManager } from './secrets.js';
import { logger } from '../logger.js';

let manager: SecretsManager | null = null;

/**
 * Initialise the SecretsManager singleton.
 * Uses the provided key, falling back to env vars, then the Telegram bot token.
 */
export function initSecrets(masterKey?: string): void {
    // Фолбэков на бот-токен и на общеизвестный литерал больше нет: ключ,
    // который знает каждый читатель исходников, шифрованием не является,
    // а вывод ключа из бот-токена связывает две разные тайны в одну.
    const key = masterKey || process.env.ENCRYPTION_KEY;

    if (!key) {
        manager = null;
        logger.warn('security', 'secrets_disabled', {
            reason: 'ENCRYPTION_KEY не задан — хранилище секретов выключено',
        });
        return;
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
