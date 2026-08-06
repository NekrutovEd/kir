// ---------------------------------------------------------------------------
// Tunnels — cross-wing room connections in the memory palace
// ---------------------------------------------------------------------------

import type Database from 'better-sqlite3';

export interface TunnelRoom {
    room: string;
    wings: string[];
    count: number;
}

export interface TraversalResult {
    room: string;
    connectedVia: string[];
    hops: number;
}

interface RoomWingRow {
    room: string;
    wing: string;
    cnt: number;
}

/**
 * Build a graph of rooms and their wing memberships.
 * Edges connect rooms that appear in 2+ wings (tunnel rooms).
 */
export function buildGraph(db: Database.Database): {
    nodes: Map<string, TunnelRoom>;
    edges: Array<{ room: string; wingA: string; wingB: string }>;
} {
    const rows = db.prepare(
        `SELECT m.room, m.wing, COUNT(*) as cnt
         FROM memory_meta m
         WHERE m.wing IS NOT NULL AND m.room IS NOT NULL
         GROUP BY m.room, m.wing`
    ).all() as RoomWingRow[];

    // Build nodes: rooms with their wings list
    const nodes = new Map<string, TunnelRoom>();
    for (const row of rows) {
        const existing = nodes.get(row.room);
        if (existing) {
            if (!existing.wings.includes(row.wing)) {
                existing.wings.push(row.wing);
            }
            existing.count += row.cnt;
        } else {
            nodes.set(row.room, {
                room: row.room,
                wings: [row.wing],
                count: row.cnt,
            });
        }
    }

    // Build edges: rooms that appear in 2+ wings create cross-wing connections
    const edges: Array<{ room: string; wingA: string; wingB: string }> = [];
    for (const [, node] of nodes) {
        if (node.wings.length >= 2) {
            for (let i = 0; i < node.wings.length; i++) {
                for (let j = i + 1; j < node.wings.length; j++) {
                    edges.push({
                        room: node.room,
                        wingA: node.wings[i],
                        wingB: node.wings[j],
                    });
                }
            }
        }
    }

    return { nodes, edges };
}

/**
 * Find rooms that bridge specified wings (tunnel rooms).
 * If no wings specified, returns all rooms appearing in 2+ wings.
 */
export function findTunnels(db: Database.Database, wingA?: string, wingB?: string): TunnelRoom[] {
    const { nodes } = buildGraph(db);

    const tunnels: TunnelRoom[] = [];
    for (const [, node] of nodes) {
        if (node.wings.length < 2) continue;

        if (wingA && wingB) {
            if (node.wings.includes(wingA) && node.wings.includes(wingB)) {
                tunnels.push(node);
            }
        } else if (wingA) {
            if (node.wings.includes(wingA)) {
                tunnels.push(node);
            }
        } else {
            tunnels.push(node);
        }
    }

    tunnels.sort((a, b) => b.wings.length - a.wings.length || b.count - a.count);
    return tunnels;
}

/**
 * BFS traversal from startRoom through shared wings.
 * Finds connected rooms within maxHops.
 */
export function traverse(db: Database.Database, startRoom: string, maxHops: number = 2): TraversalResult[] {
    const safeHops = Math.min(Math.max(maxHops, 0), 5);
    const { nodes } = buildGraph(db);

    const startNode = nodes.get(startRoom);
    if (!startNode) return [];

    const visited = new Set<string>([startRoom]);
    const results: TraversalResult[] = [];

    // BFS queue: [room, hops, path of wings]
    const queue: Array<[string, number, string[]]> = [[startRoom, 0, []]];

    while (queue.length > 0) {
        const [currentRoom, hops, viaWings] = queue.shift()!;

        if (hops > 0) {
            results.push({
                room: currentRoom,
                connectedVia: viaWings,
                hops,
            });
        }

        if (hops >= safeHops) continue;

        const currentNode = nodes.get(currentRoom);
        if (!currentNode) continue;

        // Find all rooms that share a wing with currentRoom
        for (const wing of currentNode.wings) {
            for (const [otherRoom, otherNode] of nodes) {
                if (visited.has(otherRoom)) continue;
                if (otherNode.wings.includes(wing)) {
                    visited.add(otherRoom);
                    queue.push([otherRoom, hops + 1, [...viaWings, wing]]);
                }
            }
        }
    }

    results.sort((a, b) => a.hops - b.hops);
    return results;
}
