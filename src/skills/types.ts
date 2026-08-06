// ---------------------------------------------------------------------------
// Skill system types
// ---------------------------------------------------------------------------

import type { HookPhase } from './hooks.js';
import type { SkillMetadata } from './frontmatter.js';

/**
 * A fully resolved skill definition, ready to be registered.
 */
export interface SkillDefinition {
    name: string;
    description: string;
    version?: string;
    author?: string;
    tools: SkillTool[];
    /** Additional text injected into the system prompt when this skill is active. */
    systemPromptSection?: string;
    config?: Record<string, unknown>;
    /** Hooks this skill registers. */
    hooks?: Array<{
        phase: HookPhase;
        /** Path to handler module (must export a default HookHandler). */
        handler: string;
    }>;
    /** OpenClaw-style skill metadata (requires, os, etc.). */
    metadata?: SkillMetadata;
    /** Source origin of the skill (e.g. 'workspace', 'managed'). */
    source?: string;
    /** Absolute path to the SKILL.md file. */
    filePath?: string;
    /** Base directory of the skill. */
    baseDir?: string;
}

/**
 * A single tool exposed by a skill.
 */
export interface SkillTool {
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
    /** Path to handler function or 'builtin:<toolname>' for built-in tools. */
    handler: string;
}

/**
 * Lightweight manifest used for ClawHub listings and workspace discovery.
 */
export interface SkillManifest {
    name: string;
    description: string;
    version: string;
    author: string;
    /** Tool names exposed by this skill. */
    tools: string[];
}
