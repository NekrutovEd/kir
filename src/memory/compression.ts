// ---------------------------------------------------------------------------
// AAAK Compression — compressed symbolic memory language for KIR
// Adapted from mempalace dialect.py
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
    'и', 'в', 'на', 'с', 'по', 'для', 'что', 'это', 'как', 'не', 'но',
    'а', 'то', 'все', 'он', 'она', 'они', 'мы', 'вы', 'я', 'ты',
    'из', 'у', 'к', 'о', 'от', 'за', 'при', 'до', 'бы', 'же', 'ли',
    'так', 'уже', 'да', 'нет', 'ещё', 'еще', 'тоже', 'только', 'вот',
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
    'should', 'may', 'might', 'shall', 'can', 'to', 'of', 'in', 'for',
    'on', 'with', 'at', 'by', 'from', 'it', 'this', 'that', 'and', 'or',
    'but', 'if', 'not', 'no', 'so', 'up', 'out', 'just', 'then', 'than',
    'also', 'much', 'many', 'like', 'because', 'since', 'get', 'got',
    'use', 'used', 'using', 'make', 'made', 'thing', 'things', 'way',
    'well', 'really', 'want', 'need', 'its', 'my', 'your', 'his', 'her',
    'our', 'their', 'what', 'which', 'who', 'whom', 'me', 'him', 'us',
    'them', 'he', 'she', 'they', 'we', 'you', 'i',
]);

const EMOTION_CODES: Record<string, string> = {
    'рад': 'joy', 'радость': 'joy', 'happy': 'joy', 'радует': 'joy',
    'злюсь': 'rage', 'бесит': 'rage', 'angry': 'rage', 'злость': 'rage',
    'боюсь': 'fear', 'страшно': 'fear', 'afraid': 'fear', 'scared': 'fear',
    'горжусь': 'pride', 'proud': 'pride', 'гордость': 'pride',
    'грустно': 'grief', 'sad': 'grief', 'печаль': 'grief',
    'круто': 'excite', 'awesome': 'excite', 'exciting': 'excite',
    'надеюсь': 'hope', 'hope': 'hope', 'надежда': 'hope',
    'устал': 'exhaust', 'tired': 'exhaust', 'exhausted': 'exhaust',
    'нравится': 'love', 'love': 'love', 'люблю': 'love',
    'доверяю': 'trust', 'trust': 'trust',
    'тревожно': 'anx', 'worried': 'anx', 'anxious': 'anx',
    'удивлён': 'surprise', 'surprised': 'surprise',
    'благодарен': 'grat', 'grateful': 'grat',
    'спокоен': 'peace', 'peaceful': 'peace', 'peace': 'peace',
    'смешно': 'humor', 'funny': 'humor',
};

const FLAG_SIGNALS: Record<string, string> = {
    'решил': 'DECISION', 'decided': 'DECISION', 'выбрал': 'DECISION',
    'потому что': 'REASON', 'because': 'REASON',
    'заработало': 'MILESTONE', 'shipped': 'MILESTONE', 'готово': 'MILESTONE',
    'баг': 'PROBLEM', 'bug': 'PROBLEM', 'ошибка': 'PROBLEM',
    'идея': 'IDEA', 'idea': 'IDEA',
    'важно': 'CORE', 'important': 'CORE', 'critical': 'CORE',
    'начал': 'ORIGIN', 'started': 'ORIGIN', 'created': 'ORIGIN',
    'поворот': 'PIVOT', 'realized': 'PIVOT', 'breakthrough': 'PIVOT',
    'api': 'TECHNICAL', 'database': 'TECHNICAL', 'deploy': 'TECHNICAL',
    'архитектура': 'TECHNICAL', 'architecture': 'TECHNICAL',
};

const DECISION_WORDS = new Set([
    'decided', 'because', 'instead', 'prefer', 'switched', 'chose',
    'realized', 'important', 'key', 'critical', 'discovered', 'learned',
    'conclusion', 'solution', 'reason', 'why', 'breakthrough', 'insight',
    'решил', 'потому', 'вместо', 'выбрал', 'понял', 'важно', 'ключ',
    'открыл', 'вывод', 'решение', 'причина', 'прорыв',
]);

export interface CompressedEntry {
    original: string;
    compressed: string;
    entities: string[];
    topics: string[];
    keySentence: string;
    emotions: string[];
    flags: string[];
    ratio: number;
}

/**
 * Extract entities: find capitalized words not at sentence start (proper nouns).
 * Convert to 3-letter codes: "Антон" -> "АНТ", "Alice" -> "ALC"
 */
function extractEntities(text: string): string[] {
    const words = text.split(/\s+/);
    const found: string[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < words.length; i++) {
        const word = words[i].replace(/[^\p{L}]/gu, '');
        if (word.length < 2) continue;

        const isUpperStart = /^\p{Lu}/u.test(word);
        const restLower = word.length > 1 ? /^\p{Ll}+$/u.test(word.slice(1)) : true;
        const isSentenceStart = i === 0 || /[.!?\n]/.test(words[i - 1]?.slice(-1) ?? '');

        if (isUpperStart && restLower && !isSentenceStart) {
            const lower = word.toLowerCase();
            if (STOP_WORDS.has(lower)) continue;
            const code = word.slice(0, 3).toUpperCase();
            if (!seen.has(code)) {
                seen.add(code);
                found.push(code);
            }
            if (found.length >= 3) break;
        }
    }
    return found;
}

