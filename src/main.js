const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { loadOrCreateDevice, updateDeviceConfig, toPublicDevice } = require('./core/config');
const { Discovery } = require('./core/discovery');
const { TransferServer } = require('./core/server');
const { ensureSafeDirectory, walkDirectoryAsync } = require('./core/path-utils');
const { sendFile } = require('./core/transfer');
const { TrustedPeerStore } = require('./v2/trusted-peer-store');
const { PairingSessionStore } = require('./v2/pairing-session-store');
const { createDesktopPairingApi, registerPairingIpcHandlers } = require('./v2/desktop-pairing-api');
const { LanService } = require('./v2/lan-service');
const { registerLanServiceIpcHandlers } = require('./v2/desktop-lan-api');
const { TransferJobStore } = require('./v2/transfer-job-store');
const { createDesktopTransferJobApi, registerTransferJobIpcHandlers } = require('./v2/desktop-transfer-job-api');
const { DesktopLibraryService } = require('./v2/desktop-library-service');
const { registerLibraryServiceIpcHandlers } = require('./v2/desktop-library-api');

let mainWindow = null;
let device = null;
let discovery = null;
let transferServer = null;
let trustedPeerStore = null;
let pairingSessionStore = null;
let transferJobStore = null;
let desktopPairingApi = null;
let desktopLibraryService = null;
let v2LanService = null;
let saveDirectory = null;
let selectedFilePath = null;
let selectedFilePaths = [];
let isSendingBatch = false;
let batchCancelled = false;
let isQuitting = false;
const activeTransferControllers = new Map();
const allowedOpenPaths = new Set();

function recordAllowedPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return;
  if (filePath.startsWith('\\\\') || filePath.startsWith('//')) return;
  allowedOpenPaths.add(path.resolve(filePath));
  if (allowedOpenPaths.size > 500) {
    const oldest = allowedOpenPaths.values().next().value;
    if (oldest) allowedOpenPaths.delete(oldest);
  }
}

function getLocalLanIp() {
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const info of ifaces[name] || []) {
        if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
          return info.address;
        }
      }
    }
  } catch (_e) {}
  return '127.0.0.1';
}

function cleanupOrphanPartFiles(dir) {
  if (!dir) return;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.includes('.part-')) {
        try { fs.rmSync(path.join(dir, name), { force: true }); } catch (_) {}
      }
    }
  } catch (_) {}
}

function appendMainErrorLog(prefix, error) {
  try {
    // userData is writable even when the app runs from a read-only asar.
    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const detail = error && error.stack ? error.stack : (error && error.message ? error.message : String(error));
    fs.appendFileSync(path.join(logDir, 'main_error.log'), prefix + detail + '\n');
  } catch (_e) { }
}

process.on('uncaughtException', (err) => {
  appendMainErrorLog('UNCAUGHT: ', err);
});

process.on('unhandledRejection', (err) => {
  appendMainErrorLog('UNHANDLED REJECTION: ', err);
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  await startCore();
  createWindow();
  emitState();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      emitState();
    }
  });
}).catch((error) => {
  appendMainErrorLog('MAIN ERROR: ', error);
  console.error('MAIN ERROR:', error);
  dialog.showErrorBox('附近传输启动失败', '服务初始化失败，请查看应用日志以了解详情。\n' + (error && error.message ? error.message : ''));
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (isQuitting) return;
  isQuitting = true;
  event.preventDefault();
  for (const ctrl of activeTransferControllers.values()) {
    try { if (ctrl && typeof ctrl.cancel === 'function') ctrl.cancel(); } catch (_) {}
  }
  activeTransferControllers.clear();

  const stopTasks = [];
  if (desktopLibraryService) {
    const svc = desktopLibraryService;
    desktopLibraryService = null;
    stopTasks.push(svc.stop().catch(() => {}));
  }
  if (v2LanService) {
    const svc = v2LanService;
    v2LanService = null;
    stopTasks.push(svc.stop().catch(() => {}));
  }
  if (discovery) {
    try { discovery.stop(); } catch (_) {}
    discovery = null;
  }
  if (transferServer) {
    try { transferServer.stop(); } catch (_) {}
    transferServer = null;
  }

  const closeStores = () => {
    for (const store of [pairingSessionStore, transferJobStore, trustedPeerStore]) {
      try { if (store && typeof store.close === 'function') store.close(); } catch (_) {}
    }
    pairingSessionStore = null;
    transferJobStore = null;
    trustedPeerStore = null;
  };

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    closeStores();
    app.exit(0);
  };
  const guard = setTimeout(finish, 3000);
  if (guard.unref) guard.unref();
  Promise.allSettled(stopTasks).then(() => {
    clearTimeout(guard);
    finish();
  });
});

