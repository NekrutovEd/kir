import { logger } from '../logger.js';

const COMP = 'undo-registry';

export type UndoHandler = (toolInput: Record<string, unknown>) => Promise<string>;

const undoHandlers = new Map<string, UndoHandler>();

export function registerUndoHandler(toolName: string, handler: UndoHandler): void {
    undoHandlers.set(toolName, handler);
    logger.info(COMP, 'registered', { toolName });
}

export function getUndoHandler(toolName: string): UndoHandler | undefined {
    return undoHandlers.get(toolName);
}

export function hasUndoHandler(toolName: string): boolean {
    return undoHandlers.has(toolName);
}
