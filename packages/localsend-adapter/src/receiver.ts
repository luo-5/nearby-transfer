/**
 * LocalSend HTTP receive server: accepts incoming file transfers from LocalSend senders.
 * Hardened against path traversal, unauthenticated overwrite, oversized bodies,
 * unhandled async rejections, and orphaned staging directories.
 */

import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  mkdirSync,
  createWriteStream,
  renameSync,
  unlinkSync,
  rmSync,
  realpathSync,
  lstatSync,
  existsSync,
} from 'node:fs';
import { join, basename, relative, isAbsolute, resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import {
  LOCALSEND_API_PREFIX,
  type LocalSendDeviceInfo,
  type LocalSendFileMetadata,
  type LocalSendPrepareUploadRequest,
  type LocalSendPrepareUploadResponse,
} from './types.js';

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_SESSIONS = 32;
const MAX_FILES_PER_SESSION = 512;
const SESSION_TTL_MS = 10 * 60 * 1000;
const FILE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const RESERVED_WIN_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

interface ActiveSession {
  sessionId: string;
  files: Map<string, { meta: LocalSendFileMetadata; safeName: string; token: string; received: boolean }>;
  tempDir: string;
  createdAt: number;
}

export interface LocalSendReceiverOptions {
  port: number;
  alias: string;
  fingerprint: string;
  receiveDir: string;
  deviceModel?: string;
  /** Optional approval gate; return false to reject prepare-upload with 403. */
  onApproval?: (info: LocalSendDeviceInfo, files: LocalSendFileMetadata[]) => boolean | Promise<boolean>;
  maxSessions?: number;
  sessionTtlMs?: number;
}

function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Invalid fileName');
  const trimmed = raw.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  const base = basename(trimmed.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..' || RESERVED_WIN_NAME_RE.test(base)) {
    throw new Error('Unsafe fileName');
  }
  return base.slice(0, 200);
}

