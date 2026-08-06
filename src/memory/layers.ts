// ---------------------------------------------------------------------------
// Layered Memory Loading — wake-up context assembler
//
// L0 (identity) removed — bootstrap already injects SOUL.md + USER.md.
// L1 (recent chunks) removed — agent queries KG/memory explicitly via tools.
// ---------------------------------------------------------------------------

/**
 * Assemble wake-up context for system prompt injection.
 * Currently returns empty — all context comes from bootstrap files
 * and explicit tool calls (kg, memory).
 */
export function assembleWakeUp(): string {
    return '';
}
