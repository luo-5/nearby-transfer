/**
 * JSON-based resume state persistence — stores transfer progress (chunk
 * offsets, sequence numbers) so an interrupted transfer can resume from
 * the last committed position instead of restarting from scratch.
 */

import { randomBytes } from 'node:crypto';
import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { assertValidTaskId } from './manifest.js';

export interface ResumeFileEntry {
  path: string;
  committedOffset: number;
  completed: boolean;
}

export interface ResumeState {
  taskId: string;
  files: ResumeFileEntry[];
  nextSequence: number;
  totalTransferred: number;
  updatedAt: number;
}

function resolveResumePath(stateDir: string, taskId: string): string {
  assertValidTaskId(taskId);
  const root = resolve(stateDir);
  const filePath = join(root, `resume-${taskId}.json`);
  const rel = relative(root, filePath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Resume state path escapes stateDir');
  }
  return filePath;
}

export function saveResumeState(stateDir: string, state: ResumeState): void {
  mkdirSync(stateDir, { recursive: true });
  const filePath = resolveResumePath(stateDir, state.taskId);
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tempPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tempPath, filePath);
  } catch (err) {
    try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch {}
    throw err;
  }
}

export function loadResumeState(stateDir: string, taskId: string): ResumeState | null {
  const filePath = resolveResumePath(stateDir, taskId);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as ResumeState;
    if (!parsed || typeof parsed !== 'object' || parsed.taskId !== taskId || !Array.isArray(parsed.files)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function deleteResumeState(stateDir: string, taskId: string): void {
  const filePath = resolveResumePath(stateDir, taskId);
  if (existsSync(filePath)) unlinkSync(filePath);
}