ipcMain.handle('get-state', () => buildState());

ipcMain.handle('choose-save-directory', async () => {
  const isZh = currentLanguage === 'zh';
  const result = await dialog.showOpenDialog(mainWindow, {
    title: isZh ? '选择接收文件保存位置' : 'Select Directory to Save Received Files',
    defaultPath: saveDirectory || app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, cancelled: true };
  }

  try {
    setSaveDirectory(result.filePaths[0], true);
    emitState();
    return { ok: true, saveDirectory, saveDirectoryMode: getSaveDirectoryMode() };
  } catch (error) {
    return { ok: false, error: toUserError(error.message) };
  }
});

ipcMain.handle('reset-save-directory', () => {
  try {
    setSaveDirectory(getDefaultSaveDirectory(), true);
    emitState();
    return { ok: true, saveDirectory, saveDirectoryMode: getSaveDirectoryMode() };
  } catch (error) {
    return { ok: false, error: toUserError(error.message) };
  }
});

ipcMain.handle('refresh-peers', () => {
  if (discovery) {
    discovery.announce();
  }
  return discovery ? discovery.listPeers() : [];
});

ipcMain.handle('choose-file', async () => {
  const isZh = currentLanguage === 'zh';
  const result = await dialog.showOpenDialog(mainWindow, {
    title: isZh ? '选择要发送的文件' : 'Select Files to Send',
    properties: ['openFile', 'multiSelections']
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, cancelled: true };
  }

  const validFiles = [];
  let totalSize = 0;
  for (const fp of result.filePaths) {
    try {
      const stat = await fs.promises.stat(fp);
      if (stat.isFile()) {
        validFiles.push({ path: fp, name: path.basename(fp), size: stat.size });
        totalSize += stat.size;
      }
    } catch (_) { }
  }
  if (validFiles.length === 0) {
    return { ok: false, error: '未找到有效文件' };
  }

  selectedFilePaths = validFiles.map(f => f.path);
  selectedFilePath = selectedFilePaths[0];
  if (validFiles.length === 1) {
    return {
      ok: true,
      file: { name: validFiles[0].name, size: validFiles[0].size, count: 1 }
    };
  }
  return {
    ok: true,
    file: {
      name: `已选择 ${validFiles.length} 个文件 (${validFiles[0].name} 等)`,
      size: totalSize,
      count: validFiles.length
    }
  };
});

let currentLanguage = 'zh';

ipcMain.on('set-language', (_event, lang) => {
  if (lang === 'en' || lang === 'zh') {
    currentLanguage = lang;
  }
});

ipcMain.handle('select-dropped-files', async (_event, filePaths) => {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { ok: false, error: currentLanguage === 'zh' ? '未选择任何文件' : 'No files selected' };
  }
  const validFiles = [];
  for (const fp of filePaths) {
    try {
      const stat = await fs.promises.lstat(fp);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const nested = await walkDirectoryAsync(fp);
        for (const item of nested) validFiles.push(item);
      } else if (stat.isFile()) {
        validFiles.push({ path: fp, name: path.basename(fp), size: stat.size });
      }
    } catch (_) { }
  }
  const totalSize = validFiles.reduce((sum, f) => sum + f.size, 0);
  if (validFiles.length === 0) {
    return { ok: false, error: currentLanguage === 'zh' ? '所选路径中未包含有效文件' : 'No valid files found in selected paths' };
  }
  selectedFilePaths = validFiles.map(f => f.path);
  selectedFilePath = selectedFilePaths[0];
  if (validFiles.length === 1) {
    return {
      ok: true,
      file: { name: validFiles[0].name, size: validFiles[0].size, count: 1 }
    };
  }
  const isZh = currentLanguage === 'zh';
  return {
    ok: true,
    file: {
      name: isZh ? `已选择 ${validFiles.length} 个文件 (${validFiles[0].name} 等)` : `${validFiles.length} files selected (${validFiles[0].name}, etc.)`,
      size: totalSize,
      count: validFiles.length
    }
  };
});

ipcMain.handle('select-dropped-file', async (_event, filePath) => {
  if (!filePath) return { ok: false, error: '无效文件路径' };
  const description = await describeFileForRenderer(filePath);
  if (description.ok) {
    selectedFilePath = description.file.path;
    selectedFilePaths = [selectedFilePath];
    return publicSelectedFileResult(description);
  }
  return description;
});

