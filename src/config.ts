import 'dotenv/config';

export interface Config {
    telegram: {
        botToken: string;
        allowedUserId: string;
    };
    /** Anthropic API — used only by the legacy 'api' transport (fallback). */
    anthropic: {
        apiKey: string;
        model: string;
    };
    /** LLM transport selection and Claude Code CLI settings. */
    llm: {
        /** 'cli' — Claude Agent SDK (subscription). 'api' — Anthropic API (fallback). */
        transport: 'cli' | 'api';
        /** Model passed to the CLI transport (CLAUDE_MODEL). */
        claudeModel: string;
        /** OAuth token for the Claude Code CLI (CLAUDE_CODE_OAUTH_TOKEN). */
        oauthToken: string | undefined;
    };
    session: {
        /** Idle hours before a CLI session is rotated (SESSION_IDLE_HOURS). */
        idleHours: number;
    };
    server: {
        port: number;
    };
    paths: {
        db: string;
        memoryDb: string;
        workspace: string;
        logs: string;
    };
    /** Speech-to-text for Telegram voice messages. */
    stt: {
        /** 'groq' — Groq whisper API. 'none' — voice messages are rejected. */
        provider: 'groq' | 'none';
        groqApiKey: string | undefined;
        /** Internal daily caps, kept well under Groq's free tier (2000 req/day). */
        dailyRequestLimit: number;
        dailySecondsLimit: number;
        /** Voice messages longer than this are rejected without transcription. */
        maxDurationSec: number;
    };
    /** Timezone for calendar-day session rotation and date facts. */
    timezone: string;
    encryptionKey: string | undefined;
    /**
     * Mattermost  integration — только для инстансов, у которых заданы
     * MM_* переменные. У остальных секция выключена.
     */
    mattermost: {
        enabled: boolean;
        url: string;
        username: string | undefined;
        password: string | undefined;
        totpSecret: string | undefined;
        token: string | undefined;
        /** Будить агента на упоминания/ЛС через WebSocket (MM_WATCH_MENTIONS=1). */
        watchMentions: boolean;
    };
}

export type SttConfig = Config['stt'];

function requireEnv(name: string): string {
    const val = process.env[name];
    if (!val) throw new Error(`Missing required env: ${name}`);
    return val;
}

export function loadConfig(): Config {
    const transport = (process.env.LLM_TRANSPORT === 'api' ? 'api' : 'cli') as 'cli' | 'api';
    const groqApiKey = process.env.GROQ_API_KEY || undefined;
    return {
        telegram: {
            botToken: requireEnv('TELEGRAM_BOT_TOKEN'),
            allowedUserId: requireEnv('TELEGRAM_ALLOWED_USER_ID'),
        },
        anthropic: {
            // Optional — the 'api' transport requires it, 'cli' does not.
            apiKey: process.env.ANTHROPIC_API_KEY || '',
            model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
        },
        llm: {
            transport,
            claudeModel: process.env.CLAUDE_MODEL || 'opus',
            oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined,
        },
        session: {
            idleHours: parseInt(process.env.SESSION_IDLE_HOURS || '6', 10),
        },
        server: {
            port: parseInt(process.env.SERVER_PORT || '3002', 10),
        },
        paths: {
            db: process.env.DB_PATH || './data/kir.db',
            memoryDb: process.env.MEMORY_DB_PATH || './data/memory.db',
            workspace: process.env.WORKSPACE_PATH || './workspace',
            logs: process.env.LOGS_PATH || './data/logs',
        },
        stt: {
            provider: process.env.STT_PROVIDER === 'none' ? 'none' : (groqApiKey ? 'groq' : 'none'),
            groqApiKey,
            dailyRequestLimit: parseInt(process.env.STT_DAILY_REQUEST_LIMIT || '200', 10),
            dailySecondsLimit: parseInt(process.env.STT_DAILY_SECONDS_LIMIT || '7200', 10),
            maxDurationSec: parseInt(process.env.STT_MAX_DURATION_SEC || '600', 10),
        },
        timezone: process.env.TZ || 'Europe/Moscow',
        encryptionKey: process.env.ENCRYPTION_KEY || undefined,
        mattermost: {
            enabled: !!(process.env.MM_URL
                && (process.env.MM_TOKEN || (process.env.MM_USERNAME && process.env.MM_PASSWORD))),
            url: (process.env.MM_URL || '').replace(/\/+$/, ''),
            username: process.env.MM_USERNAME || undefined,
            password: process.env.MM_PASSWORD || undefined,
            totpSecret: process.env.MM_TOTP_SECRET || undefined,
            token: process.env.MM_TOKEN || undefined,
            watchMentions: process.env.MM_WATCH_MENTIONS !== '0',
        },
    };
}
