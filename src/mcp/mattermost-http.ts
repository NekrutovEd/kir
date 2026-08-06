// ---------------------------------------------------------------------------
// Mattermost MCP как отдельный долгоживущий процесс (streamable HTTP).
//
// Зачем: в stdio-режиме CLI поднимает сервер заново на каждый ход, и модель
// ловит «No such tool available» — старт MCP по умолчанию неблокирующий, так
// что инструменты могут не успеть зарегистрироваться к сборке промпта. Плюс
// каждый такой старт = новый логин с новым TOTP-кодом.
//
// Здесь сервер живёт постоянно: логин происходит один раз (токен
// кэшируется внутри mattermost-mcp), а KIR подключается по HTTP за миллисекунды.
//
// Запуск: node dist/mcp/mattermost-http.js  (или docker compose --profile mcp)
// Порт: MM_MCP_PORT (по умолчанию 9100).
// ---------------------------------------------------------------------------

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
// Регистраторы берём из того же пакета, что и в stdio-режиме, — набор
// инструментов и их поведение остаются ровно теми же.
import { registerChannelTools } from 'mattermost-mcp/dist/tools/channels.js';
import { registerMessageTools } from 'mattermost-mcp/dist/tools/messages.js';
import { registerUserTools } from 'mattermost-mcp/dist/tools/users.js';
import { registerDirectTools } from 'mattermost-mcp/dist/tools/direct.js';
import { registerMiscTools } from 'mattermost-mcp/dist/tools/misc.js';

const PORT = parseInt(process.env.MM_MCP_PORT || '9100', 10);
const HOST = process.env.MM_MCP_HOST || '127.0.0.1';

// Токен доступа. Привязки к 127.0.0.1 недостаточно: при network_mode: host это
// loopback самой машины, а не контейнера, — его видит каждый процесс на хосте,
// включая соседние проекты. Без токена любой из них читает всю переписку
// владельца и пишет от его имени, потому что сервер логинится сам.
const AUTH_TOKEN = process.env.MM_MCP_TOKEN || '';

function isAuthorized(req: IncomingMessage): boolean {
    if (!AUTH_TOKEN) return true; // токен не задан — режим совместимости
    const header = req.headers.authorization ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (provided.length !== AUTH_TOKEN.length) return false;
    // Сравнение постоянного времени: длина уже совпала, разряды сверяем без
    // раннего выхода, чтобы по времени ответа нельзя было подобрать токен.
    let diff = 0;
    for (let i = 0; i < AUTH_TOKEN.length; i++) {
        diff |= AUTH_TOKEN.charCodeAt(i) ^ provided.charCodeAt(i);
    }
    return diff === 0;
}

function buildServer(): McpServer {
    const server = new McpServer({ name: 'mattermost', version: '1.0.0' });
    registerChannelTools(server);
    registerMessageTools(server);
    registerUserTools(server);
    registerDirectTools(server);
    registerMiscTools(server);
    return server;
}

/** Прочитать тело запроса как JSON (транспорту нужно уже разобранное). */
async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return undefined;
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        return undefined;
    }
}

const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
        if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok' }));
            return;
        }

        if (!isAuthorized(req)) {
            // eslint-disable-next-line no-console
            console.warn('[mattermost-mcp-http] unauthorized request rejected');
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32001, message: 'Unauthorized' },
                id: null,
            }));
            return;
        }

        // Stateless-режим: на каждый запрос свой сервер и транспорт, состояние
        // между вызовами не нужно — токен Mattermost кэшируется на уровне модуля
        // и переживает запросы, ради чего всё и затевалось.
        const server = buildServer();
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });

        res.on('close', () => {
            void transport.close();
            void server.close();
        });

        try {
            await server.connect(transport);
            const body = await readJson(req);
            await transport.handleRequest(req, res, body);
        } catch (err) {
            // eslint-disable-next-line no-console
            console.error('[mattermost-mcp-http] request failed:', err);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    error: { code: -32603, message: 'Internal server error' },
                    id: null,
                }));
            }
        }
    })();
});

http.listen(PORT, HOST, () => {
    // eslint-disable-next-line no-console
    console.log(`[mattermost-mcp-http] listening on http://${HOST}:${PORT}/mcp`);
});
