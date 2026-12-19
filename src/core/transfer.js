const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const {
  EncryptFrameStream,
  createX25519KeyPair,
  deriveTransferKey,
  signTransferRequest,
  sha256File
} = require('./crypto');

const FILE_STREAM_CHUNK_BYTES = 1024 * 1024;
const PROGRESS_MIN_BYTES = 1024 * 1024;
const PROGRESS_MIN_MS = 250;
const UPLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_JSON_RESPONSE_BYTES = 1024 * 1024;
const HASH_CACHE_MAX_ENTRIES = 128;
const sha256Cache = new Map();

async function cachedSha256File(filePath, stat) {
  const key = `${path.resolve(filePath)}|${stat.size}|${stat.mtimeMs}`;
  if (sha256Cache.has(key)) {
    const val = sha256Cache.get(key);
    sha256Cache.delete(key);
    sha256Cache.set(key, val);
    return val;
  }
  const digest = await sha256File(filePath);
  if (sha256Cache.size >= HASH_CACHE_MAX_ENTRIES) {
    const oldest = sha256Cache.keys().next().value;
    if (oldest) sha256Cache.delete(oldest);
  }
  sha256Cache.set(key, digest);
  return digest;
}

async function sendFile(options) {
  const peer = options.peer;
  const filePath = options.filePath;
  const device = options.device;
  const onTransferEvent = options.onTransferEvent || (() => {});

  if (!peer) {
    throw new Error('Missing target peer');
  }
  const stat = await fs.promises.lstat(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error('Symlinked files cannot be sent');
  }
  if (!stat.isFile()) {
    throw new Error('Only regular files can be sent');
  }

  const transferId = createTransferId();
  const fileName = path.basename(filePath);
  const fileSha256 = await cachedSha256File(filePath, stat);
  const ephemeral = createX25519KeyPair();
  const key = deriveTransferKey(ephemeral.privateKey, peer.encryptionPublicKey, transferId);
  const file = {
    name: fileName,
    size: stat.size,
    sha256: fileSha256
  };

  onTransferEvent({
    transferId,
    direction: 'send',
    status: 'requesting',
    peer,
    file,
    bytes: 0,
    total: stat.size
  });

  let sent = 0;
  let readStream = null;
  let clientRequest = null;
  let isCancelled = false;
  let isPaused = false;

  const controller = {
    transferId,
    cancel: () => {
      isCancelled = true;
      if (readStream) {
        try { readStream.destroy(new Error('用户已主动取消传输')); } catch (_) {}
      }
      if (clientRequest) {
        try { clientRequest.destroy(new Error('用户已主动取消传输')); } catch (_) {}
      }
      onTransferEvent({
        transferId,
        direction: 'send',
        status: 'cancelled',
        peer,
        file,
        bytes: sent,
        total: stat.size,
        error: '用户已主动取消传输'
      });
    },
    pause: () => {
      if (isCancelled || isPaused) return;
      isPaused = true;
      if (readStream && !readStream.isPaused()) {
        readStream.pause();
      }
      onTransferEvent({
        transferId,
        direction: 'send',
        status: 'paused',
        peer,
        file,
        bytes: sent,
        total: stat.size
      });
    },
    resume: () => {
      if (isCancelled || !isPaused) return;
      isPaused = false;
      if (readStream && readStream.isPaused()) {
        readStream.resume();
      }
      onTransferEvent({
        transferId,
        direction: 'send',
        status: 'sending',
        peer,
        file,
        bytes: sent,
        total: stat.size
      });
    }
  };

  if (typeof options.onTransferInit === 'function') {
    options.onTransferInit(controller);
  }

  try {
    const requestPayload = {
      protocolVersion: 1,
      transferId,
      sender: {
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        fingerprint: device.fingerprint,
        signingPublicKey: device.signingPublicKey
      },
      file,
      senderEphemeralPublicKey: ephemeral.publicKey
    };
    requestPayload.signature = signTransferRequest(requestPayload, device.signingPrivateKey);

    const decision = await postJson(peer, '/transfer/request', requestPayload, 120000);

    if (isCancelled) {
      throw new Error('用户已主动取消传输');
    }

    if (!decision.accepted) {
      const rejectReason = decision.error || 'Receiver rejected the transfer';
      onTransferEvent({
        transferId,
        direction: 'send',
        status: 'rejected',
        peer,
        file,
        bytes: 0,
        total: stat.size,
        error: rejectReason
      });
      throw new TransferRejectedError(rejectReason);
    }

    const shouldEmitProgress = createProgressLimiter();
    const progress = new Transform({
      transform: (chunk, _encoding, callback) => {
        if (isCancelled) {
          callback(new Error('用户已主动取消传输'));
          return;
        }
        sent += chunk.length;
        if (!isPaused && shouldEmitProgress(chunk.length, sent, stat.size)) {
          onTransferEvent({
            transferId,
            direction: 'send',
            status: 'sending',
            peer,
            file,
            bytes: sent,
            total: stat.size
          });
        }
        callback(null, chunk);
      }
    });

    readStream = fs.createReadStream(filePath, { highWaterMark: FILE_STREAM_CHUNK_BYTES });
    if (isPaused) {
      readStream.pause();
    }

    const result = await postStreamPipeline(
      peer,
      `/transfer/upload/${encodeURIComponent(transferId)}`,
      [
        readStream,
        progress,
        new EncryptFrameStream(key)
      ],
      {
        'content-type': 'application/octet-stream'
      },
      UPLOAD_IDLE_TIMEOUT_MS,
      (req) => { clientRequest = req; }
    );

    if (!isCancelled) {
      onTransferEvent({
        transferId,
        direction: 'send',
        status: 'completed',
        peer,
        file,
        bytes: sent,
        total: stat.size
      });
    }

    return result;
  } catch (error) {
    if (isCancelled) {
      return { ok: false, cancelled: true };
    }
    if (!(error instanceof TransferRejectedError)) {
      onTransferEvent({
        transferId,
        direction: 'send',
        status: 'failed',
        peer,
        file,
        bytes: sent,
        total: stat.size,
        error: error.message
      });
    }
    throw error;
  }
}