ipcMain.handle('send-selected-file-to-peer', async (_event, deviceId) => {
  if (isSendingBatch) {
    return { ok: false, error: currentLanguage === 'zh' ? '已有发送任务进行中' : 'A transfer batch is already in progress' };
  }
  const snapshot = (selectedFilePaths && selectedFilePaths.length > 0)
    ? selectedFilePaths.slice()
    : (selectedFilePath ? [selectedFilePath] : []);
  if (snapshot.length === 0) {
    return { ok: false, error: currentLanguage === 'zh' ? '请先选择文件' : 'Please select a file first' };
  }

  isSendingBatch = true;
  batchCancelled = false;
  let successCount = 0;
  let failCount = 0;
  let cancelCount = 0;
  let lastError = null;
  const total = snapshot.length;

  try {
    for (let i = 0; i < total; i++) {
      if (batchCancelled) {
        cancelCount += (total - i);
        break;
      }
      const fp = snapshot[i];
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('batch-progress', {
          current: i + 1,
          total,
          name: path.basename(fp)
        });
      }
      const result = await sendFileToPeer(deviceId, fp);
      if (result.cancelled) {
        cancelCount++;
        batchCancelled = true;
        cancelCount += (total - i - 1);
        break;
      } else if (result.ok) {
        successCount++;
      } else {
        failCount++;
        lastError = result.error;
      }
    }
  } finally {
    isSendingBatch = false;
  }

  if (cancelCount > 0) {
    return { ok: false, cancelled: true, total, successCount, cancelCount, failCount, error: currentLanguage === 'zh' ? '已取消发送' : 'Transfer cancelled' };
  }
  if (failCount === 0) {
    return { ok: true, total, successCount, cancelCount: 0, failCount: 0 };
  } else if (successCount === 0) {
    return { ok: false, total, successCount, cancelCount: 0, failCount, error: lastError || (currentLanguage === 'zh' ? '全部文件发送失败' : 'All files failed') };
  } else {
    return { ok: false, total, successCount, cancelCount: 0, failCount, error: currentLanguage === 'zh' ? `部分发送失败 (成功 ${successCount}，失败 ${failCount})` : `Partially failed (${successCount} succeeded, ${failCount} failed)` };
  }
});

ipcMain.handle('cancel-transfer', async (_event, transferId) => {
  let handled = false;
  batchCancelled = true;
  const ctrl = activeTransferControllers.get(transferId);
  if (ctrl && typeof ctrl.cancel === 'function') {
    ctrl.cancel();
    activeTransferControllers.delete(transferId);
    handled = true;
  }
  if (transferServer && typeof transferServer.cancelTransfer === 'function') {
    if (transferServer.cancelTransfer(transferId)) {
      handled = true;
    }
  }
  if (handled) return { ok: true };
  return { ok: false, error: '未找到进行中的传输任务' };
});

ipcMain.handle('pause-transfer', async (_event, transferId) => {
  const ctrl = activeTransferControllers.get(transferId);
  if (ctrl && typeof ctrl.pause === 'function') {
    ctrl.pause();
    return { ok: true };
  }
  return { ok: false, error: '未找到进行中的传输任务' };
});

ipcMain.handle('resume-transfer', async (_event, transferId) => {
  const ctrl = activeTransferControllers.get(transferId);
  if (ctrl && typeof ctrl.resume === 'function') {
    ctrl.resume();
    return { ok: true };
  }
  return { ok: false, error: '未找到进行中的传输任务' };
});

ipcMain.handle('open-transfer-folder', async (_event, filePath) => {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '文件路径无效' };
  }
  if (filePath.startsWith('\\\\') || filePath.startsWith('//')) {
    return { ok: false, error: '拒绝打开网络共享路径' };
  }
  const resolved = path.resolve(filePath);
  const saveRoot = saveDirectory ? path.resolve(saveDirectory) : null;
  const insideSaveDir = saveRoot && !path.relative(saveRoot, resolved).startsWith('..') && !path.isAbsolute(path.relative(saveRoot, resolved));
  if (!allowedOpenPaths.has(resolved) && !insideSaveDir) {
    return { ok: false, error: '仅允许打开已记录的传输文件目录' };
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: '目标文件已不存在' };
  }
  shell.showItemInFolder(resolved);
  return { ok: true };
});

let currentTransferProtocol = 'v2-stream';

