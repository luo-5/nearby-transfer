/**
 * LocalSend HTTP send client: streams files to a LocalSend receiver without
 * buffering entire files into memory, and enforces TLS verification by default.
 */

import http from 'node:http';
import https from 'node:https';
import { createReadStream, openSync, readSync, closeSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { PeerCertificate } from 'node:tls';
import { Buffer } from 'node:buffer';
import {
  LOCALSEND_API_PREFIX,
  type LocalSendDeviceInfo,
  type LocalSendFileMetadata,
  type LocalSendPrepareUploadRequest,
  type LocalSendPrepareUploadResponse,
  type LocalSendDevice,
} from './types.js';

export interface SendFileSpec {
  id: string;
  fileName: string;
  filePath: string;
  size: number;
  sha256?: string;
  fileType?: string;
}

export interface SendOptions {
  device: LocalSendDevice;
  files: SendFileSpec[];
  senderInfo: LocalSendDeviceInfo;
  pin?: string;
  /** Explicitly opt into self-signed TLS (e.g. LocalSend LAN peers) instead of default verification. */
  allowInsecureTls?: boolean;
  /** Optional SHA-256 hex certificate fingerprint pin (colon-separated or plain hex). */
  tlsFingerprintSha256?: string;
  onProgress?: (fileId: string, fileName: string, transferred: number, total: number) => void;
}

export interface SendResult {
  sessionId: string;
  filesSent: number;
}

interface TlsOpts {
  allowInsecureTls?: boolean | undefined;
  tlsFingerprintSha256?: string | undefined;
}

export async function sendFiles(opts: SendOptions): Promise<SendResult> {
  const { device, files, senderInfo, pin, allowInsecureTls, tlsFingerprintSha256, onProgress } = opts;
  const tlsOpts: TlsOpts = { allowInsecureTls, tlsFingerprintSha256 };

  const fileMap: Record<string, LocalSendFileMetadata> = {};
  for (const file of files) {
    fileMap[file.id] = {
      id: file.id,
      fileName: file.fileName,
      size: file.size,
      fileType: file.fileType ?? 'file',
      ...(file.sha256 !== undefined ? { sha256: file.sha256 } : {}),
    };
  }

  const prepareReq: LocalSendPrepareUploadRequest = { info: senderInfo, files: fileMap };
  const pinParam = pin ? `?pin=${encodeURIComponent(pin)}` : '';
  const prepareUrl = `${device.protocol}://${device.host}:${device.port}${LOCALSEND_API_PREFIX}/prepare-upload${pinParam}`;

  const prepareRes = await httpPostBuffer(prepareUrl, JSON.stringify(prepareReq), device.protocol, 'application/json', tlsOpts);
  if (prepareRes.status !== 200) {
    throw new Error(`prepare-upload failed: ${prepareRes.status} ${prepareRes.body}`);
  }

  const prepareData = JSON.parse(prepareRes.body) as LocalSendPrepareUploadResponse;
  const sessionId = prepareData.sessionId;
  const tokens = prepareData.files;

  let filesSent = 0;
  for (const file of files) {
    const token = tokens[file.id];
    if (!token) throw new Error(`No token for file ${file.id}`);

    const uploadUrl = `${device.protocol}://${device.host}:${device.port}${LOCALSEND_API_PREFIX}/upload?sessionId=${encodeURIComponent(sessionId)}&fileId=${encodeURIComponent(file.id)}&token=${encodeURIComponent(token)}`;
    const uploadRes = await httpPostFileStream(uploadUrl, file.filePath, file.size, device.protocol, tlsOpts, (sent) => {
      if (onProgress) onProgress(file.id, file.fileName, sent, file.size);
    });

    if (uploadRes.status !== 200) {
      const cancelUrl = `${device.protocol}://${device.host}:${device.port}${LOCALSEND_API_PREFIX}/cancel?sessionId=${encodeURIComponent(sessionId)}`;
      await httpPostBuffer(cancelUrl, '', device.protocol, 'application/json', tlsOpts).catch(() => {});
      throw new Error(`upload failed for ${file.fileName}: ${uploadRes.status} ${uploadRes.body}`);
    }

    filesSent += 1;
    if (onProgress) onProgress(file.id, file.fileName, file.size, file.size);
  }

  return { sessionId, filesSent };
}

/** Build a SendFileSpec from a local file path using streaming SHA-256. */
export async function buildFileSpecAsync(filePath: string, id?: string): Promise<SendFileSpec> {
  const stat = statSync(filePath);
  const fileName = basename(filePath);
  const hash = createHash('sha256');
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolveHash());
    stream.on('error', rejectHash);
  });
  return {
    id: id ?? randomUUID(),
    fileName,
    filePath,
    size: stat.size,
    sha256: hash.digest('hex'),
    fileType: 'file',
  };
}

