import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getDb } from '../db/index.js';
import { logger } from '../logger.js';

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SALT_LENGTH = 16;

const SALT_FILE = join(process.cwd(), 'data', '.encryption-salt');

export class SecretsManager {
    private key: Buffer;

    constructor(masterPassword: string) {
        const salt = this.loadOrCreateSalt();
        this.key = scryptSync(masterPassword, salt, KEY_LENGTH);
    }

    /**
     * Encrypt plaintext using AES-256-GCM.
     * Returns a base64 string containing: iv (12 bytes) + authTag (16 bytes) + ciphertext.
     */
    encrypt(plaintext: string): string {
        const iv = randomBytes(IV_LENGTH);
        const cipher = createCipheriv(ALGORITHM, this.key, iv);

        const encrypted = Buffer.concat([
            cipher.update(plaintext, 'utf8'),
            cipher.final(),
        ]);
        const tag = cipher.getAuthTag();

        // Pack: iv + tag + ciphertext
        const packed = Buffer.concat([iv, tag, encrypted]);
        return packed.toString('base64');
    }

    /**
     * Decrypt a base64 string produced by encrypt() back to plaintext.
     */
    decrypt(encrypted: string): string {
        const packed = Buffer.from(encrypted, 'base64');

        const iv = packed.subarray(0, IV_LENGTH);
        const tag = packed.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
        const ciphertext = packed.subarray(IV_LENGTH + TAG_LENGTH);

        const decipher = createDecipheriv(ALGORITHM, this.key, iv);
        decipher.setAuthTag(tag);

        const decrypted = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final(),
        ]);
        return decrypted.toString('utf8');
    }

    /**
     * Store an encrypted secret in the user_secrets table.
     * Uses DELETE + INSERT for upsert semantics.
     */
    storeSecret(userId: string, service: string, tokenType: string, value: string, scope?: string): void {
        const db = getDb();
        const encrypted = this.encrypt(value);

        db.run(
            `DELETE FROM user_secrets WHERE user_id = ? AND service = ? AND token_type = ?`,
            userId,
            service,
            tokenType,
        );
        db.run(
            `INSERT INTO user_secrets (user_id, service, token_type, value, scope)
             VALUES (?, ?, ?, ?, ?)`,
            userId,
            service,
            tokenType,
            encrypted,
            scope ?? null,
        );
    }

    /**
     * Load and decrypt a secret from the user_secrets table.
     * Returns null if not found.
     */
    getSecret(userId: string, service: string, tokenType: string): string | null {
        const db = getDb();
        const row = db.get<{ value: string }>(
            `SELECT value FROM user_secrets
             WHERE user_id = ? AND service = ? AND token_type = ?
             ORDER BY created_at DESC LIMIT 1`,
            userId,
            service,
            tokenType,
        );

        if (!row) return null;

        try {
            return this.decrypt(row.value);
        } catch {
            // Value might be stored in plaintext (pre-encryption migration)
            logger.warn('secrets', 'decrypt_failed_trying_plaintext', { userId, service, tokenType });
            return row.value;
        }
    }

    /**
     * Delete a secret from the user_secrets table.
     */
    deleteSecret(userId: string, service: string, tokenType: string): void {
        const db = getDb();
        db.run(
            `DELETE FROM user_secrets WHERE user_id = ? AND service = ? AND token_type = ?`,
            userId,
            service,
            tokenType,
        );
    }

    /**
     * Load existing salt from file, or create a new random salt and persist it.
     */
    private loadOrCreateSalt(): Buffer {
        if (existsSync(SALT_FILE)) {
            return readFileSync(SALT_FILE);
        }

        mkdirSync(dirname(SALT_FILE), { recursive: true });
        const salt = randomBytes(SALT_LENGTH);
        writeFileSync(SALT_FILE, salt);
        return salt;
    }
}
