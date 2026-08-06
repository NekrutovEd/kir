// ---------------------------------------------------------------------------
// Frontmatter Parser — enhanced YAML frontmatter with OpenClaw metadata.
// Parses requires (bins, env, config), os restrictions, install specs.
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';

const COMP = 'skill-frontmatter';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillMetadata {
    /** Always include this skill regardless of eligibility. */
    always?: boolean;
    /** Platform restrictions (e.g. ['win32', 'linux', 'darwin']). */
    os?: string[];
    /** Requirement checks. */
    requires?: {
        /** All binaries must be in PATH. */
        bins?: string[];
        /** At least one binary must be in PATH. */
        anyBins?: string[];
        /** All environment variables must be set. */
        env?: string[];
        /** All config paths must exist. */
        config?: string[];
    };
    /** Whether the user can invoke this skill directly. */
    userInvocable?: boolean;
    /** Prevent the LLM from using this skill. */
    disableModelInvocation?: boolean;
    /** Primary environment/language. */
    primaryEnv?: string;
    /** UI emoji indicator. */
    emoji?: string;
}

export interface ParsedFrontmatter {
    /** Simple key-value pairs. */
    meta: Record<string, unknown>;
    /** Parsed skill metadata. */
    metadata: SkillMetadata;
    /** Markdown body after frontmatter. */
    body: string;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/**
 * Parse YAML-like frontmatter from a SKILL.md file.
 * Handles both simple `key: value` and nested structures like `requires.bins`.
 *
 * This is a lightweight parser — not a full YAML parser. It handles:
 * - Simple key: value pairs
 * - List items (- value) under a key
 * - Nested keys (indented under parent)
 * - Quoted strings
 * - Boolean values (true/false)
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!match) {
        return { meta: {}, metadata: {}, body: raw };
    }

    const yamlBlock = match[1];
    const body = match[2];
    const meta: Record<string, unknown> = {};

    // Parse YAML block line by line
    const lines = yamlBlock.split(/\r?\n/);
    let currentKey: string | null = null;
    let currentList: string[] | null = null;

    for (const line of lines) {
        // Skip empty lines and comments
        if (!line.trim() || line.trim().startsWith('#')) continue;

        // List item (indented with -)
        const listMatch = line.match(/^\s+-\s+(.+)$/);
        if (listMatch && currentKey && currentList) {
            currentList.push(stripQuotes(listMatch[1].trim()));
            continue;
        }

        // If we were building a list, save it
        if (currentKey && currentList) {
            meta[currentKey] = currentList;
            currentKey = null;
            currentList = null;
        }

        // Key: value pair
        const kvMatch = line.match(/^(\w[\w.-]*):\s*(.*)$/);
        if (kvMatch) {
            const key = kvMatch[1].trim();
            const value = kvMatch[2].trim();

            if (value === '' || value === '|') {
                // Start of a list or block
                currentKey = key;
                currentList = [];
            } else {
                meta[key] = parseValue(value);
            }
        }

        // Nested key (indented, like under requires:)
        const nestedKvMatch = line.match(/^\s+(\w[\w.-]*):\s*(.*)$/);
        if (nestedKvMatch && !listMatch) {
            const nestedKey = nestedKvMatch[1].trim();
            const nestedValue = nestedKvMatch[2].trim();

            if (currentKey) {
                // This is a nested property under currentKey
                if (typeof meta[currentKey] !== 'object' || Array.isArray(meta[currentKey])) {
                    meta[currentKey] = {};
                }
                const parent = meta[currentKey] as Record<string, unknown>;

                if (nestedValue === '' || nestedValue === '|') {
                    // Sub-list under nested key
                    currentKey = `${currentKey}.${nestedKey}`;
                    currentList = [];
                } else {
                    parent[nestedKey] = parseValue(nestedValue);
                }
            }
        }
    }

    // Flush any pending list
    if (currentKey && currentList) {
        // Handle dotted keys: requires.bins → meta.requires.bins
        if (currentKey.includes('.')) {
            const parts = currentKey.split('.');
            const topKey = parts[0];
            const subKey = parts.slice(1).join('.');
            if (typeof meta[topKey] !== 'object' || Array.isArray(meta[topKey])) {
                meta[topKey] = {};
            }
            (meta[topKey] as Record<string, unknown>)[subKey] = currentList;
        } else {
            meta[currentKey] = currentList;
        }
    }

    // Extract typed metadata from raw meta
    const metadata = resolveSkillMetadata(meta);

    return { meta, metadata, body };
}

// ---------------------------------------------------------------------------
// Metadata resolution
// ---------------------------------------------------------------------------

/**
 * Extract typed SkillMetadata from raw frontmatter key-value pairs.
 */
export function resolveSkillMetadata(meta: Record<string, unknown>): SkillMetadata {
    const metadata: SkillMetadata = {};

    if (typeof meta.always === 'boolean') metadata.always = meta.always;
    if (typeof meta['user-invocable'] === 'boolean') metadata.userInvocable = meta['user-invocable'];
    if (typeof meta['disable-model-invocation'] === 'boolean') metadata.disableModelInvocation = meta['disable-model-invocation'];
    if (typeof meta.primaryEnv === 'string') metadata.primaryEnv = meta.primaryEnv;
    if (typeof meta.emoji === 'string') metadata.emoji = meta.emoji;

    // OS restrictions
    if (Array.isArray(meta.os)) {
        metadata.os = meta.os.filter((v): v is string => typeof v === 'string');
    }

    // Requirements
    const requires = meta.requires as Record<string, unknown> | undefined;
    if (requires && typeof requires === 'object') {
        metadata.requires = {};
        if (Array.isArray(requires.bins)) {
            metadata.requires.bins = requires.bins.filter((v): v is string => typeof v === 'string');
        }
        if (Array.isArray(requires.anyBins)) {
            metadata.requires.anyBins = requires.anyBins.filter((v): v is string => typeof v === 'string');
        }
        if (Array.isArray(requires.env)) {
            metadata.requires.env = requires.env.filter((v): v is string => typeof v === 'string');
        }
        if (Array.isArray(requires.config)) {
            metadata.requires.config = requires.config.filter((v): v is string => typeof v === 'string');
        }
    }

    return metadata;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stripQuotes(value: string): string {
    if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
    ) {
        return value.slice(1, -1);
    }
    return value;
}

function parseValue(raw: string): string | number | boolean {
    const stripped = stripQuotes(raw);
    if (stripped === 'true') return true;
    if (stripped === 'false') return false;
    const num = Number(stripped);
    if (!isNaN(num) && stripped.length > 0) return num;
    return stripped;
}
