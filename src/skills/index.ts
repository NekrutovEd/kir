// ---------------------------------------------------------------------------
// Skills — barrel export
// ---------------------------------------------------------------------------

export type { SkillDefinition, SkillTool, SkillManifest } from './types.js';
export type { HookPhase, HookContext, HookHandler } from './hooks.js';
export { registerHook, removeHook, listHooks, runHooks, clearHooks } from './hooks.js';
export { loadSkillsFromDirectory } from './loader.js';
export {
    registerSkill,
    getSkill,
    getAllSkills,
    getSkillForTool,
    hasToolRegistered,
    getToolsForLLM,
    getSystemPromptSections,
    clearRegistry,
} from './registry.js';
export { executeToolCall } from './executor.js';
export { loadWhitelist, isAllowed, getAllowedSkills } from './whitelist.js';
