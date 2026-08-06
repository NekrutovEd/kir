// ---------------------------------------------------------------------------
// Mattermost authentication: session login with password + TOTP.
// Mirrors the auth flow of the mattermost-mcp server so the WebSocket listener
// and the MCP tools share the same credentials from env.
// ---------------------------------------------------------------------------

import crypto from 'crypto';

export interface MattermostAuthConfig {
    url: string;
    username?: string;
    password?: string;
    totpSecret?: string;
    /** Personal Access Token — if set, no login round-trip is needed. */
    token?: string;
}

function base32Decode(encoded: string): Buffer {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const char of encoded.toUpperCase()) {
        const val = alphabet.indexOf(char);
        if (val === -1) continue;
        bits += val.toString(2).padStart(5, '0');
    }
    const bytes: number[] = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) {
        bytes.push(parseInt(bits.substring(i, i + 8), 2));
    }
    return Buffer.from(bytes);
}

export function generateTOTP(secret: string, period = 30, digits = 6): string {
    const key = base32Decode(secret);
    const counter = Math.floor(Date.now() / 1000 / period);
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(BigInt(counter));
    const hmac = crypto.createHmac('sha1', key).update(buffer).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % Math.pow(10, digits);
    return code.toString().padStart(digits, '0');
}

export interface MattermostSession {
    token: string;
    userId: string;
    username: string;
}

/**
 * Log in and resolve own identity. With a PAT the login round-trip is skipped
 * but /users/me is still called to resolve the user id for mention matching.
 */
export async function mattermostLogin(cfg: MattermostAuthConfig): Promise<MattermostSession> {
    let token = cfg.token;

    if (!token) {
        if (!cfg.username || !cfg.password) {
            throw new Error('Mattermost auth requires MM_TOKEN or MM_USERNAME + MM_PASSWORD');
        }
        const body: Record<string, string> = {
            login_id: cfg.username,
            password: cfg.password,
        };
        if (cfg.totpSecret) {
            body.token = generateTOTP(cfg.totpSecret);
        }
        const resp = await fetch(`${cfg.url}/api/v4/users/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!resp.ok) {
            throw new Error(`Mattermost login failed: ${resp.status} ${await resp.text()}`);
        }
        const headerToken = resp.headers.get('Token');
        if (!headerToken) throw new Error('Mattermost login: no Token header in response');
        token = headerToken;
    }

    const meResp = await fetch(`${cfg.url}/api/v4/users/me`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!meResp.ok) {
        throw new Error(`Mattermost /users/me failed: ${meResp.status} ${await meResp.text()}`);
    }
    const me = (await meResp.json()) as { id: string; username: string };
    return { token, userId: me.id, username: me.username };
}
