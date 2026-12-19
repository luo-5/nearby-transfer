'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const https = require('node:https');
const { DesktopLibraryService } = require('../src/v2/desktop-library-service');
const certManager = require('../src/v2/cert-manager');

class MutablePeerStore {
  constructor(peers = {}) {
    this.peers = new Map(Object.entries(peers));
  }
  getPeer(id) {
    return this.peers.get(id) || null;
  }
}

function httpsReq(options, body = null, ca = undefined) {
  return new Promise((resolve, reject) => {
    const req = https.request({ ...options, ...(ca ? { ca } : {}) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-webdav-sec-'));
  const shareDir = path.join(tmp, 'share');
  const outsideFile = path.join(tmp, 'outside.txt');
  fs.mkdirSync(shareDir);
  fs.writeFileSync(outsideFile, 'secret');
  fs.writeFileSync(path.join(shareDir, 'notes..txt'), 'double-dot-name');
  fs.writeFileSync(path.join(shareDir, 'hello.txt'), '0123456789');

  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(tmp, 'non-existent-outside.txt'), path.join(shareDir, 'dangling-link'));
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / symlink privilege may reject symlink creation.
  }

  const peerStore = new MutablePeerStore({
    'peer-rw': {
      deviceId: 'peer-rw',
      isTrusted: () => true,
      permissions: { libraryRead: true, libraryUpload: true, transfer: true },
    },
  });

  const service = new DesktopLibraryService({
    trustedPeerStore: peerStore,
    shares: [{ id: 'default-share', name: 'Shared', localPath: shareDir, readOnly: false }],
  });

  // 1. Port conflict fallback leaves service stopped cleanly.
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '0.0.0.0', r));
  const busyPort = blocker.address().port;
  await assert.rejects(() => service.start(busyPort));
  assert.equal(service.getStatus().running, false);
  assert.equal(service.server, null);
  blocker.close();

  const port = await service.start(0);
  assert.ok(port > 0);
  const { cert: serverCertPem } = certManager.getOrCreateCert();
  const token = service.createSessionToken('peer-rw');

  try {
    // 2. /api/shares does not leak localPath.
    const sharesRes = await httpsReq({
      hostname: '127.0.0.1', port, path: '/api/shares', method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    }, null, serverCertPem);
    assert.equal(sharesRes.statusCode, 200);
    assert.equal(sharesRes.body.includes(shareDir), false, '/api/shares must not expose localPath');

    // 3. Filename containing double dots ("notes..txt") is allowed.
    const dotRes = await httpsReq({
      hostname: '127.0.0.1', port, path: '/webdav/default-share/notes..txt', method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    }, null, serverCertPem);
    assert.equal(dotRes.statusCode, 200);
    assert.equal(dotRes.body, 'double-dot-name');

    // 4. DELETE share root is forbidden and does not delete shareDir.
    const delRoot = await httpsReq({
      hostname: '127.0.0.1', port, path: '/webdav/default-share/', method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }, null, serverCertPem);
    assert.equal(delRoot.statusCode, 403);
    assert.equal(fs.existsSync(shareDir), true);

    // 5. Self-recursive COPY is rejected.
    fs.mkdirSync(path.join(shareDir, 'dir'));
    const selfCopy = await httpsReq({
      hostname: '127.0.0.1', port, path: '/webdav/default-share/dir/', method: 'COPY',
      headers: {
        Authorization: `Bearer ${token}`,
        Destination: `https://127.0.0.1:${port}/webdav/default-share/dir/sub/`,
      },
    }, null, serverCertPem);
    assert.equal(selfCopy.statusCode, 403);

    // 6. Malformed Destination header returns 400 instead of crashing.
    const badDest = await httpsReq({
      hostname: '127.0.0.1', port, path: '/webdav/default-share/hello.txt', method: 'COPY',
      headers: { Authorization: `Bearer ${token}`, Destination: 'http://[invalid' },
    }, null, serverCertPem);
    assert.equal(badDest.statusCode, 400);

    // 7. Dangling symlink outside share is rejected if symlink supported.
    if (symlinkCreated) {
      const symRes = await httpsReq({
        hostname: '127.0.0.1', port, path: '/webdav/default-share/dangling-link', method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': 3 },
      }, 'abc', serverCertPem);
      assert.ok(symRes.statusCode === 403 || symRes.statusCode === 400, `Expected 403/400 for dangling symlink, got ${symRes.statusCode}`);
    }

    // 8. Suffix Range header returns 206.
    const rangeRes = await httpsReq({
      hostname: '127.0.0.1', port, path: '/webdav/default-share/hello.txt', method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=-4' },
    }, null, serverCertPem);
    assert.equal(rangeRes.statusCode, 206);
    assert.equal(rangeRes.body, '6789');

    // 9. addShare broadcasts proper two-argument SSE event; active SSE does not deadlock stop().
    let sseData = '';
    const sseReq = https.request({
      hostname: '127.0.0.1', port, path: '/api/events', method: 'GET', ca: serverCertPem,
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    });
    await new Promise((resolve, reject) => {
      sseReq.on('response', (res) => {
        res.on('data', (chunk) => {
          sseData += chunk.toString('utf8');
          if (sseData.includes('share-updated')) resolve();
        });
        setTimeout(() => service.addShare({ id: 'extra', name: 'Extra', localPath: path.join(shareDir, 'dir'), readOnly: true }), 50);
      });
      sseReq.on('error', reject);
      sseReq.end();
    });
    assert.equal(sseData.includes('[object Object]'), false);
    assert.equal(sseData.includes('event: share-updated'), true);

    // 10. Permission downgrade immediately invalidates old token write access.
    peerStore.peers.set('peer-rw', {
      deviceId: 'peer-rw',
      isTrusted: () => true,
      permissions: { libraryRead: true, libraryUpload: false, transfer: true },
    });
    const downgradedPut = await httpsReq({
      hostname: '127.0.0.1', port, path: '/webdav/default-share/denied.txt', method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Length': 2 },
    }, 'hi', serverCertPem);
    assert.equal(downgradedPut.statusCode, 403);

    // 11. stop() completes rapidly even while SSE client is open.
    const t0 = Date.now();
    await service.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `stop() took too long with active SSE: ${elapsed}ms`);
    sseReq.destroy();
  } finally {
    await service.stop().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('webdav-security-regression-smoke: PASS');
}

main().catch((err) => {
  console.error('webdav-security-regression-smoke: FAIL', err);
  process.exit(1);
});
