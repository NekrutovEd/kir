// ---------------------------------------------------------------------------
// Continuous exponential temporal decay
// ---------------------------------------------------------------------------

const DATE_RE = /(\d{4})-(\d{2})-(\d{2})/;

/**
 * Extract a date from a file path by looking for a YYYY-MM-DD pattern.
 * Returns null if no date is found.
 */
export function extractDateFromPath(filePath: string): Date | null {
    const match = filePath.match(DATE_RE);
    if (!match) return null;
    const d = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
    return isNaN(d.getTime()) ? null : d;
}

/**
 * Compute exponential temporal decay factor for a file.
 *
 * Formula: factor = exp(-ln2 * ageDays / halfLifeDays)
 *
 * - Files with no date in the path get factor 1.0 (neutral).
 * - Recent files get factors close to 1.0.
 * - A file exactly halfLifeDays old gets factor 0.5.
 */
export function applyTemporalDecay(sourceFile: string, halfLifeDays: number): number {
    const fileDate = extractDateFromPath(sourceFile);
    if (!fileDate) return 1.0;

    const now = Date.now();
    const ageMs = now - fileDate.getTime();
    const ageDays = ageMs / (1000 * 60 * 60 * 24);

    if (ageDays <= 0) return 1.0;

    return Math.exp(-Math.LN2 * ageDays / halfLifeDays);
}
