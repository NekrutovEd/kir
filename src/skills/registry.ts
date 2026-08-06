// ---------------------------------------------------------------------------
// Skill Registry — central store for all registered skills & their tools
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';
import type { SkillDefinition } from './types.js';
import { registerHook, removeHook } from './hooks.js';
import type { HookHandler } from './hooks.js';

const COMP = 'skill-registry';

/** Internal skill storage, keyed by skill name. */
const skills = new Map<string, SkillDefinition>();

/** Index of tool name -> skill name for fast lookup. */
const toolIndex = new Map<string, string>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Register a skill. Overwrites any existing skill with the same name.
 */
export function registerSkill(skill: SkillDefinition): void {
    // Remove old tool index entries and hooks if replacing
    const existing = skills.get(skill.name);
    if (existing) {
        for (const tool of existing.tools) {
            toolIndex.delete(tool.name);
        }
        if (existing.hooks) {
            for (const hookDef of existing.hooks) {
                removeHook(hookDef.phase, `${existing.name}:${hookDef.phase}`);
            }
        }
    }

    skills.set(skill.name, skill);

    for (const tool of skill.tools) {
        if (toolIndex.has(tool.name)) {
            logger.warn(COMP, 'tool_name_conflict', {
                tool: tool.name,
                existingSkill: toolIndex.get(tool.name),
                newSkill: skill.name,
            });
        }
        toolIndex.set(tool.name, skill.name);
    }

    // Register skill hooks if defined
    if (skill.hooks && skill.hooks.length > 0) {
        for (const hookDef of skill.hooks) {
            const hookName = `${skill.name}:${hookDef.phase}`;
            import(hookDef.handler)
                .then((mod: { default?: HookHandler }) => {
                    const handler = mod.default;
                    if (typeof handler === 'function') {
                        registerHook(hookDef.phase, hookName, handler);
                    } else {
                        logger.warn(COMP, 'hook_no_default_export', {
                            skill: skill.name,
                            handler: hookDef.handler,
                        });
                    }
                })
                .catch((err: unknown) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    logger.error(COMP, 'hook_load_error', {
                        skill: skill.name,
                        handler: hookDef.handler,
                        error: msg,
                    });
                });
        }
    }

    logger.info(COMP, 'skill_registered', {
        name: skill.name,
        tools: skill.tools.map((t) => t.name),
        hooks: skill.hooks?.map((h) => h.phase) ?? [],
    });
}

/**
 * Retrieve a skill by name.
 */
export function getSkill(name: string): SkillDefinition | undefined {
    return skills.get(name);
}

/**
 * Return all registered skills.
 */
export function getAllSkills(): SkillDefinition[] {
    return Array.from(skills.values());
}

/**
 * Find which skill owns a given tool name.
 */
export function getSkillForTool(toolName: string): SkillDefinition | undefined {
    const skillName = toolIndex.get(toolName);
    if (!skillName) return undefined;
    return skills.get(skillName);
}

/**
 * Check whether a tool name is registered in any skill.
 */
export function hasToolRegistered(toolName: string): boolean {
    return toolIndex.has(toolName);
}

/**
 * Convert all registered skill tools to Anthropic-compatible tool definitions.
 * Only includes tools that have a non-empty input_schema.
 */
export function getToolsForLLM(): Array<{
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
}> {
    const result: Array<{
        name: string;
        description: string;
        input_schema: Record<string, unknown>;
    }> = [];

    for (const skill of skills.values()) {
        for (const tool of skill.tools) {
            result.push({
                name: tool.name,
                description: tool.description || `[${skill.name}] ${skill.description}`,
                input_schema: tool.input_schema,
            });
        }
    }

    return result;
}

/**
 * Collect all systemPromptSection values from registered skills.
 * Returns a single string with sections separated by newlines.
 */
export function getSystemPromptSections(): string {
    const sections: string[] = [];

    for (const skill of skills.values()) {
        if (skill.systemPromptSection) {
            sections.push(`<!-- skill: ${skill.name} -->\n${skill.systemPromptSection}`);
        }
    }

    return sections.join('\n\n');
}

/**
 * Clear all registered skills. Useful for testing.
 */
export function clearRegistry(): void {
    skills.clear();
    toolIndex.clear();
}
