// ---------------------------------------------------------------------------
// Regex Memory Extractor — извлечение типизированных воспоминаний из текста.
//
// Адаптация MemPalace general_extractor для русского + английского языков.
// Чистые regex-эвристики, без LLM.
//
// IMPORTANT: JavaScript \b does NOT work with Cyrillic characters.
// All Cyrillic patterns use explicit boundary: (?:^|\s|[.,!?])...\s|[.,!?]|$)
// ---------------------------------------------------------------------------

import { getMemoryDb } from './index.js';
import { initKnowledgeGraph, addTriple } from './knowledge-graph.js';
import { logger } from '../logger.js';
import { localDate } from '../time.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MemoryType = 'decision' | 'preference' | 'milestone' | 'problem' | 'emotional';

export interface ExtractedMemory {
    type: MemoryType;
    content: string;
    confidence: number;
    pattern: string;
}

export interface Message {
    role: 'user' | 'assistant';
    content: string;
}

// ---------------------------------------------------------------------------
// Cyrillic-safe boundary helpers
// ---------------------------------------------------------------------------

/**
 * Build a regex that matches a Cyrillic word/phrase with Unicode-aware boundaries.
 * JS \b treats Cyrillic as non-word chars, so we use negative lookaround
 * to assert no adjacent word character (Cyrillic, Latin, digit, or underscore).
 */
function cyrBound(word: string, flags = 'i'): RegExp {
    const before = '(?<![а-яёА-ЯЁa-zA-Z0-9_])';
    const after = '(?![а-яёА-ЯЁa-zA-Z0-9_])';
    return new RegExp(`${before}${word}${after}`, flags);
}

// ---------------------------------------------------------------------------
// Pattern definitions — Russian + English
// ---------------------------------------------------------------------------

const PATTERNS: Record<MemoryType, RegExp[]> = {
    decision: [
        // Russian (Cyrillic-safe boundaries)
        cyrBound('решили'),
        cyrBound('будем использовать'),
        cyrBound('выбрали'),
        cyrBound('решил[аио]?'),
        cyrBound('выбрал[аио]?'),
        cyrBound('остановились на'),
        cyrBound('перешли на'),
        cyrBound('вместо'),
        cyrBound('потому что'),
        cyrBound('поэтому'),
        cyrBound('стратегия'),
        cyrBound('подход'),
        cyrBound('архитектура'),
        // English
        /\bdecided\b/i,
        /\blet'?s use\b/i,
        /\bwe (should|chose|went with|picked)\b/i,
        /\binstead of\b/i,
        /\brather than\b/i,
        /\bbecause\b/i,
        /\btrade-?off\b/i,
        /\bapproach\b/i,
        /\bstrategy\b/i,
    ],

    preference: [
        // Russian
        cyrBound('предпочитаю'),
        cyrBound('всегда делай'),
        cyrBound('никогда не'),
        cyrBound('мне нравится когда'),
        cyrBound('не люблю когда'),
        cyrBound('лучше (?:всего|так)'),
        cyrBound('всегда использу[йю]'),
        cyrBound('никогда не использу[йю]'),
        cyrBound('моё правило'),
        // English
        /\bi prefer\b/i,
        /\balways use\b/i,
        /\bnever use\b/i,
        /\bdon'?t (ever )?use\b/i,
        /\bi like (to|when|how)\b/i,
        /\bi hate (when|how)\b/i,
        /\bplease (always|never)\b/i,
        /\bmy (rule|preference|style) is\b/i,
        /\bwe (always|never)\b/i,
    ],

    milestone: [
        // Russian
        cyrBound('заработало'),
        cyrBound('починил[аио]?'),
        cyrBound('готово'),
        cyrBound('наконец[\\-\\s]то'),
        cyrBound('прорыв'),
        cyrBound('разобрался'),
        cyrBound('сделал[аио]?'),
        cyrBound('запустил[аио]?'),
        cyrBound('выпустил[аио]?'),
        cyrBound('реализовал[аио]?'),
        cyrBound('первый раз'),
        cyrBound('оказывается'),
        // English
        /\bit works\b/i,
        /\bfixed\b/i,
        /\bshipped\b/i,
        /\bgot it working\b/i,
        /\bbreakthrough\b/i,
        /\bfigured (it )?out\b/i,
        /\bfinally\b/i,
        /\bfirst time\b/i,
        /\bimplemented\b/i,
        /\bdeployed\b/i,
        /\blaunched\b/i,
        /\bsolved\b/i,
    ],

    problem: [
        // Russian
        cyrBound('баг'),
        cyrBound('не работает'),
        cyrBound('ошибка'),
        cyrBound('сломал(?:ось|ся|ась)?'),
        cyrBound('крашится'),
        cyrBound('падает'),
        cyrBound('проблема'),
        cyrBound('причина (?:в|была)'),
        cyrBound('воркэраунд'),
        cyrBound('обходное решение'),
        cyrBound('не могу'),
        // English
        /\bbug\b/i,
        /\bdoesn'?t work\b/i,
        /\berror\b/i,
        /\bcrash(?:ed|es|ing)?\b/i,
        /\bbroken\b/i,
        /\bfail(?:ed|s|ing)?\b/i,
        /\broot cause\b/i,
        /\bworkaround\b/i,
        /\bthe (problem|issue|bug) (is|was)\b/i,
    ],

    emotional: [
        // Russian (be conservative)
        cyrBound('бесит'),
        cyrBound('круто'),
        cyrBound('нравится'),
        cyrBound('рад'),
        cyrBound('злюсь'),
        cyrBound('боюсь'),
        cyrBound('горжусь'),
        cyrBound('устал'),
        cyrBound('счастлив'),
        cyrBound('грустно'),
        cyrBound('обидно'),
        cyrBound('восхищён'),
        cyrBound('кайф'),
        // English
        /\blove\b/i,
        /\bhate\b/i,
        /\bproud\b/i,
        /\bscared\b/i,
        /\bhappy\b/i,
        /\bsad\b/i,
        /\bangry\b/i,
        /\bamazing\b/i,
        /\bfrustrat(?:ed|ing)\b/i,
        /\bi feel\b/i,
    ],
};

