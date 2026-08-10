import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative, extname } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { chat } from '../llm/client.js';
import { logger } from '../logger.js';
import type { MemorySearchConfig, ScoredChunk } from './types.js';
import { DEFAULT_MEMORY_CONFIG } from './types.js';
import { applyTemporalDecay } from './temporal-decay.js';
import { hybridSearch } from './hybrid-search.js';
import { formatWithCitations } from './citations.js';
import { localDate, localDateTime, localTime } from '../time.js';

// Re-export types and defaults for consumers
export type { MemorySearchConfig, ScoredChunk } from './types.js';
export { DEFAULT_MEMORY_CONFIG } from './types.js';

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let workspacePath = './workspace';
let memoryDbPath = './data/memory.db';
let db: Database.Database | null = null;
let memoryConfig: MemorySearchConfig = DEFAULT_MEMORY_CONFIG;

// Prepared statements (cached after init)
let stmtInsertChunk: Database.Statement | null = null;
let stmtDeleteChunks: Database.Statement | null = null;
let stmtUpsertFile: Database.Statement | null = null;
let stmtGetFile: Database.Statement | null = null;
let stmtSearch: Database.Statement | null = null;
let stmtInsertMeta: Database.Statement | null = null;
let stmtDeleteMeta: Database.Statement | null = null;

// Semantic deduplication threshold (BM25 normalized score).
// Tuned down from 0.8 — FTS5 BM25 normalized scores are low in practice,
// so 0.8 was too aggressive and let near-duplicates through.
const DEDUP_SCORE_THRESHOLD = 0.6;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function memoryDir(): string {
    return join(workspacePath, 'memory');
}

function memoryFilePath(): string {
    return join(memoryDir(), 'MEMORY.md');
}

// Дни и часы в памяти — местные. По UTC заметка, написанная в 01:30 ночи по
// Москве, попадала во вчерашний файл и получала заголовок «22:30».
function todayDateStr(): string {
    return localDate();
}

function nowTimestamp(): string {
    return localDateTime();
}

function sha256(content: string): string {
    return createHash('sha256').update(content, 'utf-8').digest('hex');
}

// ---------------------------------------------------------------------------
// Chunking algorithm
// ---------------------------------------------------------------------------

/**
 * Split text into chunks of approximately `chunkSize` characters with
 * `overlap` characters of overlap between consecutive chunks.
 *
 * Strategy:
 *  1. Split by paragraphs (double newline).
 *  2. Accumulate paragraphs into a chunk until it exceeds chunkSize.
 *  3. If a single paragraph exceeds chunkSize, split at sentence boundaries.
 *  4. Apply overlap by carrying trailing characters into the next chunk.
 */
function chunkText(text: string, chunkSize?: number, overlap?: number): string[] {
    const size = chunkSize ?? memoryConfig.chunking.tokens;
    const lap = overlap ?? memoryConfig.chunking.overlap;

    if (!text || text.trim().length === 0) return [];

    const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim().length > 0);
    const chunks: string[] = [];
    let current = '';

    for (const para of paragraphs) {
        const trimmed = para.trim();

        if (trimmed.length > size) {
            // Flush current buffer first
            if (current.trim().length > 0) {
                chunks.push(current.trim());
                current = current.slice(Math.max(0, current.length - lap));
            }

            // Split large paragraph at sentence boundaries
            const sentences = trimmed.match(/[^.!?]+[.!?]+\s*|[^.!?]+$/g) || [trimmed];
            let sentBuf = '';
            for (const sent of sentences) {
                if ((sentBuf + sent).length > size && sentBuf.length > 0) {
                    chunks.push(sentBuf.trim());
                    sentBuf = sentBuf.slice(Math.max(0, sentBuf.length - lap)) + sent;
                } else {
                    sentBuf += sent;
                }
            }
            if (sentBuf.trim().length > 0) {
                current = sentBuf;
            }
        } else if ((current + '\n\n' + trimmed).length > size && current.trim().length > 0) {
            chunks.push(current.trim());
            // Overlap: carry tail of previous chunk
            const tail = current.slice(Math.max(0, current.length - lap));
            current = tail + '\n\n' + trimmed;
        } else {
            current = current.length > 0 ? current + '\n\n' + trimmed : trimmed;
        }
    }

    if (current.trim().length > 0) {
        chunks.push(current.trim());
    }

    return chunks;
}

