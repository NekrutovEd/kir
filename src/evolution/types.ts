// ---------------------------------------------------------------------------
// Evolution Types — daily self-evolution system
// ---------------------------------------------------------------------------

/** Persistent evolution state (stored in DB). */
export interface EvolutionState {
    /** ISO timestamp of last evolution run. */
    lastRunAt: string | null;
}
