// ---------------------------------------------------------------------------
// Workspace git safety net — versions the workspace so self-evolution is
// always reversible. Every evolution run is bracketed by commits; if the
// protected SOUL.md core is violated, we restore it from the pre-evolution HEAD.
//
// All operations are best-effort: git may be missing locally (added to the
// Docker image). Failures are logged, never thrown.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { logger } from '../logger.js';

const execFileP = promisify(execFile);
const COMP = 'git-safety';

function workspaceDir(): string {
    return process.env.WORKSPACE_PATH || './workspace';
}

async function git(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    try {
        const { stdout, stderr } = await execFileP('git', args, {
            cwd: workspaceDir(),
            timeout: 15_000,
            maxBuffer: 8 * 1024 * 1024,
        });
        return { ok: true, stdout: stdout.toString(), stderr: stderr.toString() };
    } catch (err) {
        const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
        return {
            ok: false,
            stdout: e.stdout ? e.stdout.toString() : '',
            stderr: e.stderr ? e.stderr.toString() : (e.message ?? String(err)),
        };
    }
}

function hasRepo(): boolean {
    return existsSync(join(workspaceDir(), '.git'));
}

/**
 * Bind-mount workspace принадлежит другому uid, чем процесс в контейнере —
 * без safe.directory git отвергает ВСЕ команды («dubious ownership»),
 * причём молча ломая страховку. Регистрируем путь в глобальном конфиге
 * (только точный путь, не '*', чтобы не трогать локальную dev-машину).
 */
async function ensureSafeDirectory(): Promise<void> {
    const dir = resolve(workspaceDir()).replace(/\\/g, '/');
    const existing = await git(['config', '--global', '--get-all', 'safe.directory']);
    if (existing.ok && existing.stdout.split('\n').some((l) => l.trim() === dir)) return;
    const res = await git(['config', '--global', '--add', 'safe.directory', dir]);
    if (!res.ok) logger.warn(COMP, 'safe_directory_failed', { error: res.stderr.trim().slice(0, 200) });
}

/**
 * Ensure the workspace is a git repo with an identity and an initial commit.
 * Idempotent; also repairs a repo where `git init` succeeded but the first
 * commit never happened (e.g. dubious-ownership failures before safe.directory).
 */
export async function ensureRepo(): Promise<void> {
    const dir = workspaceDir();
    if (!existsSync(dir)) return; // workspace not created yet
    await ensureSafeDirectory();

    if (!hasRepo()) {
        const init = await git(['init']);
        if (!init.ok) {
            logger.warn(COMP, 'init_failed', { error: init.stderr });
            return;
        }
    }

    const head = await git(['rev-parse', '--verify', 'HEAD']);
    if (head.ok) return; // уже есть хотя бы один коммит

    await git(['config', 'user.name', 'kir']);
    await git(['config', 'user.email', 'kir@local']);
    await git(['add', '-A']);

    const commit = await git(['commit', '-m', 'init workspace']);
    if (commit.ok) {
        logger.info(COMP, 'repo_initialized');
    } else {
        // e.g. "nothing to commit" if the workspace is empty — not an error.
        logger.info(COMP, 'init_no_commit', { note: commit.stderr.trim().slice(0, 200) });
    }
}

/**
 * Commit the current workspace state under `label`. Stages everything (`git add
 * -A`). Does NOT create an empty commit — returns false if there was nothing to
 * commit.
 */
export async function snapshot(label: string): Promise<boolean> {
    if (!hasRepo()) {
        await ensureRepo();
        if (!hasRepo()) return false;
    }

    await git(['add', '-A']);

    const status = await git(['status', '--porcelain']);
    if (status.ok && status.stdout.trim().length === 0) {
        return false; // nothing changed — skip empty commit
    }

    const commit = await git(['commit', '-m', label]);
    if (commit.ok) {
        logger.info(COMP, 'snapshot', { label });
        return true;
    }
    logger.warn(COMP, 'snapshot_failed', { label, error: commit.stderr.trim().slice(0, 200) });
    return false;
}

/**
 * Restore a single workspace file from the current HEAD commit
 * (`git checkout HEAD -- <file>`). Used to undo a core violation.
 */
export async function restoreFileFromHead(relFile: string): Promise<boolean> {
    if (!hasRepo()) return false;
    const res = await git(['checkout', 'HEAD', '--', relFile]);
    if (res.ok) {
        logger.warn(COMP, 'restored_from_head', { file: relFile });
        return true;
    }
    logger.warn(COMP, 'restore_failed', { file: relFile, error: res.stderr.trim().slice(0, 200) });
    return false;
}