function loadProtocolConfig(userDataDir) {
  try {
    const file = path.join(userDataDir, 'protocol_config.json');
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && data.protocol) {
        currentTransferProtocol = data.protocol;
      }
    }
  } catch (_) {}
}

function saveProtocolConfig(userDataDir, protocol) {
  try {
    const file = path.join(userDataDir, 'protocol_config.json');
    fs.writeFileSync(file, JSON.stringify({ protocol, updatedAt: Date.now() }, null, 2), 'utf8');
  } catch (_) {}
}

ipcMain.handle('get-protocol', async () => {
  return { protocol: currentTransferProtocol };
});

ipcMain.handle('set-protocol', async (_event, protocol) => {
  const allowed = [
    'v2-stream',
    'turbo-parallel',
    'quic-udp',
    'smb-share',
    'webdav-sync',
    'v1-classic',
    'ftps-secure'
  ];
  if (!allowed.includes(protocol)) {
    return { ok: false, error: 'Invalid protocol' };
  }
  currentTransferProtocol = protocol;
  try {
    const userDataDir = app.getPath('userData');
    saveProtocolConfig(userDataDir, protocol);
  } catch (_) {}
  return { ok: true, protocol: currentTransferProtocol };
});

ipcMain.handle('choose-and-send', async (_event, deviceId) => {
  if (!device || !discovery) {
    return { ok: false, error: '应用还未准备好' };
  }

  const result = await dialog.showOpenDialog(mainWindow, {
    title: currentLanguage === 'zh' ? '选择要发送的文件' : 'Choose File to Send',
    properties: ['openFile']
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, cancelled: true };
  }

  selectedFilePath = result.filePaths[0];
  return sendFileToPeer(deviceId, selectedFilePath);
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 860,
    minHeight: 560,
    title: '附近传输',
    show: true,
    center: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.removeMenu();
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow.webContents.getURL()) {
      event.preventDefault();
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function describeFileForRenderer(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '未选择文件' };
  }

  try {
    const stat = await fs.promises.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, error: '只能发送普通文件' };
    }
    return {
      ok: true,
      file: {
        path: filePath,
        name: path.basename(filePath),
        size: stat.size
      }
    };
  } catch (error) {
    return { ok: false, error: toUserError(error.message) };
  }
}

function publicSelectedFileResult(description) {
  return {
    ok: true,
    file: {
      name: description.file.name,
      size: description.file.size
    }
  };
}

async function sendFileToPeer(deviceId, filePath) {
  if (!device || !discovery) {
    return { ok: false, error: '应用还未准备好' };
  }
  if (!deviceId || typeof deviceId !== 'string') {
    return { ok: false, error: '请先选择设备' };
  }
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '请先选择文件' };
  }

  const peer = discovery.getPeer(deviceId);
  if (!peer) {
    return { ok: false, error: '设备已离线' };
  }

  try {
    const transferResult = await sendFile({
      peer,
      filePath,
      device,
      onTransferInit: (ctrl) => {
        activeTransferControllers.set(ctrl.transferId, ctrl);
      },
      onTransferEvent: (event) => {
        if (event && event.savePath && event.status === 'completed') recordAllowedPath(event.savePath);
        if (['completed', 'failed', 'cancelled', 'rejected'].includes(event.status)) {
          activeTransferControllers.delete(event.transferId);
        }
        emitTransferEvent(event);
      }
    });
    if (transferResult && transferResult.cancelled) {
      return { ok: false, cancelled: true, error: currentLanguage === 'zh' ? '用户已主动取消传输' : 'Transfer cancelled' };
    }
    if (transferResult && transferResult.ok === false) {
      return { ok: false, error: toUserError(transferResult.error) };
    }
    recordAllowedPath(filePath);
    return { ok: true, result: transferResult };
  } catch (error) {
    if (error.message === 'Receiver rejected the transfer' || error.message === '用户已主动取消传输') {
      return { ok: false, cancelled: error.message === '用户已主动取消传输', error: toUserError(error.message) };
    }
    emitTransferEvent({
      transferId: `send-error-${crypto.randomUUID()}`,
      direction: 'send',
      status: 'failed',
      peer,
      file: { name: path.basename(filePath), size: 0 },
      bytes: 0,
      total: 0,
      error: toUserError(error.message)
    });
    return { ok: false, error: toUserError(error.message) };
  }
}

