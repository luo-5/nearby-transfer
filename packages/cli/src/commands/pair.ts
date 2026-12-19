/**
 * `nearby-transfer pair --to <device-id|ip>` — discover a device and explicitly
 * display its fingerprint for out-of-band verification.
 * Automatic unauthenticated pairing is never permitted by `send` or `sync`.
 */

import { parseArgs } from 'node:util';
import { V2Discovery, type DiscoveredPeerEntry } from '@luo-5/core';
import { getDataDir, loadOrCreateDevice, parseCommonOptions } from '../device.js';

export async function pairCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      to: { type: 'string' },
      'data-dir': { type: 'string' },
      timeout: { type: 'string' },
    },
    allowPositionals: true,
  });

  if (!values.to) {
    process.stderr.write('Error: --to <device-id|ip> is required\n');
    process.exit(1);
  }

  const opts = parseCommonOptions(args);
  const device = loadOrCreateDevice(getDataDir(opts.dataDir));

  const discovery = new V2Discovery({
    device,
    port: 0,
    capabilities: ['pairing'],
  });

  let targetPeer: DiscoveredPeerEntry | null = null;
  discovery.on('peer', (peer: DiscoveredPeerEntry) => {
    if (peer.deviceId === values.to || peer.host === values.to) {
      targetPeer = peer;
    }
  });

  discovery.start();
  process.stdout.write('Scanning for devices...\n');

  const timeout = opts.timeout ?? 10000;
  const deadline = Date.now() + timeout;
  while (!targetPeer && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  discovery.stop();

  if (!targetPeer) {
    process.stderr.write(`Device not found: ${values.to}\n`);
    process.exit(1);
  }

  const peer = targetPeer as DiscoveredPeerEntry;
  process.stdout.write(`\nFound device: ${peer.deviceName} (${peer.deviceId})\n`);
  process.stdout.write(`Address: ${peer.host}:${peer.port}\n`);
  process.stdout.write(`Fingerprint: ${peer.fingerprint}\n\n`);
  process.stdout.write(
    'CLI interactive SAS pairing handshake is not yet implemented.\n' +
    'Complete 6-digit SAS verification in the desktop or Android app, then import the verified record into trusted-peers.json.\n' +
    '"send" and "sync" strictly reject untrusted peers.\n',
  );
  process.exitCode = 2;
}
