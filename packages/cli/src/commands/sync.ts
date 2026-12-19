/**
 * `nearby-transfer sync --dir <directory> --to <device-id|ip>` — recursively
 * sync a directory to a trusted (paired) device using the v2 encrypted protocol.
 */

import { parseArgs } from 'node:util';
import { readdirSync, lstatSync, existsSync, createReadStream } from 'node:fs';
import { resolve, relative, sep, join } from 'node:path';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  V2Discovery,
  JsonTrustStore,
  createTransferManifest,
  createDesktopTransferExecutor,
  JOB_DIRECTION,
  JOB_STATUS,
  SOURCE_MAPPING_STATUS,
  type DiscoveredPeerEntry,
  type TransferJob,
  type OutgoingCheckpoint,
  type ExecutorDiscoveredPeer,
} from '@luo-5/core';
import { getDataDir, loadOrCreateDevice, parseCommonOptions } from '../device.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function rawEd25519ToPem(raw: Uint8Array): string {
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]);
  const b64 = der.toString('base64');
  return `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
}

export interface ScanResult {
  relativePath: string;
  absolutePath: string;
  size: number;
  mtimeMs: number;
}

export function scanDirectory(root: string): ScanResult[] {
  const results: ScanResult[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const stat = lstatSync(fullPath);
        results.push({
          relativePath: relative(root, fullPath).split(sep).join('/'),
          absolutePath: fullPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
  walk(root);
  return results;
}

async function computeFileHash(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function syncCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      dir: { type: 'string' },
      to: { type: 'string' },
      'data-dir': { type: 'string' },
      timeout: { type: 'string' },
    },
    allowPositionals: true,
  });

  if (!values.dir) {
    process.stderr.write('Error: --dir <directory> is required\n');
    process.exit(1);
  }
  if (!values.to) {
    process.stderr.write('Error: --to <device-id|ip> is required\n');
    process.exit(1);
  }

  const opts = parseCommonOptions(args);
  const dataDir = getDataDir(opts.dataDir);
  const device = loadOrCreateDevice(dataDir);
  const trustStore = new JsonTrustStore(dataDir);

  const rootDir = resolve(values.dir);
  if (!existsSync(rootDir) || !lstatSync(rootDir).isDirectory()) {
    process.stderr.write(`Error: directory not found: ${values.dir}\n`);
    process.exit(1);
  }

  const scanResults = scanDirectory(rootDir);
  if (scanResults.length === 0) {
    process.stderr.write('Error: directory is empty\n');
    process.exit(1);
  }

  const entries = [];
  const sources = [];
  for (const file of scanResults) {
    const sha256 = await computeFileHash(file.absolutePath);
    entries.push({ kind: 'file' as const, path: file.relativePath, size: file.size, sha256 });
    sources.push({ path: file.relativePath, sourcePath: file.absolutePath, size: file.size, sha256 });
  }
  const manifest = createTransferManifest({ entries });

  const discovery = new V2Discovery({
    device,
    port: 0,
    capabilities: ['pairing', 'transfer'],
  });

  let targetPeer: DiscoveredPeerEntry | null = null;
  discovery.on('peer', (peer: DiscoveredPeerEntry) => {
    if (peer.deviceId === values.to || peer.host === values.to) {
      targetPeer = peer;
    }
  });

  discovery.start();
  const timeout = opts.timeout ?? 15000;
  const deadline = Date.now() + timeout;
  while (!targetPeer && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  discovery.stop();

  if (!targetPeer) {
    process.stderr.write(`Device not found: ${values.to}\n`);
    process.exit(1);
  }

  const peer = targetPeer as DiscoveredPeerEntry;
  const trustRecord = await trustStore.get(peer.deviceId);
  if (!trustRecord) {
    process.stderr.write(
      `Error: Device ${peer.deviceName} (${peer.deviceId}) is not trusted yet. Pair it first with "nearby-transfer pair --to ${peer.deviceId}".\n`,
    );
    process.exit(1);
  }
  const pinnedSigningPem = rawEd25519ToPem(trustRecord.signingPublicKey);
  if (peer.signingPublicKey && peer.signingPublicKey !== pinnedSigningPem) {
    process.stderr.write(`Error: Signing key mismatch for trusted peer ${peer.deviceId}. Refusing to connect.\n`);
    process.exit(1);
  }

  const now = Date.now();
  const checkpoint: OutgoingCheckpoint = {
    taskId: manifest.taskId,
    senderDeviceId: device.deviceId,
    receiverDeviceId: peer.deviceId,
    manifestHash: manifest.taskId,
    files: sources.map((f) => ({ path: f.path, size: f.size, committedOffset: 0, completed: false })),
    nextSequence: 0,
    totalTransferred: 0,
    issuedAt: now,
  };
  const job: TransferJob & { sourceMappingStatus: string; progress: { transferredBytes: number } } = {
    taskId: manifest.taskId,
    peerDeviceId: peer.deviceId,
    direction: JOB_DIRECTION.OUTGOING,
    status: JOB_STATUS.TRANSFERRING,
    manifest,
    sources,
    sourceMappingStatus: SOURCE_MAPPING_STATUS.AVAILABLE,
    progress: { transferredBytes: 0 },
    createdAt: now,
    updatedAt: now,
    errorMessage: null,
    diagnosticCode: null,
    files: sources.map((f) => ({ path: f.path, transferredBytes: 0 })),
    outgoingCheckpoint: checkpoint,
  };

  const lanPeer: ExecutorDiscoveredPeer = {
    deviceId: peer.deviceId,
    deviceName: peer.deviceName,
    fingerprint: peer.fingerprint,
    signingPublicKey: pinnedSigningPem,
    encryptionPublicKey: peer.encryptionPublicKey,
    host: peer.host,
    port: peer.port,
  };

  const controller = new AbortController();
  process.stdout.write(`Starting encrypted sync to ${peer.deviceName} (${peer.deviceId})...\n`);
  try {
    const executor = await createDesktopTransferExecutor({
      job,
      checkpoint,
      signal: controller.signal,
      commitRemoteCheckpoint: (cp) => {
        job.progress.transferredBytes = cp.totalTransferred;
        job.updatedAt = Date.now();
        return cp;
      },
      localDevice: {
        deviceId: device.deviceId,
        signingPrivateKey: device.signingPrivateKey,
        signingPublicKey: device.signingPublicKey,
      },
      trustedPeerStore: {
        getTrustedPeer: (id: string) => {
          if (id !== peer.deviceId) return null;
          return {
            identity: {
              deviceId: peer.deviceId,
              deviceName: trustRecord.name,
              fingerprint: peer.fingerprint,
              signingPublicKey: pinnedSigningPem,
              encryptionPublicKey: peer.encryptionPublicKey,
            },
            permissions: { transfer: true },
            revokedAt: null,
          };
        },
      },
      lanService: {
        listPeers: () => [lanPeer],
      },
    });
    await executor.done;
    process.stdout.write('\nSync completed successfully!\n');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Sync failed: ${msg}\n`);
    process.exit(1);
  }
}