async function startCore() {
  const userDataDir = app.getPath('userData');
  device = loadOrCreateDevice(userDataDir);
  trustedPeerStore = new TrustedPeerStore(userDataDir);
  pairingSessionStore = new PairingSessionStore(userDataDir);
  transferJobStore = new TransferJobStore(userDataDir, trustedPeerStore);
  loadProtocolConfig(userDataDir);

  const defaultShareDir = path.join(userDataDir, 'SharedLibrary');
  if (!fs.existsSync(defaultShareDir)) {
    fs.mkdirSync(defaultShareDir, { recursive: true });
  }

  let activeShareDir = defaultShareDir;
  let activeShareWritable = false;
  try {
    const configFile = path.join(userDataDir, 'library_config.json');
    if (fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (parsed && typeof parsed.activeSharePath === 'string' && fs.existsSync(parsed.activeSharePath)) {
        activeShareDir = parsed.activeSharePath;
        // Write access survives restarts only when the user explicitly chose it.
        activeShareWritable = parsed.writable === true;
      }
    }
  } catch (_e) { }

  desktopLibraryService = new DesktopLibraryService({
    trustedPeerStore,
    shares: [{
      id: 'default-share',
      name: '电脑共享文件库',
      localPath: activeShareDir,
      // Least privilege: the default library is read-only; uploading applies
      // only after the user explicitly picked a share directory (persisted as
      // writable in library_config.json).
      readOnly: !activeShareWritable
    }]
  });
  registerLibraryServiceIpcHandlers(ipcMain, desktopLibraryService, {
    dialog,
    shell,
    userDataDir,
    getLanIp: getLocalLanIp
  });
  let libraryPort = 56578;
  try {
    libraryPort = await desktopLibraryService.start(56578);
  } catch (_e) {
    libraryPort = await desktopLibraryService.start(0);
  }

  desktopPairingApi = createDesktopPairingApi({
    device,
    trustedPeerStore,
    pairingSessionStore,
    onPeerChanged: (peerDeviceId) => {
      if (desktopLibraryService) desktopLibraryService.revokePeerSessions(peerDeviceId);
    }
  });
  registerPairingIpcHandlers(ipcMain, desktopPairingApi);
  v2LanService = new LanService({ device, pairingApi: desktopPairingApi, capabilities: ['pairing', 'transfer', 'library'], enableDiscovery: true });
  v2LanService.on('peers', (peers) => sendToRenderer('v2-peers', peers.map(toPublicV2Peer)));
  v2LanService.on('pairing-session', (session) => sendToRenderer('v2-pairing-session', session));
  v2LanService.on('error', (error) => emitTransferEvent({
    transferId: `v2-discovery-error-${crypto.randomUUID()}`, direction: 'system', status: 'failed', error: error.message
  }));
  v2LanService.on('protocol-error', ({ error }) => emitTransferEvent({
    transferId: `v2-protocol-error-${crypto.randomUUID()}`, direction: 'system', status: 'failed', error: 'v2 pairing message rejected: ' + error.message
  }));
  registerLanServiceIpcHandlers(ipcMain, v2LanService);
  registerTransferJobIpcHandlers(
    ipcMain,
    createDesktopTransferJobApi({ transferJobStore })
  );
  initializeSaveDirectory();
  cleanupOrphanPartFiles(saveDirectory);
  transferServer = new TransferServer({
    device,
    saveDirectory,
    onIncomingRequest: confirmIncomingTransfer,
    onTransferEvent: emitTransferEvent
  });
  const port = await transferServer.start(0);

  discovery = new Discovery({ device, port });
  discovery.on('peers', (peers) => sendToRenderer('peers', peers));
  discovery.on('error', (error) => emitTransferEvent({
    transferId: 'discovery-error',
    direction: 'system',
    status: 'failed',
    error: error.message
  }));
  discovery.start();
  const v2Port = await v2LanService.start();

  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'running_ports.json'), JSON.stringify({
      libraryPort,
      transferServerPort: port,
      v2LanPort: v2Port
    }, null, 2), 'utf8');
  } catch (_e) { }

  emitState();
}

function toPublicV2Peer(peer) {
  return {
    deviceId: peer.deviceId,
    deviceName: peer.deviceName,
    fingerprint: peer.fingerprint,
    capabilities: Array.isArray(peer.capabilities) ? peer.capabilities.slice() : [],
    lastSeen: peer.lastSeen
  };
}

function initializeSaveDirectory() {
  const preferredDirectory = device.saveDirectory || getDefaultSaveDirectory();
  try {
    setSaveDirectory(preferredDirectory, false);
  } catch (error) {
    const fallbackDirectory = getDefaultSaveDirectory();
    setSaveDirectory(fallbackDirectory, false);
    emitTransferEvent({
      transferId: 'save-directory-recovery',
      direction: 'system',
      status: 'failed',
      error: '保存目录不可用，已临时切换到默认下载目录：' + toUserError(error.message)
    });
  }
}

