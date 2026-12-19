/**
 * LocalSend adapter tests: discovery, receiver, sender, type conversion.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { createHash, X509Certificate } from 'node:crypto';
import https from 'node:https';
import { createRequire } from 'node:module';

import {
  LOCALSEND_MULTICAST_ADDRESS,
  LOCALSEND_PORT,
  LOCALSEND_API_PREFIX,
  LOCALSEND_PROTOCOL_VERSION,
  createDeviceInfo,
  LocalSendDiscovery,
  LocalSendReceiver,
  sendFiles,
  buildFileSpec,
  type LocalSendDeviceInfo,
  type LocalSendDevice,
} from '../src/index.js';

test('types: LocalSend protocol constants are correct', () => {
  assert.equal(LOCALSEND_MULTICAST_ADDRESS, '224.0.0.167');
  assert.equal(LOCALSEND_PORT, 53317);
  assert.equal(LOCALSEND_API_PREFIX, '/api/localsend/v2');
  assert.equal(LOCALSEND_PROTOCOL_VERSION, '2.0');
});

test('discovery: createDeviceInfo produces valid announcement', () => {
  const info = createDeviceInfo({
    alias: 'test-device',
    fingerprint: 'abc123',
    port: 53317,
    deviceType: 'desktop',
    protocol: 'http',
  });
  assert.equal(info.alias, 'test-device');
  assert.equal(info.version, '2.0');
  assert.equal(info.fingerprint, 'abc123');
  assert.equal(info.port, 53317);
  assert.equal(info.protocol, 'http');
  assert.equal(info.announce, true);
  assert.equal(info.download, false);
  assert.equal(info.deviceType, 'desktop');
});

test('discovery: createDeviceInfo uses defaults', () => {
  const info = createDeviceInfo({
    alias: 'minimal',
    fingerprint: 'fp',
    port: 8080,
  });
  assert.equal(info.deviceModel, 'Nearby Transfer');
  assert.equal(info.deviceType, 'headless');
  assert.equal(info.protocol, 'http');
});

test('receiver: starts and stops HTTP server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-recv-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0,
      alias: 'test',
      fingerprint: 'test-fp',
      receiveDir: dir,
    });
    await receiver.start();
    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver: /info returns device info', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-info-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0,
      alias: 'test-info',
      fingerprint: 'info-fp',
      receiveDir: dir,
    });
    await receiver.start();
    const address = (receiver as unknown as { server: { address: () => { port: number } } }).server.address();
    const port = address.port;

    const res = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/info`);
    const body = await res.json() as LocalSendDeviceInfo;
    assert.equal(res.status, 200);
    assert.equal(body.alias, 'test-info');
    assert.equal(body.fingerprint, 'info-fp');
    assert.equal(body.version, '2.0');

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver: /register returns device info', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-reg-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0,
      alias: 'test-reg',
      fingerprint: 'reg-fp',
      receiveDir: dir,
    });
    await receiver.start();
    const port = (receiver as unknown as { server: { address: () => { port: number } } }).server.address().port;

    const senderInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sender-fp', port: 12345 });
    const res = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(senderInfo),
    });
    const body = await res.json() as LocalSendDeviceInfo;
    assert.equal(res.status, 200);
    assert.equal(body.alias, 'test-reg');

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver: full upload flow (prepare-upload → upload)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-upload-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0,
      alias: 'upload-test',
      fingerprint: 'upload-fp',
      receiveDir: dir,
    });

    let receivedFile: { fileName: string } | null = null;
    receiver.on('file-received', (info) => { receivedFile = info; });

    await receiver.start();
    const port = (receiver as unknown as { server: { address: () => { port: number } } }).server.address().port;

    // Create a test file
    const testData = Buffer.from('Hello LocalSend!');
    const testSha256 = createHash('sha256').update(testData).digest('hex');
    const tempFile = join(dir, 'source.txt');
    writeFileSync(tempFile, testData);

    // prepare-upload
    const senderInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sfp', port: 12345 });
    const prepareRes = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        info: senderInfo,
        files: { 'file-1': { id: 'file-1', fileName: 'hello.txt', size: testData.length, fileType: 'text', sha256: testSha256 } },
      }),
    });
    const prepareBody = await prepareRes.json() as { sessionId: string; files: Record<string, string> };
    assert.equal(prepareRes.status, 200);
    assert.ok(prepareBody.sessionId);
    assert.ok(prepareBody.files['file-1']);

    // upload
    const uploadRes = await fetch(
      `http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/upload?sessionId=${prepareBody.sessionId}&fileId=file-1&token=${prepareBody.files['file-1']}`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: testData },
    );
    assert.equal(uploadRes.status, 200);

    // Verify file received
    assert.ok(receivedFile);
    assert.equal(receivedFile!.fileName, 'hello.txt');
    const receivedData = readFileSync(join(dir, 'hello.txt'));
    assert.deepEqual(receivedData, testData);

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver: rejects wrong token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-token-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0, alias: 'token-test', fingerprint: 'tfp', receiveDir: dir,
    });
    await receiver.start();
    const port = (receiver as unknown as { server: { address: () => { port: number } } }).server.address().port;

    const senderInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sfp', port: 12345 });
    const prepareRes = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ info: senderInfo, files: { 'f1': { id: 'f1', fileName: 'x.txt', size: 1, fileType: 'file' } } }),
    });
    const prepareBody = await prepareRes.json() as { sessionId: string; files: Record<string, string> };

    const uploadRes = await fetch(
      `http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/upload?sessionId=${prepareBody.sessionId}&fileId=f1&token=wrong-token`,
      { method: 'POST', body: Buffer.from('x') },
    );
    assert.equal(uploadRes.status, 403);

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sender: buildFileSpec creates correct metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-spec-'));
  try {
    const filePath = join(dir, 'test.txt');
    writeFileSync(filePath, 'test content');
    const spec = buildFileSpec(filePath, 'custom-id');
    assert.equal(spec.id, 'custom-id');
    assert.equal(spec.fileName, 'test.txt');
    assert.equal(spec.size, 12);
    assert.match(spec.sha256!, /^[a-f0-9]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sender: sendFiles sends to LocalSendReceiver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-send-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0, alias: 'recv', fingerprint: 'recv-fp', receiveDir: dir,
    });
    await receiver.start();
    const port = (receiver as unknown as { server: { address: () => { port: number } } }).server.address().port;

    // Create source file
    const srcFile = join(dir, 'source.bin');
    const srcData = Buffer.from('send test data');
    writeFileSync(srcFile, srcData);

    const targetDevice: LocalSendDevice = {
      fingerprint: 'recv-fp',
      alias: 'recv',
      host: '127.0.0.1',
      port,
      protocol: 'http',
      deviceType: 'headless',
      deviceModel: 'test',
      version: '2.0',
      download: false,
    };

    const senderInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sender-fp', port: 0 });
    const result = await sendFiles({
      device: targetDevice,
      files: [buildFileSpec(srcFile, 'file-1')],
      senderInfo,
    });

    assert.equal(result.filesSent, 1);
    assert.ok(result.sessionId);

    // Verify received file
    const received = readFileSync(join(dir, 'source.bin'));
    assert.deepEqual(received, srcData);

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver: cancel endpoint removes session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-cancel-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0, alias: 'cancel-test', fingerprint: 'cfp', receiveDir: dir,
    });
    await receiver.start();
    const port = (receiver as unknown as { server: { address: () => { port: number } } }).server.address().port;

    const senderInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sfp', port: 12345 });
    const prepareRes = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ info: senderInfo, files: { 'f1': { id: 'f1', fileName: 'x.txt', size: 1, fileType: 'file' } } }),
    });
    const prepareBody = await prepareRes.json() as { sessionId: string };

    const cancelRes = await fetch(
      `http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/cancel?sessionId=${prepareBody.sessionId}`,
      { method: 'POST' },
    );
    assert.equal(cancelRes.status, 200);

    // Upload should now fail
    const uploadRes = await fetch(
      `http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/upload?sessionId=${prepareBody.sessionId}&fileId=f1&token=any`,
      { method: 'POST', body: Buffer.from('x') },
    );
    assert.equal(uploadRes.status, 403);

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver: security hardening (traversal, invalid fileId, unique dest, approval gate, 413, cancel cleanup)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-sec-'));
  try {
    const receiver = new LocalSendReceiver({
      port: 0,
      alias: 'sec-test',
      fingerprint: 'sec-fp',
      receiveDir: dir,
      onApproval: (_info, files) => !files.some((f) => f.fileName === 'blocked.txt'),
    });
    await receiver.start();
    const port = (receiver as unknown as { server: { address: () => { port: number } } }).server.address().port;
    const senderInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sfp', port: 12345 });

    const badId = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ info: senderInfo, files: { '../evil': { id: '../evil', fileName: 'ok.txt', size: 1, fileType: 'file' } } }),
    });
    assert.equal(badId.status, 400);

    const denied = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ info: senderInfo, files: { 'f1': { id: 'f1', fileName: 'blocked.txt', size: 1, fileType: 'file' } } }),
    });
    assert.equal(denied.status, 403);

    const huge = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ info: senderInfo, pad: 'A'.repeat(1024 * 1024 + 128), files: {} }),
    }).catch(() => ({ status: 413 }));
    assert.equal(huge.status, 413);

    for (const payload of ['first', 'second']) {
      const prep = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ info: senderInfo, files: { 'f1': { id: 'f1', fileName: '../../evil.txt', size: payload.length, fileType: 'file' } } }),
      });
      assert.equal(prep.status, 200);
      const pb = await prep.json() as { sessionId: string; files: Record<string, string> };
      const up = await fetch(
        `http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/upload?sessionId=${pb.sessionId}&fileId=f1&token=${pb.files['f1']}`,
        { method: 'POST', body: Buffer.from(payload) },
      );
      assert.equal(up.status, 200);
    }
    assert.equal(readFileSync(join(dir, 'evil.txt'), 'utf8'), 'first');
    assert.equal(readFileSync(join(dir, 'evil (1).txt'), 'utf8'), 'second');

    const prep2 = await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/prepare-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ info: senderInfo, files: { 'f2': { id: 'f2', fileName: 'tmp.txt', size: 1, fileType: 'file' } } }),
    });
    const pb2 = await prep2.json() as { sessionId: string };
    await fetch(`http://127.0.0.1:${port}${LOCALSEND_API_PREFIX}/cancel?sessionId=${pb2.sessionId}`, { method: 'POST' });
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.localsend-tmp-')).length, 0);

    await receiver.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discovery: ignores malformed and invalid-port UDP packets', () => {
  const disc = new LocalSendDiscovery({ alias: 'me', fingerprint: 'my-fp', port: 53317 });
  const handle = (disc as unknown as { handleMessage: (msg: Buffer, rinfo: { address: string }) => void }).handleMessage.bind(disc);
  handle(Buffer.from('not-json'), { address: '127.0.0.1' });
  handle(Buffer.from(JSON.stringify({ fingerprint: 'p1', alias: 'bad', port: 99999, protocol: 'http' })), { address: '127.0.0.1' });
  handle(Buffer.from(JSON.stringify({ fingerprint: 'p2', alias: 'bad', port: 53317, protocol: 'ftp' })), { address: '127.0.0.1' });
  handle(Buffer.from(JSON.stringify({ fingerprint: 'p3', alias: 'good', port: 53317, protocol: 'http' })), { address: '192.168.1.9' });
  const peers = disc.listPeers();
  assert.equal(peers.length, 1);
  assert.equal(peers[0]!.fingerprint, 'p3');
});

test('sender: HTTPS tlsFingerprintSha256 pins certificate before sending any HTTP request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-ls-pin-'));
  const filePath = join(dir, 'secret.txt');
  writeFileSync(filePath, 'pinned payload');
  const require = createRequire(import.meta.url);
  const certManager = require('../../../src/v2/cert-manager.js') as {
    getOrCreateCert: () => { cert: string; key: string };
  };
  const { cert, key } = certManager.getOrCreateCert();
  const realFp = new X509Certificate(cert).fingerprint256;
  const wrongFp = '00'.repeat(32);

  let serverRequests = 0;
  const server = https.createServer({ cert, key }, (req, res) => {
    serverRequests += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.startsWith(`${LOCALSEND_API_PREFIX}/prepare-upload`)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sessionId: 's1', files: { f1: 't1' } }));
      } else if (req.url?.startsWith(`${LOCALSEND_API_PREFIX}/upload`)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const device: LocalSendDevice = {
    alias: 'pin-peer',
    version: LOCALSEND_PROTOCOL_VERSION,
    deviceModel: 'test',
    deviceType: 'desktop',
    fingerprint: 'fp-pin',
    port,
    protocol: 'https',
    host: '127.0.0.1',
    download: false,
  };
  const senderInfo: LocalSendDeviceInfo = createDeviceInfo({ alias: 'sender', fingerprint: 'sfp', port: 12345 });
  const spec = buildFileSpec(filePath, 'f1');

  try {
    // Mismatched fingerprint MUST reject before any HTTP bytes reach the server.
    await assert.rejects(
      () => sendFiles({ device, files: [spec], senderInfo, tlsFingerprintSha256: wrongFp }),
      /fingerprint mismatch/i,
    );
    assert.equal(serverRequests, 0, 'server must receive 0 HTTP requests on pin mismatch');

    // Matching fingerprint MUST succeed over self-signed HTTPS.
    const result = await sendFiles({ device, files: [spec], senderInfo, tlsFingerprintSha256: realFp });
    assert.equal(result.filesSent, 1);
    assert.equal(serverRequests, 2);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