/** Build a SendFileSpec synchronously using bounded 64 KiB chunk reads for SHA-256. */
export function buildFileSpec(filePath: string, id?: string): SendFileSpec {
  const stat = statSync(filePath);
  const fileName = basename(filePath);
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buf, 0, Math.min(buf.length, stat.size - offset), offset);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  return {
    id: id ?? randomUUID(),
    fileName,
    filePath,
    size: stat.size,
    sha256: hash.digest('hex'),
    fileType: 'file',
  };
}

interface HttpResponse {
  status: number;
  body: string;
}

function buildTlsOptions(protocol: 'http' | 'https', tlsOpts: TlsOpts): https.RequestOptions {
  if (protocol !== 'https') return {};
  if (tlsOpts.tlsFingerprintSha256) {
    const expected = tlsOpts.tlsFingerprintSha256.replace(/:/g, '').toLowerCase();
    return {
      rejectUnauthorized: false,
      checkServerIdentity: (_host: string, cert: PeerCertificate) => {
        const actual = (cert.fingerprint256 || '').replace(/:/g, '').toLowerCase();
        if (!actual || actual !== expected) {
          return new Error('TLS certificate fingerprint mismatch');
        }
        return undefined;
      },
    };
  }
  return { rejectUnauthorized: !tlsOpts.allowInsecureTls };
}

function httpPostBuffer(
  url: string,
  body: string | Buffer,
  protocol: 'http' | 'https',
  contentType: string,
  tlsOpts: TlsOpts,
): Promise<HttpResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const parsedUrl = new URL(url);
    const bodyBuffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    const options: https.RequestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Length': bodyBuffer.length.toString(),
        'Content-Type': contentType,
      },
      ...buildTlsOptions(protocol, tlsOpts),
    };

    const transport = protocol === 'https' ? https : http;
    const req = transport.request(options, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 1024 * 1024) chunks.push(chunk);
      });
      res.on('end', () => {
        resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });

    req.on('error', rejectReq);
    req.write(bodyBuffer);
    req.end();
  });
}

function httpPostFileStream(
  url: string,
  filePath: string,
  fileSize: number,
  protocol: 'http' | 'https',
  tlsOpts: TlsOpts,
  onSent?: (bytes: number) => void,
): Promise<HttpResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const parsedUrl = new URL(url);
    const options: https.RequestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Length': String(fileSize),
        'Content-Type': 'application/octet-stream',
      },
      ...buildTlsOptions(protocol, tlsOpts),
    };

    const transport = protocol === 'https' ? https : http;
    const req = transport.request(options, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 1024 * 1024) chunks.push(chunk);
      });
      res.on('end', () => {
        resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });

    req.on('error', rejectReq);
    const stream = createReadStream(filePath);
    let transferred = 0;
    stream.on('data', (chunk) => {
      transferred += chunk.length;
      if (onSent) onSent(transferred);
    });
    stream.on('error', (err) => {
      req.destroy(err);
      rejectReq(err);
    });
    stream.pipe(req);
  });
}
