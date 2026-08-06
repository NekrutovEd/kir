// ---------------------------------------------------------------------------
// Skill Budget — limits skill prompt size matching OpenClaw's approach.
// ---------------------------------------------------------------------------

import type { SkillDefinition } from './types.js';
import { formatSkillsForPrompt, formatSkillsCompact } from './prompt-format.js';
import { logger } from '../logger.js';

const COMP = 'skill-budget';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillsBudget {
    /** Maximum number of skills in the prompt. */
    maxSkillsInPrompt: number;
    /** Maximum total characters for the skills prompt section. */
    maxSkillsPromptChars: number;
}

export const DEFAULT_SKILLS_BUDGET: SkillsBudget = {
    maxSkillsInPrompt: 150,
    maxSkillsPromptChars: 30_000,
};

export interface BudgetResult {
    /** The formatted prompt string. */
    prompt: string;
    /** Whether the result was truncated. */
    truncated: boolean;
    /** Whether compact format was used. */
    compact: boolean;
    /** Number of skills included. */
    includedCount: number;
    /** Total skills available. */
    totalCount: number;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fit skills within budget using OpenClaw's approach:
 * 1. Limit by count
 * 2. Try full format
 * 3. If too large, try compact format
 * 4. If still too large, binary search for the count that fits
 */
export function fitSkillsWithinBudget(
    skills: SkillDefinition[],
    budget: SkillsBudget = DEFAULT_SKILLS_BUDGET,
): BudgetResult {
    const totalCount = skills.length;

    if (totalCount === 0) {
        return { prompt: '', truncated: false, compact: false, includedCount: 0, totalCount: 0 };
    }

    // Step 1: Limit by count
    let candidates = skills.slice(0, budget.maxSkillsInPrompt);
    let truncated = candidates.length < totalCount;

    // Step 2: Try full format
    let prompt = formatSkillsForPrompt(candidates);
    if (prompt.length <= budget.maxSkillsPromptChars) {
        return { prompt, truncated, compact: false, includedCount: candidates.length, totalCount };
    }

    // Step 3: Try compact format
    prompt = formatSkillsCompact(candidates);
    if (prompt.length <= budget.maxSkillsPromptChars) {
        return { prompt, truncated, compact: true, includedCount: candidates.length, totalCount };
    }

    // Step 4: Binary search for largest prefix that fits in compact format
    let lo = 1;
    let hi = candidates.length;
    let bestCount = 1;

    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const testPrompt = formatSkillsCompact(candidates.slice(0, mid));
        if (testPrompt.length <= budget.maxSkillsPromptChars) {
            bestCount = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }

    candidates = candidates.slice(0, bestCount);
    prompt = formatSkillsCompact(candidates);
    truncated = true;

    logger.warn(COMP, 'skills_truncated', {
        included: bestCount,
        total: totalCount,
        format: 'compact',
    });

    return { prompt, truncated, compact: true, includedCount: bestCount, totalCount };
}