function isSafeFileId(fileId: string): boolean {
  return FILE_ID_RE.test(fileId) && fileId !== '.' && fileId !== '..';
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function uniqueDestPath(dir: string, fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  for (let i = 0; i < 10_000; i++) {
    const candidateName = i === 0 ? fileName : `${stem} (${i})${ext}`;
    const candidatePath = join(dir, candidateName);
    try {
      lstatSync(candidatePath);
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return candidatePath;
      throw err;
    }
  }
  throw new Error('Unable to allocate unique filename');
}

export class LocalSendReceiver extends EventEmitter {
  private server: http.Server | null = null;
  private sessions = new Map<string, ActiveSession>();
  private opts: LocalSendReceiverOptions;
  private receiveDirReal: string;

  constructor(opts: LocalSendReceiverOptions) {
    super();
    this.opts = opts;
    mkdirSync(opts.receiveDir, { recursive: true });
    this.receiveDirReal = realpathSync(resolve(opts.receiveDir));
  }

  start(): Promise<void> {
    return new Promise((resolveStart, rejectStart) => {
      const srv = http.createServer((req, res) => this.handleRequest(req, res));
      srv.headersTimeout = 15_000;
      srv.requestTimeout = 120_000;
      srv.once('error', rejectStart);
      srv.listen(this.opts.port, '0.0.0.0', () => {
        srv.removeListener('error', rejectStart);
        this.server = srv;
        resolveStart();
      });
    });
  }

  stop(): Promise<void> {
    for (const [sid, session] of this.sessions.entries()) {
      this.cleanupSession(sid, session);
    }
    return new Promise((resolveStop) => {
      if (this.server) {
        const srv = this.server;
        this.server = null;
        srv.close(() => resolveStop());
      } else {
        resolveStop();
      }
    });
  }

  private evictExpiredSessions(): void {
    const ttl = this.opts.sessionTtlMs ?? SESSION_TTL_MS;
    const now = Date.now();
    for (const [sid, session] of this.sessions.entries()) {
      if (now - session.createdAt > ttl) {
        this.cleanupSession(sid, session);
      }
    }
  }

  private cleanupSession(sessionId: string, session: ActiveSession): void {
    this.sessions.delete(sessionId);
    try {
      rmSync(session.tempDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }

  private getDeviceInfo(): LocalSendDeviceInfo {
    const addr = this.server?.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : this.opts.port;
    return {
      alias: this.opts.alias,
      version: '2.0',
      deviceModel: this.opts.deviceModel ?? 'Nearby Transfer',
      deviceType: 'headless',
      fingerprint: this.opts.fingerprint,
      port: activePort,
      protocol: 'http',
      download: false,
      announce: true,
    };
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      this.sendJson(res, 400, { error: 'Malformed URL' });
      return;
    }
    const pathname = parsedUrl.pathname;
    const method = req.method ?? '';

    if (pathname === `${LOCALSEND_API_PREFIX}/register` && method === 'POST') {
      this.handleRegister(req, res);
    } else if (pathname === `${LOCALSEND_API_PREFIX}/prepare-upload` && method === 'POST') {
      this.handlePrepareUpload(req, res);
    } else if (pathname === `${LOCALSEND_API_PREFIX}/upload` && method === 'POST') {
      this.handleUpload(req, res, parsedUrl);
    } else if (pathname === `${LOCALSEND_API_PREFIX}/cancel` && method === 'POST') {
      this.handleCancel(res, parsedUrl);
    } else if (pathname === `${LOCALSEND_API_PREFIX}/info` && method === 'GET') {
      this.sendJson(res, 200, this.getDeviceInfo());
    } else {
      this.sendJson(res, 404, { error: 'Not found' });
    }
  }

  private handleRegister(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.readBody(req)
      .then((body) => {
        const info = JSON.parse(body.toString('utf8')) as LocalSendDeviceInfo;
        if (!info || typeof info !== 'object') {
          this.sendJson(res, 400, { error: 'Invalid device info' });
          return;
        }
        this.emit('register', info);
        this.sendJson(res, 200, this.getDeviceInfo());
      })
      .catch((err: Error & { statusCode?: number }) => {
        if (!res.headersSent) {
          this.sendJson(res, err.statusCode ?? 400, { error: err.statusCode === 413 ? 'Payload too large' : 'Invalid JSON' });
        }
      });
  }

  private handlePrepareUpload(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.evictExpiredSessions();
    const maxSessions = this.opts.maxSessions ?? MAX_SESSIONS;
    if (this.sessions.size >= maxSessions) {
      this.sendJson(res, 429, { error: 'Too many active sessions' });
      return;
    }

    this.readBody(req)
      .then(async (body) => {
        const request = JSON.parse(body.toString('utf8')) as LocalSendPrepareUploadRequest;
        if (!request || typeof request !== 'object' || !request.files || typeof request.files !== 'object' || Array.isArray(request.files)) {
          this.sendJson(res, 400, { error: 'Invalid request' });
          return;
        }
        const entries = Object.entries(request.files);
        if (entries.length === 0 || entries.length > MAX_FILES_PER_SESSION) {
          this.sendJson(res, 400, { error: 'Invalid file count' });
          return;
        }

        const preparedList: Array<{ fileId: string; meta: LocalSendFileMetadata; safeName: string }> = [];
        for (const [fileId, meta] of entries) {
          if (!isSafeFileId(fileId) || !meta || typeof meta !== 'object') {
            this.sendJson(res, 400, { error: 'Invalid fileId or metadata' });
            return;
          }
          const safeName = sanitizeFileName(meta.fileName);
          preparedList.push({ fileId, meta, safeName });
        }

        if (typeof this.opts.onApproval === 'function') {
          const allowed = await this.opts.onApproval(request.info, preparedList.map((p) => p.meta));
          if (!allowed) {
            this.sendJson(res, 403, { error: 'Transfer rejected by receiver' });
            return;
          }
        }

        const sessionId = randomUUID();
        const tempDir = join(this.receiveDirReal, `.localsend-tmp-${sessionId}`);
        mkdirSync(tempDir, { recursive: true, mode: 0o700 });

        const files = new Map<string, { meta: LocalSendFileMetadata; safeName: string; token: string; received: boolean }>();
        const tokenMap: Record<string, string> = {};
        for (const item of preparedList) {
          const token = randomUUID();
          files.set(item.fileId, { meta: item.meta, safeName: item.safeName, token, received: false });
          tokenMap[item.fileId] = token;
        }

        const session: ActiveSession = { sessionId, files, tempDir, createdAt: Date.now() };
        this.sessions.set(sessionId, session);

        const response: LocalSendPrepareUploadResponse = { sessionId, files: tokenMap };
        this.emit('prepare-upload', { sessionId, fileCount: files.size });
        this.sendJson(res, 200, response);
      })
      .catch((err: Error & { statusCode?: number }) => {
        if (!res.headersSent) {
          const code = err.statusCode ?? 400;
          this.sendJson(res, code, { error: code === 413 ? 'Payload too large' : 'Invalid request' });
        }
      });
  }

  private handleUpload(req: http.IncomingMessage, res: http.ServerResponse, parsedUrl: URL): void {
    this.evictExpiredSessions();
    const sessionId = parsedUrl.searchParams.get('sessionId');
    const fileId = parsedUrl.searchParams.get('fileId');
    const token = parsedUrl.searchParams.get('token');

    if (!sessionId || !fileId || !token || !isSafeFileId(fileId)) {
      this.sendJson(res, 400, { error: 'Missing or invalid sessionId, fileId, or token' });
      return;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      this.sendJson(res, 403, { error: 'Invalid session' });
      return;
    }

    const fileEntry = session.files.get(fileId);
    if (!fileEntry || !tokensEqual(fileEntry.token, token)) {
      this.sendJson(res, 403, { error: 'Invalid file token' });
      return;
    }
    if (fileEntry.received) {
      this.sendJson(res, 409, { error: 'File already uploaded' });
      return;
    }

    const tempPath = join(session.tempDir, fileId);
    const relTmp = relative(session.tempDir, tempPath);
    if (!relTmp || relTmp.startsWith('..') || isAbsolute(relTmp)) {
      this.sendJson(res, 400, { error: 'Invalid fileId path' });
      return;
    }

    const writeStream = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
    const hasher = createHash('sha256');
    let failed = false;

    const cleanupTemp = () => {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // ignore
      }
    };

    req.on('data', (chunk: Buffer) => {
      hasher.update(chunk);
    });

    req.on('aborted', () => {
      failed = true;
      writeStream.destroy();
      cleanupTemp();
    });

    req.on('error', () => {
      failed = true;
      writeStream.destroy();
      cleanupTemp();
      if (!res.headersSent) this.sendJson(res, 400, { error: 'Upload stream error' });
    });

    req.pipe(writeStream);

    writeStream.on('error', () => {
      failed = true;
      cleanupTemp();
      if (!res.headersSent) this.sendJson(res, 500, { error: 'Write failed' });
    });

    writeStream.on('close', () => {
      if (failed || res.headersSent) return;
      try {
        const hash = hasher.digest('hex');
        if (fileEntry.meta.sha256 && hash.toLowerCase() !== fileEntry.meta.sha256.toLowerCase()) {
          cleanupTemp();
          this.sendJson(res, 422, { error: 'SHA-256 mismatch' });
          return;
        }

        const finalPath = uniqueDestPath(this.receiveDirReal, fileEntry.safeName);
        const relFinal = relative(this.receiveDirReal, finalPath);
        if (!relFinal || relFinal.startsWith('..') || isAbsolute(relFinal)) {
          cleanupTemp();
          this.sendJson(res, 400, { error: 'Destination escapes receiveDir' });
          return;
        }

        renameSync(tempPath, finalPath);
        fileEntry.received = true;

        this.emit('file-received', { sessionId, fileId, fileName: basename(finalPath), path: finalPath });
        this.sendJson(res, 200, { success: true });

        const allReceived = Array.from(session.files.values()).every((f) => f.received);
        if (allReceived) {
          this.emit('session-complete', { sessionId });
          this.cleanupSession(sessionId, session);
        }
      } catch {
        cleanupTemp();
        if (!res.headersSent) this.sendJson(res, 500, { error: 'Failed to finalize file' });
      }
    });
  }

  private handleCancel(res: http.ServerResponse, parsedUrl: URL): void {
    const sessionId = parsedUrl.searchParams.get('sessionId');
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.cleanupSession(sessionId, session);
      }
      this.emit('cancel', { sessionId });
    }
    this.sendJson(res, 200, {});
  }

  private readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.pause();
        const err = new Error('Request timeout') as Error & { statusCode?: number };
        err.statusCode = 408;
        rejectBody(err);
      }, 15_000);

      req.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_JSON_BODY_BYTES) {
          settled = true;
          clearTimeout(timer);
          req.pause();
          const err = new Error('Payload too large') as Error & { statusCode?: number };
          err.statusCode = 413;
          rejectBody(err);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveBody(Buffer.concat(chunks));
      });
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectBody(err);
      });
    });
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }
}