// ---------------------------------------------------------------------------
// Sentence splitting
// ---------------------------------------------------------------------------

/**
 * Split text into sentences. Handles Russian and English punctuation.
 */
function splitSentences(text: string): string[] {
    // Split on sentence-ending punctuation followed by space or end-of-string
    const raw = text.split(/(?<=[.!?…])\s+|(?<=\n)\s*/);
    return raw
        .map(s => s.trim())
        .filter(s => s.length > 5); // filter out very short fragments (allow short milestones like "Fixed." / "Готово.")
}

// ---------------------------------------------------------------------------
// Core extraction
// ---------------------------------------------------------------------------

/**
 * Scan text against all pattern lists, return matches with type, content,
 * confidence score, and matched pattern name.
 *
 * Confidence = (number of pattern hits in the sentence) / 5, capped at 1.0.
 * Matches below 0.3 confidence are filtered out.
 */
export function extractMemories(text: string): ExtractedMemory[] {
    const sentences = splitSentences(text);
    const results: ExtractedMemory[] = [];

    for (const sentence of sentences) {
        let bestType: MemoryType | null = null;
        let bestHits = 0;
        let bestPattern = '';

        for (const [type, patterns] of Object.entries(PATTERNS) as [MemoryType, RegExp[]][]) {
            let hits = 0;
            let firstMatch = '';
            for (const pattern of patterns) {
                if (pattern.test(sentence)) {
                    hits++;
                    if (!firstMatch) firstMatch = pattern.source;
                }
            }
            if (hits > bestHits) {
                bestHits = hits;
                bestType = type;
                bestPattern = firstMatch;
            }
        }

        if (!bestType || bestHits === 0) continue;

        const confidence = Math.min(1.0, bestHits / 5);
        if (confidence < 0.3) continue;

        results.push({
            type: bestType,
            content: sentence,
            confidence,
            pattern: bestPattern,
        });
    }

    return results;
}

// ---------------------------------------------------------------------------
// Category label mapping (Russian, for saveMemory)
// ---------------------------------------------------------------------------

const CATEGORY_LABELS: Record<MemoryType, string> = {
    decision: 'Решение',
    preference: 'Предпочтение',
    milestone: 'Достижение',
    problem: 'Проблема',
    emotional: 'Эмоция',
};

// ---------------------------------------------------------------------------
// Integration: auto-extract and save
// ---------------------------------------------------------------------------

/**
 * Takes recent messages from a session, runs extractMemories on user messages,
 * and saves to Knowledge Graph as typed triples (user → type → content).
 */
export function autoExtractAndSave(messages: Message[]): void {
    const userMessages = messages.filter(m => m.role === 'user');
    if (userMessages.length === 0) return;

    const memDb = getMemoryDb();
    if (!memDb) return;

    const fullText = userMessages.map(m => m.content).join('\n\n').slice(0, 4000);
    const extracted = extractMemories(fullText);

    if (extracted.length === 0) return;

    logger.info('memory', 'auto_extract', {
        messageCount: userMessages.length,
        extractedCount: extracted.length,
        types: extracted.map(e => e.type),
    });

    initKnowledgeGraph(memDb);

    const today = localDate();
    for (const memory of extracted) {
        try {
            addTriple(memDb, 'user', memory.type, memory.content.slice(0, 500), {
                validFrom: today,
                confidence: memory.confidence,
                source: 'auto_extract',
            });
        } catch (err) {
            logger.error('memory', 'kg_extract_error', { error: String(err), type: memory.type });
        }
    }
}
