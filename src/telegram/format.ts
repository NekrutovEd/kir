/**
 * Telegram-safe Markdown formatting utilities.
 *
 * LLM output frequently contains invalid Markdown that causes Telegram's
 * "can't parse entities" error.  These helpers clean up the text so it
 * can be sent with parse_mode: 'Markdown' (legacy Markdown, NOT MarkdownV2).
 *
 * Telegram legacy Markdown supports:
 *   *bold*   _italic_   `inline code`   ```pre```   [text](URL)
 *
 * Everything else must be stripped or escaped.
 */

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Count occurrences of a substring in a string.
 */
function countOccurrences(text: string, sub: string): number {
    let count = 0;
    let pos = 0;
    while ((pos = text.indexOf(sub, pos)) !== -1) {
        count++;
        pos += sub.length;
    }
    return count;
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Escape characters that are special in Telegram Markdown but should be literal.
 *
 * This is a *light* escape — it only handles characters that break parsing
 * when they appear unmatched or in unexpected positions.  Paired formatting
 * characters (* _ `) are NOT escaped here; use `formatForTelegram` for the
 * full pipeline.
 */
export function escapeMarkdown(text: string): string {
    // In legacy Markdown mode the problematic lone characters are [ ] ( )
    // that don't form valid links.  We escape square brackets that are not
    // part of a proper [text](url) pattern.
    return text.replace(
        /\[([^\]]*)\](?!\()/g,
        '\\[$1\\]',
    );
}

/**
 * Full pipeline: clean up arbitrary LLM output so it can be sent to Telegram
 * with parse_mode 'Markdown' (legacy mode).
 *
 * Steps:
 *  1. Protect code blocks (``` ... ```) — content inside is untouched.
 *  2. Fix unclosed inline code (` ... without closing `).
 *  3. Fix unclosed bold / italic markers.
 *  4. Escape orphaned square brackets.
 *  5. Remove unsupported Markdown constructs (headings ##, HRs ---).
 */
export function formatForTelegram(text: string): string {
    // ── Step 0: Normalise line endings ────────────────────────────────
    let result = text.replace(/\r\n/g, '\n');

    // ── Step 1: Extract code blocks to protect them ───────────────────
    const codeBlocks: string[] = [];
    const CODE_PLACEHOLDER = '\x00CB';

    result = result.replace(/```[\s\S]*?```/g, (match) => {
        codeBlocks.push(match);
        return `${CODE_PLACEHOLDER}${codeBlocks.length - 1}${CODE_PLACEHOLDER}`;
    });

    // If we have an unclosed ``` fence, close it
    if (countOccurrences(result, '```') % 2 !== 0) {
        result += '\n```';
    }

    // ── Step 2: Extract and protect inline code ───────────────────────
    const inlineCode: string[] = [];
    const INLINE_PLACEHOLDER = '\x00IC';

    result = result.replace(/`[^`\n]+`/g, (match) => {
        inlineCode.push(match);
        return `${INLINE_PLACEHOLDER}${inlineCode.length - 1}${INLINE_PLACEHOLDER}`;
    });

    // If there is an unclosed backtick remaining, close it
    if (countOccurrences(result, '`') % 2 !== 0) {
        // Find the last lone backtick and close it at end of line
        const lastBacktick = result.lastIndexOf('`');
        result = result.slice(0, lastBacktick) + result.slice(lastBacktick) + '`';
    }

    // ── Step 3: Fix unclosed bold (*) and italic (_) markers ──────────
    // Process line-by-line for markers that should not span lines
    const lines = result.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Count unescaped * characters (not inside placeholders)
        const starCount = (line.match(/(?<!\\)\*/g) || []).length;
        if (starCount % 2 !== 0) {
            // Remove the last unmatched *
            const lastStar = line.lastIndexOf('*');
            lines[i] = line.slice(0, lastStar) + line.slice(lastStar + 1);
        }

        const underscoreCount = (lines[i].match(/(?<!\\)_/g) || []).length;
        if (underscoreCount % 2 !== 0) {
            // Remove the last unmatched _
            const lastUnderscore = lines[i].lastIndexOf('_');
            lines[i] = lines[i].slice(0, lastUnderscore) + lines[i].slice(lastUnderscore + 1);
        }
    }
    result = lines.join('\n');

    // ── Step 4: Escape orphaned square brackets ───────────────────────
    result = escapeMarkdown(result);

    // ── Step 5: Clean up unsupported Markdown constructs ──────────────
    // Replace heading markers (## Title) with bold text
    result = result.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');

    // Remove horizontal rules (--- or ***)
    result = result.replace(/^[\s]*([-*_]){3,}[\s]*$/gm, '');

    // ── Step 6: Restore protected segments ────────────────────────────
    // Restore inline code
    for (let i = 0; i < inlineCode.length; i++) {
        result = result.replace(`${INLINE_PLACEHOLDER}${i}${INLINE_PLACEHOLDER}`, inlineCode[i]);
    }

    // Restore code blocks
    for (let i = 0; i < codeBlocks.length; i++) {
        result = result.replace(`${CODE_PLACEHOLDER}${i}${CODE_PLACEHOLDER}`, codeBlocks[i]);
    }

    // ── Step 7: Final cleanup ─────────────────────────────────────────
    // Remove excessive blank lines (max 2 consecutive)
    result = result.replace(/\n{4,}/g, '\n\n\n');

    // Trim
    result = result.trim();

    return result;
}

/**
 * Strip ALL Markdown formatting — last-resort fallback when even
 * `formatForTelegram` produces something Telegram rejects.
 */
export function stripMarkdown(text: string): string {
    return text
        .replace(/```[\s\S]*?```/g, (m) => m.slice(3, -3).trim())  // code blocks → plain
        .replace(/`([^`]+)`/g, '$1')                                 // inline code
        .replace(/\*\*([^*]+)\*\*/g, '$1')                           // **bold**
        .replace(/\*([^*]+)\*/g, '$1')                                // *bold*
        .replace(/__([^_]+)__/g, '$1')                                // __italic__
        .replace(/_([^_]+)_/g, '$1')                                  // _italic_
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')                     // [text](url) → text
        .replace(/^#{1,6}\s+/gm, '')                                  // headings
        .replace(/^[\s]*([-*_]){3,}[\s]*$/gm, '')                    // HRs
        .trim();
}