// ---------------------------------------------------------------------------
// Database setup
// ---------------------------------------------------------------------------

function ensureDb(): Database.Database {
    if (!db) throw new Error('Memory system not initialized. Call initMemory() first.');
    return db;
}

const SCHEMA_VERSION = 2;

function createSchema(database: Database.Database): void {
    // Migration tracking table
    database.exec(`
        CREATE TABLE IF NOT EXISTS memory_schema_version (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            version INTEGER NOT NULL DEFAULT 1
        );
    `);

    const row = database.prepare('SELECT version FROM memory_schema_version WHERE id = 1').get() as { version: number } | undefined;
    const currentVersion = row?.version ?? 0;

    if (currentVersion < SCHEMA_VERSION) {
        // Drop old FTS5 table (FTS5 doesn't support ALTER TABLE)
        database.exec(`DROP TABLE IF EXISTS memory_chunks`);
        database.exec(`DROP TABLE IF EXISTS memory_files`);
    }

    database.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks USING fts5(
            source_file, chunk_text, chunk_index,
            wing UNINDEXED, room UNINDEXED,
            tokenize='unicode61'
        );
    `);

    database.exec(`
        CREATE TABLE IF NOT EXISTS memory_files (
            path TEXT PRIMARY KEY,
            last_modified TEXT,
            content_hash TEXT
        );
    `);

    database.exec(`
        CREATE TABLE IF NOT EXISTS memory_meta (
            chunk_rowid INTEGER PRIMARY KEY,
            wing TEXT,
            room TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
    `);

    // Upsert schema version
    database.exec(`INSERT OR REPLACE INTO memory_schema_version (id, version) VALUES (1, ${SCHEMA_VERSION})`);
}

function prepareStatements(database: Database.Database): void {
    stmtInsertChunk = database.prepare(
        `INSERT INTO memory_chunks (source_file, chunk_text, chunk_index, wing, room) VALUES (?, ?, ?, ?, ?)`
    );
    stmtDeleteChunks = database.prepare(
        `DELETE FROM memory_chunks WHERE source_file = ?`
    );
    stmtUpsertFile = database.prepare(
        `INSERT OR REPLACE INTO memory_files (path, last_modified, content_hash) VALUES (?, ?, ?)`
    );
    stmtGetFile = database.prepare(
        `SELECT content_hash FROM memory_files WHERE path = ?`
    );
    stmtSearch = database.prepare(
        `SELECT source_file, chunk_text, chunk_index, rank FROM memory_chunks WHERE memory_chunks MATCH ? ORDER BY rank LIMIT ?`
    );
    stmtInsertMeta = database.prepare(
        `INSERT OR REPLACE INTO memory_meta (chunk_rowid, wing, room) VALUES (?, ?, ?)`
    );
    stmtDeleteMeta = database.prepare(
        `DELETE FROM memory_meta WHERE chunk_rowid IN (SELECT rowid FROM memory_chunks WHERE source_file = ?)`
    );
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

/**
 * Recursively find all .md files under a directory.
 */
function findMarkdownFiles(dir: string): string[] {
    const results: string[] = [];
    if (!existsSync(dir)) return results;

    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...findMarkdownFiles(fullPath));
        } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
            results.push(fullPath);
        }
    }
    return results;
}

// ---------------------------------------------------------------------------
// FTS5 query sanitization
// ---------------------------------------------------------------------------

/**
 * Sanitize a query string for FTS5 MATCH.
 * Removes special FTS5 operators and wraps each word as a prefix match.
 */
function sanitizeFtsQuery(query: string): string {
    // Remove FTS5 special characters that could break the query
    const cleaned = query
        .replace(/[*"(){}[\]:^~!@#$%&\\]/g, ' ')
        .replace(/\b(AND|OR|NOT|NEAR)\b/gi, '')
        .trim();

    if (!cleaned) return '';

    // Split into words, wrap each as a prefix-match term, join with OR
    const terms = cleaned
        .split(/\s+/)
        .filter(w => w.length > 0)
        .map(w => `"${w}"`)
        .join(' OR ');

    return terms;
}

/**
 * Get a relative path from the workspace for display, or fall back to the
 * full path if it's not under the workspace.
 */
function safeRelativePath(filePath: string): string {
    try {
        const rel = relative(workspacePath, filePath);
        if (rel.startsWith('..')) return filePath;
        return rel;
    } catch {
        return filePath;
    }
}

// ---------------------------------------------------------------------------
// Semantic deduplication via FTS5
// ---------------------------------------------------------------------------

export interface DuplicateCheckResult {
    isDuplicate: boolean;
    existingChunk?: string;
    score: number;
}

/**
 * Check if semantically similar content already exists in memory.
 * Extracts key phrases from content, runs FTS5 search, and checks
 * if the top result's normalized BM25 score exceeds the threshold.
 */
function checkDuplicate(content: string): DuplicateCheckResult {
    if (!db || !stmtSearch) {
        return { isDuplicate: false, score: 0 };
    }

    // Extract key phrases: take first ~200 chars, split into words, filter short ones
    const words = content.trim().slice(0, 200)
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length > 2);

    if (words.length === 0) {
        return { isDuplicate: false, score: 0 };
    }

    // Build FTS5 query from key phrases (top 8 words by length — more distinctive)
    const keyPhrases = words
        .sort((a, b) => b.length - a.length)
        .slice(0, 8);

    const ftsQuery = keyPhrases.map(w => `"${w.replace(/"/g, '')}"`).join(' OR ');

    try {
        const rows = stmtSearch.all(ftsQuery, 1) as Array<{
            source_file: string;
            chunk_text: string;
            chunk_index: string;
            rank: number;
        }>;

        if (rows.length === 0) {
            return { isDuplicate: false, score: 0 };
        }

        const topRow = rows[0];
        // Normalize BM25 rank (rank is negative in FTS5, lower = better match)
        const normalizedScore = 1 / (1 + Math.abs(topRow.rank));

        return {
            isDuplicate: normalizedScore > DEDUP_SCORE_THRESHOLD,
            existingChunk: topRow.chunk_text,
            score: normalizedScore,
        };
    } catch {
        return { isDuplicate: false, score: 0 };
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Get the underlying memory database instance (for use by knowledge-graph, tunnels, etc.).
 */
export function getMemoryDb(): Database.Database | null {
    return db;
}

/**
 * Get the current memory search configuration (module default).
 */
export function getMemoryConfig(): MemorySearchConfig {
    return memoryConfig;
}

/**
 * Initialize the memory system.
 *
 * Creates the workspace/memory/ directory if needed, creates MEMORY.md if it
 * doesn't exist, opens a SEPARATE SQLite database for the FTS5 memory index,
 * creates the schema, and indexes all existing markdown files.
 */
export function initMemory(wsPath: string, dbPath?: string): void {
    workspacePath = wsPath;
    if (dbPath) memoryDbPath = dbPath;

    // Ensure directories exist
    mkdirSync(memoryDir(), { recursive: true });
    mkdirSync(dirname(memoryDbPath), { recursive: true });

    // Create MEMORY.md if not exists
    if (!existsSync(memoryFilePath())) {
        writeFileSync(memoryFilePath(), '# KIR Memory\n\nPersistent memory for the assistant.\n', 'utf-8');
    }

    // Open the memory SQLite database (separate from main kir.db)
    db = new Database(memoryDbPath);
    db.pragma('journal_mode = WAL');

    // Create FTS5 schema
    createSchema(db);

    // Prepare cached statements
    prepareStatements(db);

    // Index all existing markdown files on startup
    reindexAll();

    logger.info('memory', 'init', { workspacePath, memoryDb: memoryDbPath });
}

/**
 * Search memory using FTS5 with BM25 ranking and temporal decay.
 * Backward-compatible signature: searchMemory(query, limit?)
 *
 * When hybrid search is enabled, uses LLM relevance scoring + MMR reranking.
 * Falls back to FTS5-only on error.
 */
export function searchMemory(query: string, limit?: number, wing?: string, room?: string): string {
    if (!query || query.trim().length === 0) {
        return 'No query provided. Please specify what to search for.';
    }

    try {
        const database = ensureDb();

        const sanitized = sanitizeFtsQuery(query);
        if (!sanitized || sanitized.trim().length === 0) {
            return `No memory entries matching "${query}".`;
        }

        const effectiveLimit = limit ?? memoryConfig.query.maxResults;

        // FTS5 MATCH query with BM25 ranking (rank is negative — lower is better)
        const rows = stmtSearch!.all(sanitized, effectiveLimit * 3) as Array<{
            source_file: string;
            chunk_text: string;
            chunk_index: string;
            rank: number;
        }>;

        if (rows.length === 0) {
            return `No memory entries matching "${query}".`;
        }

        // Filter by wing/room if specified — single query with rowid + rank + meta join
        let filteredRows = rows;
        if (wing || room) {
            const chunkRows = database.prepare(
                `SELECT mc.rowid, mc.source_file, mc.chunk_text, mc.chunk_index, rank,
                        mm.wing, mm.room
                 FROM memory_chunks mc
                 LEFT JOIN memory_meta mm ON mm.chunk_rowid = mc.rowid
                 WHERE memory_chunks MATCH ?
                 ORDER BY rank
                 LIMIT ?`
            ).all(sanitized, effectiveLimit * 3) as Array<{
                rowid: number;
                source_file: string;
                chunk_text: string;
                chunk_index: string;
                rank: number;
                wing: string | null;
                room: string | null;
            }>;

            filteredRows = chunkRows.filter(cr => {
                const wingMatch = !wing || cr.wing === wing;
                const roomMatch = !room || cr.room === room;
                return wingMatch && roomMatch;
            });

            if (filteredRows.length === 0) {
                return `No memory entries matching "${query}" in wing="${wing ?? '*'}", room="${room ?? '*'}".`;
            }
        }

        // Build scored chunks with temporal decay
        const scored: ScoredChunk[] = filteredRows.map(row => {
            const ftsScore = 1 / (1 + Math.abs(row.rank));
            const temporalFactor = memoryConfig.temporalDecay.enabled
                ? applyTemporalDecay(row.source_file, memoryConfig.temporalDecay.halfLifeDays)
                : 1;
            const combinedScore = ftsScore * temporalFactor;

            return {
                sourceFile: safeRelativePath(row.source_file),
                chunkText: row.chunk_text,
                chunkIndex: parseInt(row.chunk_index, 10) || 0,
                ftsScore,
                relevanceScore: 0,
                combinedScore,
                temporalFactor,
            };
        });

        // Sort by score descending
        scored.sort((a, b) => b.combinedScore - a.combinedScore);

        // Deduplicate: skip chunks with very similar text from the same file
        const seen = new Set<string>();
        const unique = scored.filter(row => {
            const key = row.sourceFile + '::' + row.chunkText.slice(0, 100);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        // Take top results
        const topResults = unique.slice(0, effectiveLimit);

        // Format with citations
        return formatWithCitations(topResults, memoryConfig.citations);
    } catch (err) {
        logger.error('memory', 'search_error', { error: String(err), query });
        return `Error searching memory: ${String(err)}`;
    }
}

/**
 * Structured FTS5 search — same ranking as searchMemory but returns rows
 * ({ sourceFile, chunkText }) instead of a formatted string. Used for hot-path
 * auto-injection where the caller filters by source and formats its own section.
 * Never throws — returns [] on any error.
 */
export function searchMemoryStructured(query: string, limit = 3): Array<{ sourceFile: string; chunkText: string }> {
    if (!query || query.trim().length === 0) return [];
    try {
        ensureDb();
        const sanitized = sanitizeFtsQuery(query);
        if (!sanitized || sanitized.trim().length === 0) return [];

        const rows = stmtSearch!.all(sanitized, limit * 3) as Array<{
            source_file: string;
            chunk_text: string;
            chunk_index: string;
            rank: number;
        }>;
        if (rows.length === 0) return [];

        const scored = rows.map(row => {
            const ftsScore = 1 / (1 + Math.abs(row.rank));
            const temporalFactor = memoryConfig.temporalDecay.enabled
                ? applyTemporalDecay(row.source_file, memoryConfig.temporalDecay.halfLifeDays)
                : 1;
            return {
                sourceFile: safeRelativePath(row.source_file),
                chunkText: row.chunk_text,
                combinedScore: ftsScore * temporalFactor,
            };
        });
        scored.sort((a, b) => b.combinedScore - a.combinedScore);

        const seen = new Set<string>();
        const unique = scored.filter(r => {
            const key = r.sourceFile + '::' + r.chunkText.slice(0, 100);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        return unique.slice(0, limit).map(r => ({ sourceFile: r.sourceFile, chunkText: r.chunkText }));
    } catch (err) {
        logger.error('memory', 'search_structured_error', { error: String(err), query });
        return [];
    }
}

/**
 * Semantic/hybrid search: retrieves FTS5 results, optionally scores with LLM,
 * applies MMR reranking for diversity. Falls back to raw FTS5 on error.
 */
export async function semanticSearch(query: string, limit?: number): Promise<string> {
    if (!query || query.trim().length === 0) {
        return 'No query provided. Please specify what to search for.';
    }

    const sanitized = sanitizeFtsQuery(query);
    if (!sanitized || sanitized.trim().length === 0) {
        return `No memory entries matching "${query}".`;
    }

    try {
        ensureDb();

        // Use hybrid search pipeline
        const effectiveConfig: MemorySearchConfig = {
            ...memoryConfig,
            query: {
                ...memoryConfig.query,
                maxResults: limit ?? memoryConfig.query.maxResults,
            },
        };

        const results = await hybridSearch(sanitized, effectiveConfig, stmtSearch!);

        if (results.length === 0) {
            return `No memory entries matching "${query}".`;
        }

        // Convert source paths to relative for display
        const displayResults = results.map(r => ({
            ...r,
            sourceFile: safeRelativePath(r.sourceFile),
        }));

        logger.info('memory', 'semantic_search', {
            query,
            resultCount: displayResults.length,
            hybrid: memoryConfig.hybrid.enabled,
            mmr: memoryConfig.mmr.enabled,
        });

        return formatWithCitations(displayResults, memoryConfig.citations);
    } catch (err) {
        // Fall back to synchronous search on error
        logger.error('memory', 'semantic_search_error', { error: String(err), query });
        return searchMemory(query, limit);
    }
}

/**
 * Save content to MEMORY.md with a timestamped header and optional category.
 * Triggers reindexing of MEMORY.md after save.
 * Skips duplicate content via SHA-256 hash check.
 */
export function saveMemory(content: string, category?: string, wing?: string, room?: string): void {
    if (!content || !content.trim()) return;

    // Semantic deduplication check via FTS5
    const dupCheck = checkDuplicate(content);
    if (dupCheck.isDuplicate) {
        logger.debug('memory', 'save_skipped_semantic_duplicate', {
            length: content.length,
            category,
            score: dupCheck.score,
            existingPreview: dupCheck.existingChunk?.slice(0, 80),
        });
        return;
    }

    const filePath = memoryFilePath();
    const ts = nowTimestamp();
    const headingParts = [category, wing && room ? `${wing}/${room}` : wing || room, ts].filter(Boolean);
    const heading = headingParts.join(' - ');
    const entry = `\n## ${heading}\n\n${content}\n`;

    try {
        appendFileSync(filePath, entry, 'utf-8');
        logger.info('memory', 'saved', { length: content.length, category, wing, room });

        // Reindex MEMORY.md and store wing/room metadata
        if (db) {
            // Track rowid count before reindex so we can tag all NEW chunks
            const beforeMax = (db.prepare('SELECT MAX(rowid) as id FROM memory_chunks').get() as { id: number | null })?.id ?? 0;

            reindexFile(filePath);

            if (wing || room) {
                const afterMax = (db.prepare('SELECT MAX(rowid) as id FROM memory_chunks').get() as { id: number | null })?.id ?? 0;
                // Tag every newly inserted chunk with wing/room metadata
                if (stmtInsertMeta) {
                    for (let rowid = beforeMax + 1; rowid <= afterMax; rowid++) {
                        stmtInsertMeta.run(rowid, wing ?? null, room ?? null);
                    }
                }
            }
        }
    } catch (err) {
        logger.error('memory', 'save_error', { error: String(err) });
    }
}

/**
 * Read a daily note for the given date (default: today).
 * Returns the file content or empty string if no note exists.
 */
export function getDailyNote(date?: string): string {
    const dateStr = date || todayDateStr();
    const filePath = join(memoryDir(), `${dateStr}.md`);

    if (!existsSync(filePath)) {
        return '';
    }

    try {
        return readFileSync(filePath, 'utf-8');
    } catch (err) {
        logger.error('memory', 'read_daily_error', { error: String(err), date: dateStr });
        return '';
    }
}

/**
 * Append content to a daily note. Creates the file if it doesn't exist.
 * Triggers reindexing after save.
 */
export function saveDailyNote(content: string, date?: string): void {
    const dateStr = date || todayDateStr();
    const filePath = join(memoryDir(), `${dateStr}.md`);

    const timestamp = localTime(); // HH:MM по местному времени
    const entry = existsSync(filePath)
        ? `\n### ${timestamp}\n\n${content}\n`
        : `# Daily Note — ${dateStr}\n\n### ${timestamp}\n\n${content}\n`;

    try {
        appendFileSync(filePath, entry, 'utf-8');
        logger.info('memory', 'daily_saved', { date: dateStr, length: content.length });

        // Reindex this daily note
        if (db) {
            reindexFile(filePath);
        }
    } catch (err) {
        logger.error('memory', 'save_daily_error', { error: String(err) });
    }
}

/**
 * Full reindex: scan the workspace for all .md files, hash their content,
 * skip unchanged files, chunk changed files and insert into FTS5.
 */
export function reindexAll(): void {
    const database = ensureDb();
    const mdFiles = findMarkdownFiles(workspacePath);

    let indexed = 0;
    let skipped = 0;

    const txn = database.transaction(() => {
        for (const filePath of mdFiles) {
            if (reindexFileSingle(filePath)) {
                indexed++;
            } else {
                skipped++;
            }
        }
    });

    txn();

    logger.info('memory', 'reindex_all', { total: mdFiles.length, indexed, skipped });
}

/**
 * Reindex a single file. Computes SHA256 hash, compares with stored hash,
 * skips if unchanged. Otherwise deletes old chunks, chunks the file, and
 * inserts new chunks into the FTS5 index.
 */
export function reindexFile(filePath: string): void {
    const database = ensureDb();
    const txn = database.transaction(() => {
        reindexFileSingle(filePath);
    });
    txn();
}

/**
 * Internal: reindex a single file (must be called within a transaction or
 * will auto-commit). Returns true if the file was reindexed, false if skipped.
 */
function reindexFileSingle(filePath: string): boolean {
    if (!existsSync(filePath)) return false;

    let content: string;
    try {
        content = readFileSync(filePath, 'utf-8');
    } catch {
        return false;
    }

    const hash = sha256(content);

    // Check if file is unchanged
    const existing = stmtGetFile!.get(filePath) as { content_hash: string } | undefined;
    if (existing && existing.content_hash === hash) {
        return false; // unchanged
    }

    // Delete old chunks and their metadata for this file
    stmtDeleteMeta!.run(filePath);
    stmtDeleteChunks!.run(filePath);

    // Chunk and insert (uses config-driven chunk size)
    const chunks = chunkText(content);
    for (let i = 0; i < chunks.length; i++) {
        stmtInsertChunk!.run(filePath, chunks[i], String(i), null, null);
    }

    // Update tracking
    let lastModified: string;
    try {
        lastModified = statSync(filePath).mtime.toISOString();
    } catch {
        lastModified = new Date().toISOString();
    }
    stmtUpsertFile!.run(filePath, lastModified, hash);

    return true;
}

/**
 * Close the memory database. Called during shutdown.
 */
export function closeMemory(): void {
    if (db) {
        db.close();
        db = null;
        stmtInsertChunk = null;
        stmtDeleteChunks = null;
        stmtUpsertFile = null;
        stmtGetFile = null;
        stmtSearch = null;
        stmtInsertMeta = null;
        stmtDeleteMeta = null;
        logger.info('memory', 'closed');
    }
}
