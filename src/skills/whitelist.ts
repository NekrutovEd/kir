// ---------------------------------------------------------------------------
// ClawHub Whitelist — controls which community skills are allowed to load
// ---------------------------------------------------------------------------

import { readFileSync, existsSync } from 'node:fs';
import { logger } from '../logger.js';

const COMP = 'clawhub-whitelist';

interface WhitelistConfig {
    allowed_skills: string[];
    auto_update?: boolean;
    last_reviewed?: string;
}

let allowedSkills: Set<string> = new Set();
let loaded = false;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Load the whitelist from a JSON config file.
 * Returns the list of allowed skill IDs.
 *
 * Expected format:
 * ```json
 * {
 *   "allowed_skills": ["skill-id-1", "skill-id-2"],
 *   "auto_update": false,
 *   "last_reviewed": "2026-04-04"
 * }
 * ```
 */
export function loadWhitelist(configPath: string): string[] {
    if (!existsSync(configPath)) {
        logger.warn(COMP, 'whitelist_not_found', { configPath });
        allowedSkills = new Set();
        loaded = true;
        return [];
    }

    try {
        const raw = readFileSync(configPath, 'utf-8');
        const config: WhitelistConfig = JSON.parse(raw);

        const skills = Array.isArray(config.allowed_skills) ? config.allowed_skills : [];
        allowedSkills = new Set(skills);
        loaded = true;

        logger.info(COMP, 'whitelist_loaded', {
            count: skills.length,
            autoUpdate: config.auto_update ?? false,
            lastReviewed: config.last_reviewed ?? 'unknown',
        });

        return skills;
    } catch (err) {
        logger.error(COMP, 'whitelist_load_error', { configPath, error: String(err) });
        allowedSkills = new Set();
        loaded = true;
        return [];
    }
}

/**
 * Check whether a skill ID is in the whitelist.
 * If the whitelist has not been loaded yet, returns false.
 */
export function isAllowed(skillId: string): boolean {
    if (!loaded) {
        logger.warn(COMP, 'whitelist_not_loaded', { skillId });
        return false;
    }
    return allowedSkills.has(skillId);
}

/**
 * Returns all currently whitelisted skill IDs.
 */
export function getAllowedSkills(): string[] {
    return Array.from(allowedSkills);
}
