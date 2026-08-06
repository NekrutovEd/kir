import Fastify, { type FastifyInstance } from 'fastify';
import { logger } from '../logger.js';

const startTime = Date.now();

let server: FastifyInstance | null = null;

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

export async function startServer(port: number): Promise<void> {
    server = Fastify({ logger: false });

    // ── GET /health ────────────────────────────────────────────
    server.get('/health', async (_req, reply) => {
        const uptimeSeconds = Math.floor((Date.now() - startTime) / 1000);
        return reply.send({
            status: 'healthy',
            uptime_seconds: uptimeSeconds,
            timestamp: new Date().toISOString(),
        });
    });

    // ── Start listening ────────────────────────────────────────
    await server.listen({ port, host: '127.0.0.1' });
    logger.info('server', 'started', { port });
}

export async function stopServer(): Promise<void> {
    if (server) {
        await server.close();
        logger.info('server', 'stopped');
        server = null;
    }
}