function setSaveDirectory(nextDirectory, persist) {
  const resolvedDirectory = ensureSafeDirectory(nextDirectory);
  saveDirectory = resolvedDirectory;
  if (transferServer) {
    transferServer.setSaveDirectory(saveDirectory);
  }
  if (persist && device) {
    updateDeviceConfig(device, { saveDirectory });
  }
}

function getDefaultSaveDirectory() {
  return app.getPath('downloads');
}

function getSaveDirectoryMode() {
  const isZh = currentLanguage === 'zh';
  const defaultDirectory = path.resolve(getDefaultSaveDirectory());
  const currentDirectory = path.resolve(saveDirectory || defaultDirectory);
  return currentDirectory === defaultDirectory ? (isZh ? '默认下载目录' : 'Default Downloads Folder') : (isZh ? '自定义目录' : 'Custom Folder');
}

async function confirmIncomingTransfer(incoming) {
  const isZh = currentLanguage === 'zh';
  const detail = isZh ? [
    `发送方：${incoming.sender.deviceName}`,
    `指纹：${incoming.sender.fingerprint}`,
    `文件：${incoming.file.originalName || incoming.file.name}`,
    `大小：${formatBytes(incoming.file.size)}`,
    `保存到：${incoming.savePath}`
  ].join('\n') : [
    `Sender: ${incoming.sender.deviceName}`,
    `Fingerprint: ${incoming.sender.fingerprint}`,
    `File: ${incoming.file.originalName || incoming.file.name}`,
    `Size: ${formatBytes(incoming.file.size)}`,
    `Save to: ${incoming.savePath}`
  ].join('\n');

  // Auto-reject if the user does not respond within 60 seconds. A native modal
  // MessageBox cannot be dismissed programmatically, so on timeout we resolve the
  // promise with "reject" and drop any later click as a stale value.
  const TIMEOUT_MS = 60000;

  const dialogPromise = dialog.showMessageBox(mainWindow || undefined, {
    type: 'question',
    buttons: isZh ? ['接收', '拒绝'] : ['Accept', 'Reject'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    message: isZh ? '接收这个文件吗？' : 'Accept this file?',
    detail
  });

  let settled = false;
  let timedOut = false;
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        timedOut = true;
        emitTransferEvent({
          transferId: incoming.transferId,
          direction: 'receive',
          status: 'expired',
          sender: incoming.sender,
          file: incoming.file,
          bytes: 0,
          total: incoming.file.size,
          error: isZh ? '接收请求已超时自动拒绝' : 'Incoming request timed out and was declined'
        });
        resolve({ response: 1 });
      }
    }, TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });

  dialogPromise.then(() => {}, () => {});
  const result = await Promise.race([dialogPromise, timeoutPromise]);
  if (timer) clearTimeout(timer);
  if (!settled) settled = true;

  return { accepted: !timedOut && result.response === 0 };
}

function buildState() {
  return {
    device: device && transferServer ? toPublicDevice(device, transferServer.port) : null,
    saveDirectory,
    saveDirectoryMode: getSaveDirectoryMode(),
    peers: discovery ? discovery.listPeers() : []
  };
}

function emitState() {
  sendToRenderer('state', buildState());
}

function emitTransferEvent(event) {
  if (event && event.savePath && event.status === 'completed') recordAllowedPath(event.savePath);
  sendToRenderer('transfer-event', Object.assign({ timestamp: Date.now() }, event));
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) {
    return '未知';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function toUserError(message) {
  const translations = new Map([
    ['Only regular files can be sent', '只能发送普通文件'],
    ['Missing target peer', '缺少目标设备'],
    ['Receiver rejected the transfer', '对方已拒绝接收'],
    ['Request timed out', '请求超时'],
    ['Upload timed out', '上传超时'],
    ['Peer returned invalid JSON', '对方返回了无效响应'],
    ['Invalid directory', '保存目录无效'],
    ['Directory must be absolute', '保存目录必须是绝对路径'],
    ['Directory path must point to a directory', '保存路径必须是目录'],
    ['Directory path must not be a symbolic link', '保存目录不能是符号链接'],
    ['Directory path must resolve to itself', '保存目录不能通过链接跳转']
  ]);
  return translations.get(message) || message || '操作失败';
}

