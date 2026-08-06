// ---------------------------------------------------------------------------
// Skill Eligibility — checks OS, binary, and env requirements.
// Ported from OpenClaw's skills/config.ts eligibility system.
// ---------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { logger } from '../logger.js';
import type { SkillMetadata } from './frontmatter.js';

const COMP = 'skill-eligibility';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillEligibilityContext {
    /** Current platform (process.platform). */
    platform: string;
    /** Check if a binary exists in PATH. */
    hasBinary: (name: string) => boolean;
    /** Check if an env var is set. */
    hasEnvVar: (name: string) => boolean;
}

// ---------------------------------------------------------------------------
// Binary detection (cached)
// ---------------------------------------------------------------------------

const binaryCache = new Map<string, boolean>();

function checkBinaryExists(name: string): boolean {
    const cached = binaryCache.get(name);
    if (cached !== undefined) return cached;

    // Имя приходит из frontmatter навыка (requires.bins), а навык может быть
    // чужим. Через оболочку это было бы внедрением команд («foo; rm -rf ~»),
    // поэтому execFileSync с массивом аргументов — без shell — плюс проверка
    // формата имени.
    if (!/^[A-Za-z0-9._+-]+$/.test(name)) {
        binaryCache.set(name, false);
        return false;
    }

    try {
        const probe = process.platform === 'win32' ? 'where' : 'which';
        execFileSync(probe, [name], { stdio: 'ignore', timeout: 3000, shell: false });
        binaryCache.set(name, true);
        return true;
    } catch {
        binaryCache.set(name, false);
        return false;
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build eligibility context from the current runtime environment.
 */
export function buildEligibilityContext(): SkillEligibilityContext {
    return {
        platform: process.platform,
        hasBinary: checkBinaryExists,
        hasEnvVar: (name: string) => {
            const val = process.env[name];
            return val !== undefined && val !== '';
        },
    };
}

/**
 * Evaluate whether a skill's metadata requirements are satisfied
 * by the current runtime environment.
 *
 * Matches OpenClaw's shouldIncludeSkill() logic.
 */
export function evaluateEligibility(
    metadata: SkillMetadata,
    ctx: SkillEligibilityContext,
): { eligible: boolean; reason?: string } {
    // always = true overrides all checks
    if (metadata.always) {
        return { eligible: true };
    }

    // OS restriction
    if (metadata.os && metadata.os.length > 0) {
        if (!metadata.os.includes(ctx.platform)) {
            return {
                eligible: false,
                reason: `OS mismatch: requires ${metadata.os.join('|')}, got ${ctx.platform}`,
            };
        }
    }

    // Required binaries (all must exist)
    if (metadata.requires?.bins) {
        for (const bin of metadata.requires.bins) {
            if (!ctx.hasBinary(bin)) {
                return {
                    eligible: false,
                    reason: `Missing required binary: ${bin}`,
                };
            }
        }
    }

    // Any bins (at least one must exist)
    if (metadata.requires?.anyBins && metadata.requires.anyBins.length > 0) {
        const hasAny = metadata.requires.anyBins.some((bin) => ctx.hasBinary(bin));
        if (!hasAny) {
            return {
                eligible: false,
                reason: `None of required binaries found: ${metadata.requires.anyBins.join(', ')}`,
            };
        }
    }

    // Required environment variables
    if (metadata.requires?.env) {
        for (const envVar of metadata.requires.env) {
            if (!ctx.hasEnvVar(envVar)) {
                return {
                    eligible: false,
                    reason: `Missing required env var: ${envVar}`,
                };
            }
        }
    }

    return { eligible: true };
}

/**
 * Clear the binary cache (useful for testing).
 */
export function clearBinaryCache(): void {
    binaryCache.clear();
}
