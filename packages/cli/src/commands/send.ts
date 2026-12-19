/**
 * `nearby-transfer send <file...> --to <device-id|ip>` — send files to a
 * trusted (paired) device using the v2 encrypted transfer protocol.
 */

import { parseArgs } from 'node:util';
import { existsSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import {
  V2Discovery,
  JsonTrustStore,
  buildTransferSourceManifest,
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

export async function sendCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      to: { type: 'string' },
      'data-dir': { type: 'string' },
      timeout: { type: 'string' },
    },
    allowPositionals: true,
  });

  if (positionals.length === 0) {
    process.stderr.write('Error: at least one file path is required\n');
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

  const filePaths = positionals.map((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) throw new Error(`File not found: ${p}`);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) throw new Error(`Symlinks are not supported: ${p}`);
    if (stat.isDirectory()) throw new Error(`Directories not supported yet: ${p} (use sync --dir)`);
    return abs;
  });

  process.stdout.write(`Sending ${filePaths.length} file(s) to ${values.to}...\n`);
  const sourceManifest = await buildTransferSourceManifest(filePaths);
  const manifest = sourceManifest.manifest;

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
  const sources = sourceManifest.files.map((f) => ({ path: f.path, sourcePath: f.sourcePath, size: f.size, sha256: f.sha256 }));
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
  process.stdout.write(`Starting encrypted transfer to ${peer.deviceName} (${peer.host}:${peer.port})...\n`);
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
    process.stdout.write('\nTransfer completed successfully!\n');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Transfer failed: ${msg}\n`);
    process.exit(1);
  }
}
