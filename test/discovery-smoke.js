const assert = require('assert');
const crypto = require('crypto');
const { Discovery, announcementSigningPayload } = require('../src/core/discovery');
const { fingerprintFor } = require('../src/core/crypto');

function createKeyPair(type) {
  return crypto.generateKeyPairSync(type, {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

function deviceIdFor(signingPublicKey) {
  return crypto.createHash('sha256').update(signingPublicKey).digest('hex').slice(0, 16);
}

function signPayload(payload, privateKeyPem) {
  const copy = Object.assign({}, payload);
  copy.signature = crypto.sign(
    null,
    Buffer.from(announcementSigningPayload(copy), 'utf8'),
    crypto.createPrivateKey(privateKeyPem)
  ).toString('base64');
  return copy;
}

function createAnnouncement() {
  const signing = createKeyPair('ed25519');
  const encryption = createKeyPair('x25519');
  const payload = {
    app: 'nearby-transfer',
    protocolVersion: 1,
    type: 'announce',
    deviceId: deviceIdFor(signing.publicKey),
    deviceName: 'Test sender',
    port: 47778,
    signingPublicKey: signing.publicKey,
    encryptionPublicKey: encryption.publicKey,
    fingerprint: fingerprintFor(signing.publicKey),
    timestamp: Date.now()
  };
  return { payload: signPayload(payload, signing.privateKey), signingPrivateKey: signing.privateKey };
}

function createDiscovery() {
  return new Discovery({
    device: { deviceId: 'local-device-id' },
    port: 47779
  });
}

function deliver(discovery, payload) {
  discovery._handleMessage(Buffer.from(JSON.stringify(payload)), { address: '127.0.0.1' });
}

function main() {
  const discovery = createDiscovery();
  const { payload: accepted, signingPrivateKey } = createAnnouncement();
  let peerEvents = 0;
  discovery.on('peer', () => { peerEvents += 1; });

  deliver(discovery, accepted);
  assert.strictEqual(peerEvents, 1);
  assert.deepStrictEqual(discovery.getPeer(accepted.deviceId).port, accepted.port);

  // MITM attack: attacker replaces encryptionPublicKey while keeping deviceId/fingerprint/signature
  const attackerEnc = createKeyPair('x25519');
  const mitm = Object.assign({}, accepted, { encryptionPublicKey: attackerEnc.publicKey });
  deliver(discovery, mitm);
  assert.strictEqual(peerEvents, 1);
  assert.strictEqual(discovery.getPeer(accepted.deviceId).encryptionPublicKey, accepted.encryptionPublicKey);

  // Replay attack: stale timestamp=0 even with valid signature must be rejected
  const stale = signPayload(Object.assign({}, accepted, { timestamp: 0 }), signingPrivateKey);
  deliver(discovery, stale);
  assert.strictEqual(peerEvents, 1);

  // Unsigned payload must be rejected
  const unsigned = Object.assign({}, accepted);
  delete unsigned.signature;
  deliver(discovery, unsigned);
  assert.strictEqual(peerEvents, 1);

  const x25519SigningKey = accepted.encryptionPublicKey;
  const wrongSigningKeyType = Object.assign({}, accepted, {
    deviceId: deviceIdFor(x25519SigningKey),
    signingPublicKey: x25519SigningKey,
    fingerprint: fingerprintFor(x25519SigningKey)
  });
  for (const invalidPayload of [
    null,
    [],
    Object.assign({}, accepted, { port: 0 }),
    Object.assign({}, accepted, { port: 65536 }),
    Object.assign({}, accepted, { port: '47778' }),
    Object.assign({}, accepted, { deviceName: 123 }),
    Object.assign({}, accepted, { deviceName: '   ' }),
    Object.assign({}, accepted, { deviceName: 'a'.repeat(129) }),
    Object.assign({}, accepted, { fingerprint: '' }),
    wrongSigningKeyType,
    Object.assign({}, accepted, { encryptionPublicKey: accepted.signingPublicKey }),
    Object.assign({}, accepted, { encryptionPublicKey: 'not a public key' })
  ]) {
    assert.doesNotThrow(() => deliver(discovery, invalidPayload));
    assert.strictEqual(peerEvents, 1);
  }

  assert.doesNotThrow(() => discovery._handleMessage(Buffer.from('null'), { address: '127.0.0.1' }));
  assert.doesNotThrow(() => discovery._handleMessage('not a buffer', { address: '127.0.0.1' }));
  deliver(discovery, Object.assign({}, accepted, { padding: 'a'.repeat(17 * 1024) }));
  assert.strictEqual(peerEvents, 1);
}

main();
