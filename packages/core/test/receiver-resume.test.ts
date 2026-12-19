import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTransferReceiver,
  createDesktopTransferExecutor,
  createTransferManifest,
  JOB_DIRECTION,
  JOB_STATUS,
  SOURCE_MAPPING_STATUS,
  saveResumeState,
  loadResumeState,
  WireFrameDecoder,
  TYPE_TRANSFER_RESUME,
  decodeTransferMessage,
  verifyTransferMessage,
  planReceiveTargets,
  DEFAULT_CHUNK_SIZE,
  type TransferJob,
  type OutgoingCheckpoint,
} from '../src/index.js';

function generateKeyPems() {
  const signing = crypto.generateKeyPairSync('ed25519');
  const encryption = crypto.generateKeyPairSync('x25519');
  const spkiSign = signing.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const deviceId = crypto.createHash('sha256').update(spkiSign).digest('hex').slice(0, 16);
  const fingerprint = crypto
    .createHash('sha256')
    .update(spkiSign)
    .digest('hex')
    .slice(0, 12)
    .match(/.{2}/g)!
    .join('-');
  return {
    deviceId,
    fingerprint,
    signingPublicKeyPem: signing.publicKey.export({ type: 'spki', format: 'pem' }) as string,
    signingPrivateKeyPem: signing.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    encryptionPublicKeyPem: encryption.publicKey.export({ type: 'spki', format: 'pem' }) as string,
    encryptionPrivateKeyPem: encryption.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

describe('v2 receiver resume & cleanup', () => {
  it('emits non-zero TRANSFER_RESUME checkpoint from resumeStateDir and completes transfer', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-v2-resume-'));
    const srcDir = path.join(tmp, 'src');
    const recvDir = path.join(tmp, 'recv');
    const resumeDir = path.join(tmp, 'resume');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(recvDir, { recursive: true });
    fs.mkdirSync(resumeDir, { recursive: true });

    const payload = crypto.randomBytes(DEFAULT_CHUNK_SIZE * 2 + 123);
    const filePath = path.join(srcDir, 'sample.bin');
    fs.writeFileSync(filePath, payload);
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

    const sender = generateKeyPems();
    const receiver = generateKeyPems();

    const taskId = crypto.randomBytes(16).toString('base64url');
    const manifest = createTransferManifest({
      taskId,
      conflictStrategy: 'auto-rename',
      entries: [{ kind: 'file', path: 'sample.bin', size: payload.length, sha256 }],
    });

    // Pre-populate staging + resume checkpoint as if chunk 0 already committed before disconnect.
    const plan = await planReceiveTargets({ manifest, receiveRoot: recvDir });
    const target = plan.targets.find((t) => t.kind === 'file')!;
    fs.writeFileSync(target.stagingPath, payload.subarray(0, DEFAULT_CHUNK_SIZE));
    saveResumeState(resumeDir, {
      taskId,
      files: [{ path: 'sample.bin', committedOffset: DEFAULT_CHUNK_SIZE, completed: false }],
      nextSequence: 1,
      totalTransferred: DEFAULT_CHUNK_SIZE,
      updatedAt: Date.now(),
    });

    let observedResumeOffset = -1;
    let observedNextSequence = -1;
    let commitCount = 0;
    let receiverDone: Promise<void> | undefined;

    const server = net.createServer(async (socket) => {
      const rx = await createTransferReceiver({
        socket,
        receiveDir: recvDir,
        resumeStateDir: resumeDir,
        localDeviceId: receiver.deviceId,
        localSigningPrivateKey: receiver.signingPrivateKeyPem,
        localEncryptionPrivateKey: receiver.encryptionPrivateKeyPem,
        lookupPeer: (deviceId) =>
          deviceId === sender.deviceId ? { signingPublicKey: sender.signingPublicKeyPem, deviceName: 'Sender' } : null,
      });
      receiverDone = rx.done;
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const now = Date.now();
      const sources = [{ path: 'sample.bin', sourcePath: filePath, size: payload.length, sha256 }];
      const checkpoint: OutgoingCheckpoint = {
        taskId,
        senderDeviceId: sender.deviceId,
        receiverDeviceId: receiver.deviceId,
        manifestHash: taskId,
        files: [{ path: 'sample.bin', size: payload.length, committedOffset: 0, completed: false }],
        nextSequence: 0,
        totalTransferred: 0,
        issuedAt: now,
      };
      const job: TransferJob & { sourceMappingStatus: string; progress: { transferredBytes: number } } = {
        taskId,
        peerDeviceId: receiver.deviceId,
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
        files: [{ path: 'sample.bin', transferredBytes: 0 }],
        outgoingCheckpoint: checkpoint,
      };

      const executor = await createDesktopTransferExecutor({
        job,
        checkpoint,
        signal: new AbortController().signal,
        commitRemoteCheckpoint: (cp) => {
          commitCount += 1;
          if (observedNextSequence === -1) {
            observedNextSequence = cp.nextSequence;
            observedResumeOffset = cp.files[0]?.committedOffset ?? -1;
          }
          job.progress.transferredBytes = cp.totalTransferred;
          job.updatedAt = Date.now();
          return cp;
        },
        localDevice: {
          deviceId: sender.deviceId,
          signingPublicKey: sender.signingPublicKeyPem,
          signingPrivateKey: sender.signingPrivateKeyPem,
        },
        trustedPeerStore: {
          getTrustedPeer: (deviceId: string) =>
            deviceId === receiver.deviceId
              ? {
                  identity: {
                    deviceId: receiver.deviceId,
                    deviceName: 'Receiver',
                    fingerprint: receiver.fingerprint,
                    signingPublicKey: receiver.signingPublicKeyPem,
                    encryptionPublicKey: receiver.encryptionPublicKeyPem,
                  },
                  permissions: { transfer: true },
                  revokedAt: null,
                }
              : null,
        },
        lanService: {
          listPeers: () => [
            {
              deviceId: receiver.deviceId,
              deviceName: 'Receiver',
              fingerprint: receiver.fingerprint,
              signingPublicKey: receiver.signingPublicKeyPem,
              encryptionPublicKey: receiver.encryptionPublicKeyPem,
              host: '127.0.0.1',
              port,
            },
          ],
        },
        connector: async () => {
          const sock = net.createConnection({ host: '127.0.0.1', port });
          await new Promise<void>((resolve, reject) => {
            sock.once('connect', () => resolve());
            sock.once('error', reject);
          });
          return sock;
        },
      });

      await executor.done;
      if (receiverDone) await receiverDone;

      // Chunk 0 (DEFAULT_CHUNK_SIZE) was skipped; first progress ACK is chunk 1 (nextSequence=2),
      // so only 2 chunks (chunk 1 + final partial chunk 2) were transmitted instead of 3.
      assert.equal(commitCount, 2);
      assert.equal(observedNextSequence, 2);
      assert.equal(observedResumeOffset, DEFAULT_CHUNK_SIZE * 2);
      assert.equal(loadResumeState(resumeDir, taskId), null);
      const finalFile = path.join(recvDir, 'sample.bin');
      assert.equal(Buffer.compare(fs.readFileSync(finalFile), payload), 0);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
