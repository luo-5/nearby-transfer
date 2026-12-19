/**
 * `nearby-transfer receive --dir <directory>` — start a TCP server that
 * receives encrypted file transfers from trusted peers with connection limits,
 * dynamic trust lookup, resume persistence, and clean shutdown.
 */

import { parseArgs } from 'node:util';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { Buffer } from 'node:buffer';
import {
  V2Discovery,
  JsonTrustStore,
  createTransferReceiver,
} from '@luo-5/core';
import { getDataDir, loadOrCreateDevice, parseCommonOptions } from '../device.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_ACTIVE_CONNECTIONS = 16;

function rawEd25519ToPem(raw: Uint8Array): string {
  if (raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]);
  const b64 = der.toString('base64');
  return `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
}

export async function receiveCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      dir: { type: 'string' },
      'data-dir': { type: 'string' },
      port: { type: 'string' },
    },
    allowPositionals: true,
  });

  if (!values.dir) {
    process.stderr.write('Error: --dir <directory> is required\n');
    process.exit(1);
  }

  const opts = parseCommonOptions(args);
  const receiveDir = resolve(values.dir);
  mkdirSync(receiveDir, { recursive: true });

  const dataDir = getDataDir(opts.dataDir);
  const device = loadOrCreateDevice(dataDir);
  const trustStore = new JsonTrustStore(dataDir);
  const resumeStateDir = join(dataDir, 'resume-state');

  const initialPeers = await trustStore.load();
  process.stdout.write(`Receiving files into: ${receiveDir}\n`);
  process.stdout.write(`Device: ${device.deviceName} (${device.deviceId})\n`);
  process.stdout.write(`Fingerprint: ${device.fingerprint}\n`);
  process.stdout.write(`Trusted peers: ${initialPeers.length}\n\n`);

  const activeSockets = new Set<Socket>();
  const server = createServer(async (socket: Socket) => {
    if (activeSockets.size >= MAX_ACTIVE_CONNECTIONS) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));

    const remoteAddr = `${socket.remoteAddress}:${socket.remotePort}`;
    process.stdout.write(`\n[connect] ${remoteAddr}\n`);

    // Refresh trust records dynamically on each incoming connection so newly paired
    // or revoked peers take effect without restarting the daemon.
    const latestPeers = await trustStore.load().catch(() => []);
    const peerMap = new Map<string, { signingPublicKey: string; deviceName?: string }>();
    for (const peer of latestPeers) {
      peerMap.set(peer.deviceId, {
        signingPublicKey: rawEd25519ToPem(peer.signingPublicKey),
        deviceName: peer.name,
      });
    }

    try {
      const receiver = await createTransferReceiver({
        socket,
        receiveDir,
        resumeStateDir,
        localDeviceId: device.deviceId,
        localSigningPrivateKey: device.signingPrivateKey,
        localEncryptionPrivateKey: device.encryptionPrivateKey,
        lookupPeer: (deviceId: string) => peerMap.get(deviceId) ?? null,
      });

      receiver.done.then(() => {
        process.stdout.write(`[done] Transfer completed from ${remoteAddr}\n`);
      }).catch((error: Error) => {
        process.stderr.write(`[error] Transfer failed from ${remoteAddr}: ${error.message}\n`);
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[error] Receiver setup failed from ${remoteAddr}: ${msg}\n`);
      socket.destroy();
    }
  });

  server.on('error', (error: Error) => {
    process.stderr.write(`Server error: ${error.message}\n`);
  });

  const listenPort = opts.port ?? 0;
  await new Promise<void>((resolveListen) => {
    server.listen(listenPort, '0.0.0.0', () => resolveListen());
  });
  const actualPort = (server.address() as { port: number }).port;

  const discovery = new V2Discovery({
    device,
    port: actualPort,
    capabilities: ['pairing', 'transfer'],
  });

  discovery.on('peer', (peer) => {
    process.stdout.write(`[discover] ${peer.deviceName} (${peer.deviceId}) at ${peer.host}:${peer.port}\n`);
  });
  discovery.on('error', (error: Error) => {
    process.stderr.write(`Discovery error: ${error.message}\n`);
  });
  discovery.start();

  process.stdout.write(`Listening on port ${actualPort}...\n`);
  process.stdout.write('Waiting for incoming transfers (Ctrl+C to stop)\n\n');

  await new Promise<void>((resolveStop) => {
    const shutdown = () => {
      process.stdout.write('\nStopping...\n');
      discovery.stop();
      for (const s of activeSockets) s.destroy();
      server.close(() => resolveStop());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
