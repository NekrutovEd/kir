// ---------------------------------------------------------------------------
// Skill Prompt Formatting — XML format matching OpenClaw's skill-contract.ts
// ---------------------------------------------------------------------------

import { homedir } from 'node:os';
import type { SkillDefinition } from './types.js';

// ---------------------------------------------------------------------------
// Path compaction
// ---------------------------------------------------------------------------

/**
 * Replace home directory prefix with ~ to save tokens.
 * Matches OpenClaw's compactSkillPaths().
 */
export function compactSkillPath(path: string): string {
    const home = homedir();
    if (path.startsWith(home)) {
        return '~' + path.slice(home.length);
    }
    return path;
}

// ---------------------------------------------------------------------------
// Full format (with descriptions)
// ---------------------------------------------------------------------------

/**
 * Format skills for the system prompt using XML format.
 * Matches OpenClaw's formatSkillsForPrompt().
 */
export function formatSkillsForPrompt(skills: SkillDefinition[]): string {
    if (skills.length === 0) return '';

    const lines: string[] = [
        'The following skills provide specialized instructions for specific tasks.',
        'Use the file(action:"read") tool to load a skill\'s file when the task matches its description.',
        'When a skill file references a relative path, resolve it against the skill directory.',
        '',
        '<available_skills>',
    ];

    for (const skill of skills) {
        const location = skill.filePath ? compactSkillPath(skill.filePath) : `skills/${skill.name}/SKILL.md`;
        lines.push('  <skill>');
        lines.push(`    <name>${escapeXml(skill.name)}</name>`);
        if (skill.description) {
            lines.push(`    <description>${escapeXml(skill.description)}</description>`);
        }
        lines.push(`    <location>${escapeXml(location)}</location>`);
        lines.push('  </skill>');
    }

    lines.push('</available_skills>');
    return lines.join('\n');
}

/**
 * Compact format — no descriptions, just name and location.
 * Used as fallback when full format exceeds budget.
 */
export function formatSkillsCompact(skills: SkillDefinition[]): string {
    if (skills.length === 0) return '';

    const lines: string[] = ['<available_skills>'];

    for (const skill of skills) {
        const location = skill.filePath ? compactSkillPath(skill.filePath) : `skills/${skill.name}/SKILL.md`;
        lines.push('  <skill>');
        lines.push(`    <name>${escapeXml(skill.name)}</name>`);
        lines.push(`    <location>${escapeXml(location)}</location>`);
        lines.push('  </skill>');
    }

    lines.push('</available_skills>');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeXml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
