const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createKeyPair, createX25519KeyPair, fingerprintFor } = require('./crypto');

const CONFIG_FILE = 'device.json';

function writeJsonAtomic(filePath, data) {
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
    throw err;
  }
}

function loadOrCreateDevice(userDataDir) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const configPath = path.join(userDataDir, CONFIG_FILE);

  if (fs.existsSync(configPath)) {
    try {
      const device = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (device && typeof device === 'object' && device.deviceId && device.signingPrivateKey && device.encryptionPrivateKey) {
        return Object.assign({}, device, { configPath });
      }
      throw new Error('Incomplete device config');
    } catch (_) {
      const backupPath = `${configPath}.corrupt.${Date.now()}`;
      try { fs.copyFileSync(configPath, backupPath); } catch (_e) {}
    }
  }

  const signing = createKeyPair('ed25519');
  const encryption = createX25519KeyPair();
  const deviceId = crypto.createHash('sha256').update(signing.publicKey).digest('hex').slice(0, 16);
  const device = {
    version: 1,
    deviceId,
    deviceName: os.hostname(),
    signingPublicKey: signing.publicKey,
    signingPrivateKey: signing.privateKey,
    encryptionPublicKey: encryption.publicKey,
    encryptionPrivateKey: encryption.privateKey,
    fingerprint: fingerprintFor(signing.publicKey)
  };

  writeJsonAtomic(configPath, device);
  return Object.assign({}, device, { configPath });
}

function updateDeviceConfig(device, updates) {
  if (!device || !device.configPath) {
    throw new Error('Missing device config path');
  }
  const next = Object.assign({}, device, updates);
  const stored = Object.assign({}, next);
  delete stored.configPath;
  writeJsonAtomic(device.configPath, stored);
  Object.assign(device, updates);
  return next;
}

function toPublicDevice(device, port) {
  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    fingerprint: device.fingerprint,
    signingPublicKey: device.signingPublicKey,
    encryptionPublicKey: device.encryptionPublicKey,
    port
  };
}

module.exports = {
  loadOrCreateDevice,
  updateDeviceConfig,
  toPublicDevice
};