class TransferRejectedError extends Error {}

function createProgressLimiter() {
  let bytesSinceLastEvent = 0;
  let lastEventAt = 0;
  return (deltaBytes, currentBytes, totalBytes) => {
    bytesSinceLastEvent += deltaBytes;
    const now = Date.now();
    const isComplete = totalBytes > 0 && currentBytes >= totalBytes;
    if (isComplete || bytesSinceLastEvent >= PROGRESS_MIN_BYTES || now - lastEventAt >= PROGRESS_MIN_MS) {
      bytesSinceLastEvent = 0;
      lastEventAt = now;
      return true;
    }
    return false;
  };
}

function createTransferId() {
  if (crypto.randomUUID) {
    return crypto.randomUUID();
  }
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function postJson(peer, requestPath, payload, timeoutMs) {
  const body = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: peer.host,
      port: peer.port,
      path: requestPath,
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': body.length
      }
    }, (response) => collectJsonResponse(response, resolve, reject));

    request.on('error', reject);
    if (timeoutMs) {
      request.setTimeout(timeoutMs, () => request.destroy(new Error('Request timed out')));
    }
    request.end(body);
  });
}

function postStreamPipeline(peer, requestPath, streams, headers, timeoutMs, onRequestInit) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: peer.host,
      port: peer.port,
      path: requestPath,
      method: 'POST',
      headers
    }, (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        for (const s of streams) {
          try { if (s && typeof s.destroy === 'function') s.destroy(); } catch (_) {}
        }
      }
      collectJsonResponse(response, resolve, reject);
    });

    if (typeof onRequestInit === 'function') {
      onRequestInit(request);
    }

    request.on('error', reject);
    if (timeoutMs) {
      request.setTimeout(timeoutMs, () => request.destroy(new Error('Upload timed out')));
    }

    pipeline(...streams, request).catch(reject);
  });
}

function collectJsonResponse(response, resolve, reject) {
  const chunks = [];
  let total = 0;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    response.destroy();
    reject(new Error('Peer response timed out'));
  }, 30000);
  if (timer.unref) timer.unref();

  response.on('data', (chunk) => {
    if (settled) return;
    total += chunk.length;
    if (total > MAX_JSON_RESPONSE_BYTES) {
      settled = true;
      clearTimeout(timer);
      response.destroy();
      reject(new Error('Peer JSON response exceeded size limit'));
      return;
    }
    chunks.push(chunk);
  });
  response.on('error', (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(err);
  });
  response.on('end', () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    let payload = {};
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch (_error) {
        reject(new Error('Peer returned invalid JSON'));
        return;
      }
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      reject(new Error(payload.error || `Peer returned HTTP ${response.statusCode}`));
      return;
    }
    resolve(payload);
  });
}

module.exports = {
  sendFile
};