/**
 * Extract topics: tokenize, filter stop words, count frequency.
 * Boost proper nouns and technical terms (camelCase, snake_case).
 */
function extractTopics(text: string, maxTopics: number = 3): string[] {
    const words = text.match(/[\p{L}][\p{L}_-]{2,}/gu) ?? [];
    const freq = new Map<string, number>();

    for (const w of words) {
        const lower = w.toLowerCase();
        if (STOP_WORDS.has(lower) || lower.length < 3) continue;
        freq.set(lower, (freq.get(lower) ?? 0) + 1);
    }

    // Boost proper nouns and technical terms
    for (const w of words) {
        const lower = w.toLowerCase();
        if (STOP_WORDS.has(lower)) continue;
        if (/^\p{Lu}/u.test(w) && freq.has(lower)) {
            freq.set(lower, freq.get(lower)! + 2);
        }
        if (w.includes('_') || w.includes('-') || /[a-z][A-Z]/.test(w)) {
            if (freq.has(lower)) {
                freq.set(lower, freq.get(lower)! + 2);
            }
        }
    }

    const ranked = [...freq.entries()].sort((a, b) => b[1] - a[1]);
    return ranked.slice(0, maxTopics).map(([w]) => w);
}

/**
 * Extract key sentence: split into sentences, score by decision-word density.
 * Prefer short sentences (<80 chars), truncate to 55 chars.
 */
function extractKeySentence(text: string): string {
    const sentences = text.split(/[.!?\n]+/).map(s => s.trim()).filter(s => s.length > 10);
    if (sentences.length === 0) return '';

    const scored: Array<[number, string]> = sentences.map(s => {
        let score = 0;
        const sLower = s.toLowerCase();
        for (const w of DECISION_WORDS) {
            if (sLower.includes(w)) score += 2;
        }
        if (s.length < 80) score += 1;
        if (s.length < 40) score += 1;
        if (s.length > 150) score -= 2;
        return [score, s];
    });

    scored.sort((a, b) => b[0] - a[0]);
    let best = scored[0][1];
    if (best.length > 55) {
        best = best.slice(0, 52) + '...';
    }
    return best;
}

/**
 * Detect emotions: scan for emotion keywords, map to codes.
 */
function detectEmotions(text: string): string[] {
    const lower = text.toLowerCase();
    const detected: string[] = [];
    const seen = new Set<string>();

    for (const [keyword, code] of Object.entries(EMOTION_CODES)) {
        if (new RegExp('\\b' + keyword + '\\b', 'i').test(lower) && !seen.has(code)) {
            seen.add(code);
            detected.push(code);
            if (detected.length >= 3) break;
        }
    }
    return detected;
}

/**
 * Detect flags: scan for flag signals.
 */
function detectFlags(text: string): string[] {
    const lower = text.toLowerCase();
    const detected: string[] = [];
    const seen = new Set<string>();

    for (const [keyword, flag] of Object.entries(FLAG_SIGNALS)) {
        if (new RegExp('\\b' + keyword + '\\b', 'i').test(lower) && !seen.has(flag)) {
            seen.add(flag);
            detected.push(flag);
            if (detected.length >= 3) break;
        }
    }
    return detected;
}

/**
 * Compress a single text entry into AAAK Dialect format.
 *
 * Format: "0:ENTITIES|topics|"keySentence"|emotions|flags"
 * With optional header: "wing|room|date"
 */
export function compressEntry(text: string, meta?: { wing?: string; room?: string; date?: string }): CompressedEntry {
    const entities = extractEntities(text);
    const entityStr = entities.length > 0 ? entities.join('+') : '???';

    const topics = extractTopics(text);
    const topicStr = topics.length > 0 ? topics.join('_') : 'misc';

    const keySentence = extractKeySentence(text);
    const quotePart = keySentence ? `"${keySentence}"` : '';

    const emotions = detectEmotions(text);
    const emotionStr = emotions.join('+');

    const flags = detectFlags(text);
    const flagStr = flags.join('+');

    const lines: string[] = [];

    // Header line with metadata
    if (meta && (meta.wing || meta.room)) {
        const headerParts = [
            meta.wing ?? '?',
            meta.room ?? '?',
            meta.date ?? '?',
        ];
        lines.push(headerParts.join('|'));
    }

    // Content line
    const parts = [`0:${entityStr}`, topicStr];
    if (quotePart) parts.push(quotePart);
    if (emotionStr) parts.push(emotionStr);
    if (flagStr) parts.push(flagStr);

    lines.push(parts.join('|'));

    const compressed = lines.join('\n');

    return {
        original: text,
        compressed,
        entities,
        topics,
        keySentence,
        emotions,
        flags,
        ratio: text.length / Math.max(compressed.length, 1),
    };
}

/**
 * Compress multiple entries and join with newlines.
 */
export function compressEntries(entries: Array<{ text: string; meta?: { wing?: string; room?: string; date?: string } }>): string {
    return entries
        .map(e => compressEntry(e.text, e.meta).compressed)
        .join('\n---\n');
}
