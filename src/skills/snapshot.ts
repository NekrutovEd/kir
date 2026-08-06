// ---------------------------------------------------------------------------
// Skill Snapshot — immutable snapshot of skills for a single agent run.
// Ported from OpenClaw's buildWorkspaceSkillSnapshot().
// ---------------------------------------------------------------------------

import { loadSkillsFromDirectory } from './loader.js';
import { buildEligibilityContext, evaluateEligibility } from './eligibility.js';
import { fitSkillsWithinBudget } from './budget.js';
import type { SkillsBudget } from './budget.js';
import type { SkillDefinition } from './types.js';
import { logger } from '../logger.js';

const COMP = 'skill-snapshot';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillSnapshot {
    /** Pre-formatted prompt string for system prompt injection. */
    prompt: string;
    /** Metadata for enabled skills. */
    skills: Array<{ name: string; primaryEnv?: string; requiredEnv?: string[] }>;
    /** Snapshot version for cache invalidation. */
    version: number;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build a complete skill snapshot from the workspace.
 *
 * Flow: load → filter by eligibility → format → budget → snapshot
 */
export function buildSkillSnapshot(
    workspaceDir: string,
    budget?: SkillsBudget,
    filter?: string[],
): SkillSnapshot {
    const skillsDir = `${workspaceDir}/skills`;

    // Load all skills from workspace
    const allSkills = loadSkillsFromDirectory(skillsDir);

    // Filter by name if filter provided
    let filtered = allSkills;
    if (filter && filter.length > 0) {
        const filterSet = new Set(filter.map((f) => f.toLowerCase()));
        filtered = allSkills.filter((s) => filterSet.has(s.name.toLowerCase()));
    }

    // Check eligibility
    const ctx = buildEligibilityContext();
    const eligible = filtered.filter((skill) => {
        if (!skill.metadata) return true; // No metadata = always eligible
        const result = evaluateEligibility(skill.metadata, ctx);
        if (!result.eligible) {
            logger.debug(COMP, 'skill_ineligible', {
                name: skill.name,
                reason: result.reason,
            });
        }
        return result.eligible;
    });

    // Fit within budget
    const budgetResult = fitSkillsWithinBudget(eligible, budget);

    if (budgetResult.truncated) {
        logger.info(COMP, 'snapshot_truncated', {
            included: budgetResult.includedCount,
            total: budgetResult.totalCount,
        });
    }

    // Build metadata
    const skillMeta = eligible.slice(0, budgetResult.includedCount).map((s) => ({
        name: s.name,
        primaryEnv: s.metadata?.primaryEnv,
        requiredEnv: s.metadata?.requires?.env,
    }));

    logger.info(COMP, 'snapshot_built', {
        total: allSkills.length,
        eligible: eligible.length,
        included: budgetResult.includedCount,
    });

    return {
        prompt: budgetResult.prompt,
        skills: skillMeta,
        version: Date.now(),
    };
}
