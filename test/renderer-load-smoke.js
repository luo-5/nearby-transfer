'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', 'src', 'renderer');
const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
assert.equal(/\sstyle\s*=/i.test(html), false, 'index.html must not contain inline style attributes blocked by CSP');

const makeStubEl = () => ({
  textContent: '',
  value: '',
  innerHTML: '',
  disabled: false,
  hidden: false,
  checked: false,
  style: {},
  dataset: {},
  className: '',
  classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  setAttribute() {},
  getAttribute() { return null; },
  append() {},
  appendChild() {},
  replaceChildren() {},
  addEventListener() {},
  querySelector() { return null; },
  querySelectorAll() { return []; },
  closest() { return null; },
  contains() { return false; },
});

const byId = new Map();
const document = {
  documentElement: { lang: 'zh-CN' },
  title: '',
  getElementById(id) {
    if (!byId.has(id)) byId.set(id, makeStubEl());
    return byId.get(id);
  },
  querySelector() { return makeStubEl(); },
  querySelectorAll() { return []; },
  createElement() { return makeStubEl(); },
  createTextNode(text) { return { nodeValue: text }; },
  addEventListener() {},
};

const noop = () => {};
const unhandledRejections = [];
const onUnhandled = (err) => unhandledRejections.push(err);
process.on('unhandledRejection', onUnhandled);

const lanTransferStub = {
  getState: async () => ({
    device: { deviceId: '0123456789abcdef', deviceName: 'TestPC', fingerprint: 'aa-bb-cc-dd-ee-ff' },
    saveDirectory: '/tmp',
    selectedFile: null,
    selectedFiles: [],
    peers: [],
    transfers: [],
    protocol: 'v1',
  }),
  setLanguage: noop,
  chooseSaveDirectory: async () => ({ ok: false, cancelled: true }),
  resetSaveDirectory: async () => ({ ok: true }),
  refreshPeers: async () => ({ ok: true }),
  chooseFile: async () => ({ ok: false, cancelled: true }),
  selectDroppedFile: async () => ({ ok: false }),
  selectDroppedFiles: async () => ({ ok: false }),
  sendSelectedFileToPeer: async () => ({ ok: false }),
  onBatchProgress: noop,
  chooseAndSend: async () => ({ ok: false, cancelled: true }),
  cancelTransfer: async () => ({ ok: true }),
  pauseTransfer: async () => ({ ok: true }),
  resumeTransfer: async () => ({ ok: true }),
  openTransferFolder: async () => ({ ok: true }),
  getProtocol: async () => ({ protocol: 'v1' }),
  setProtocol: async () => ({ ok: true, protocol: 'v1' }),
  pairing: Object.freeze({
    listDiscoveredPeers: async () => [],
    listTrustedPeers: async () => [],
    listRevokedPeers: async () => [],
    revokeTrustedPeer: async () => ({ ok: true }),
    deleteTrustedPeer: async () => ({ ok: true }),
    updateTrustedPeerDisplayName: async () => ({ ok: true }),
    updateTrustedPeerPermissions: async () => ({ ok: true }),
    updateTrustedPeer: async () => null,
    listSessions: async () => [],
    start: async () => ({ ok: false }),
    confirm: async () => ({ ok: false }),
    complete: async () => ({ ok: false }),
    cancel: async () => ({ ok: false }),
  }),
  transferJobs: Object.freeze({
    list: async () => [],
    pause: async () => ({ ok: false }),
    resume: async () => ({ ok: false }),
    retry: async () => ({ ok: false }),
    cancel: async () => ({ ok: false }),
  }),
  library: Object.freeze({
    getStatus: async () => ({ running: false, port: 0, urls: [], shares: [] }),
    listShares: async () => [],
    chooseShareDirectory: async () => ({ ok: false, cancelled: true }),
    openShareDirectory: async () => ({ ok: true }),
    resetShareDirectory: async () => ({ ok: true }),
  }),
  onState: noop,
  onPeers: noop,
  onV2Peers: noop,
  onV2PairingSession: noop,
  onTransferEvent: noop,
};

const windowObj = {
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  navigator: { language: 'zh-CN' },
  lanTransfer: lanTransferStub,
  addEventListener() {},
  confirm: () => true,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval,
};

const context = vm.createContext({
  window: windowObj,
  document,
  navigator: windowObj.navigator,
  localStorage: windowObj.localStorage,
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval,
  Map,
  Set,
  Date,
  Promise,
  Object,
  Array,
  JSON,
  Error,
  RegExp,
  Math,
  Number,
  String,
  Boolean,
  URL,
});

const i18nCode = fs.readFileSync(path.join(rendererDir, 'i18n.js'), 'utf8');
const rendererCode = fs.readFileSync(path.join(rendererDir, 'renderer.js'), 'utf8');

assert.doesNotThrow(() => {
  vm.runInContext(i18nCode, context, { filename: 'i18n.js' });
  vm.runInContext(rendererCode, context, { filename: 'renderer.js' });
}, 'Loading i18n.js followed by renderer.js must not throw SyntaxError or runtime error');

assert.equal(typeof context.window.i18n?.t, 'function', 'window.i18n.t must be exposed');
assert.equal(context.window.i18n.t('clear_completed_transfers'), '清除已完成');
context.window.i18n.setLanguage('en');
assert.equal(context.window.i18n.t('clear_completed_transfers'), 'Clear Completed');

setImmediate(() => {
  process.removeListener('unhandledRejection', onUnhandled);
  assert.equal(
    unhandledRejections.length,
    0,
    `Unexpected unhandledRejection during renderer init: ${unhandledRejections[0]}`
  );
  console.log('renderer-load-smoke: PASS');
});
