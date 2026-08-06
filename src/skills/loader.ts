// ---------------------------------------------------------------------------
// Skill Loader — scans directories for SKILL.md files and parses them
// ---------------------------------------------------------------------------

import { readdirSync, readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { logger } from '../logger.js';
import type { SkillDefinition, SkillTool } from './types.js';
import { parseFrontmatter } from './frontmatter.js';

const COMP = 'skill-loader';

/** Maximum SKILL.md file size (256KB, matching OpenClaw). */
const MAX_SKILL_FILE_BYTES = 256_000;

// ---------------------------------------------------------------------------
// Tool extraction from markdown body
// ---------------------------------------------------------------------------

/**
 * Extract tool names from the markdown body.
 * Looks for lines like "- tool_name" under a "## Инструменты" / "## Tools" heading.
 * Also matches "- tool_name — description" format.
 */
function extractToolNames(body: string): string[] {
    const tools: string[] = [];

    // Find the tools section (## Tools or ## Инструменты)
    const sectionMatch = body.match(/##\s+(?:Tools|Инструменты)\s*\r?\n([\s\S]*?)(?=\n##\s|\n---|\z|$)/i);
    if (!sectionMatch) return tools;

    const section = sectionMatch[1];
    const lines = section.split(/\r?\n/);
    for (const line of lines) {
        const toolMatch = line.match(/^-\s+(\w+)/);
        if (toolMatch) {
            tools.push(toolMatch[1]);
        }
    }

    return tools;
}

/**
 * Extract system prompt section from the markdown body.
 * Everything between the first heading and the "## Tools"/"## Инструменты" section
 * (or "## Требования"/"## Requirements") is considered prompt context.
 */
function extractSystemPromptSection(body: string): string | undefined {
    // Get all content before ## Tools/## Инструменты/## Требования/## Requirements
    const stripped = body.replace(/##\s+(?:Tools|Инструменты|Требования|Requirements)[\s\S]*$/i, '').trim();
    if (!stripped) return undefined;
    return stripped;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Load all skills from a directory.
 * Each subdirectory should contain a SKILL.md file.
 */
export function loadSkillsFromDirectory(skillsDir: string): SkillDefinition[] {
    if (!existsSync(skillsDir)) {
        logger.warn(COMP, 'skills_dir_not_found', { skillsDir });
        return [];
    }

    const skills: SkillDefinition[] = [];
    const entries = readdirSync(skillsDir);

    for (const entry of entries) {
        const entryPath = join(skillsDir, entry);

        // Only process directories
        if (!statSync(entryPath).isDirectory()) continue;

        const skillMdPath = join(entryPath, 'SKILL.md');
        if (!existsSync(skillMdPath)) {
            logger.debug(COMP, 'no_skill_md', { dir: entry });
            continue;
        }

        try {
            // Safety: check file size
            const stat = statSync(skillMdPath);
            if (stat.size > MAX_SKILL_FILE_BYTES) {
                logger.warn(COMP, 'skill_too_large', { dir: entry, size: stat.size });
                continue;
            }

            // Safety: verify real path is inside skills dir (prevent symlink escape)
            const realPath = realpathSync(skillMdPath);
            const realSkillsDir = realpathSync(skillsDir);
            if (!realPath.startsWith(realSkillsDir)) {
                logger.warn(COMP, 'skill_path_escape', { dir: entry, realPath });
                continue;
            }

            const raw = readFileSync(skillMdPath, 'utf-8');
            const { meta, metadata, body } = parseFrontmatter(raw);

            const name = (meta.name as string) || basename(entryPath);
            const description = (meta.description as string) || '';
            const version = meta.version as string | undefined;
            const author = meta.author as string | undefined;

            const toolNames = extractToolNames(body);
            const systemPromptSection = extractSystemPromptSection(body);

            // Build SkillTool stubs — handler points to builtin:<name>
            const tools: SkillTool[] = toolNames.map((toolName) => ({
                name: toolName,
                description: '', // descriptions come from the tool definitions in registry
                input_schema: {},
                handler: `builtin:${toolName}`,
            }));

            const skill: SkillDefinition = {
                name,
                description,
                version,
                author,
                tools,
                systemPromptSection: systemPromptSection || undefined,
                metadata,
                source: 'workspace',
                filePath: skillMdPath,
                baseDir: entryPath,
            };

            skills.push(skill);
            logger.info(COMP, 'skill_loaded', {
                name,
                version: version ?? 'unknown',
                tools: toolNames.length,
                hasMetadata: !!metadata.requires || !!metadata.os,
            });
        } catch (err) {
            logger.error(COMP, 'skill_load_error', {
                dir: entry,
                error: String(err),
            });
        }
    }

    logger.info(COMP, 'all_skills_loaded', { count: skills.length });
    return skills;
}
