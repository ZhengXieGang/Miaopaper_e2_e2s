/**
 * E2 / E2S 工具箱 Web 版主控制器（1:1 复刻 Android MainActivity.kt 状态与交互）。
 */

import { AppLogger, maskAddress } from './logger.js';
import {
  ENC_ASCII,
  formatSize,
  parseFirmwareInfo,
  prepareTxtBook,
  encodeBookTitle,
  loadImageSource,
} from './media.js';
import { flashViaA5 } from './ble-a5.js';
import {
  requestBleDevice,
  uploadBookToReader,
  uploadLockImageToReader,
  flashReaderOta,
} from './ble-reader.js';
import { LockImageEditor } from './lock-editor.js';

const APP_VERSION = 'v1.3.2';

const ICONS = {
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 13L10 18.5L20 6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  bt: '<svg viewBox="0 0 24 24" class="icon-md" aria-hidden="true"><path d="M6.6 7.4L17 16.6L11.5 21V3L17 7.4L6.6 16.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chip: '<svg viewBox="0 0 24 24" class="icon-md" aria-hidden="true"><rect x="5.5" y="5.5" width="13" height="13" rx="2.6" fill="none" stroke="currentColor" stroke-width="1.9"/><rect x="9.2" y="9.2" width="5.6" height="5.6" rx="1.1" fill="currentColor"/><path d="M8.8 2.6V5.5M15.2 2.6V5.5M8.8 18.5V21.4M15.2 18.5V21.4M2.6 8.8H5.5M2.6 15.2H5.5M18.5 8.8H21.4M18.5 15.2H21.4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
  book: '<svg viewBox="0 0 24 24" class="icon-md" aria-hidden="true"><path d="M12 6L4 4.5V18.2L12 19.7L20 18.2V4.5L12 6V19.7" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  image: '<svg viewBox="0 0 24 24" class="icon-md" aria-hidden="true"><rect x="3.4" y="3.4" width="17.2" height="17.2" rx="3.4" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="8.8" cy="9.2" r="1.6" fill="currentColor"/><path d="M5.2 17.6L10.4 12.6L13.8 15.4L16.8 11.6L19.6 17.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  statusOk: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M7.8 12.3L10.8 15.4L16.5 9.2" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  statusWarn: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.2V13" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/><circle cx="12" cy="16.6" r="1.2" fill="currentColor"/></svg>',
  statusErr: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8.8 8.8L15.2 15.2M15.2 8.8L8.8 15.2" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg>',
};

const logger = new AppLogger();

const state = {
  tab: 'flash',
  target: null,       // { device, name, model }
  firmware: null,     // { fileName, bytes, sha256Bytes, sha256, projectName, version, appElfSha256 }
  fwSource: 'none',   // 'none' | 'online' | 'local'
  remoteFw: {
    status: 'loading', // 'loading' | 'ready' | 'unavailable' | 'error'
    manifest: null,
    cachedFw: null,
    error: '',
  },
  book: null,         // { fileName, defaultTitle, bytes, enc, sourceEncoding }
  bookTitle: '',
  lockDraft: null,    // { fileName, source, params, rendered }
  busy: false,
  abortCtrl: null,
  status: { title: '就绪', detail: '', progress: null, tone: 'neutral' },
};

const el = {
  versionBadge: document.getElementById('version-badge'),
  envWarning: document.getElementById('env-warning'),
  envWarningTitle: document.getElementById('env-warning-title'),
  envWarningDetail: document.getElementById('env-warning-detail'),
  btnCopyUrl: document.getElementById('btn-copy-url'),
  statusBanner: document.getElementById('status-banner'),
  statusIcon: document.getElementById('status-icon'),
  statusTitle: document.getElementById('status-title'),
  statusPct: document.getElementById('status-pct'),
  statusBody: document.getElementById('status-body'),
  statusDetail: document.getElementById('status-detail'),
  statusProgressWrap: document.getElementById('status-progress-wrap'),
  statusProgress: document.getElementById('status-progress'),
  btnDismissStatus: document.getElementById('btn-dismiss-status'),
  btnCancelTask: document.getElementById('btn-cancel-task'),
  btnExportLog: document.getElementById('btn-export-log'),
  tabFlash: document.getElementById('tab-flash'),
  tabTransfer: document.getElementById('tab-transfer'),
  panelFlash: document.getElementById('panel-flash'),
  panelTransfer: document.getElementById('panel-transfer'),
  stepBadge1: document.getElementById('step-badge-1'),
  stepBadge2: document.getElementById('step-badge-2'),
  btnDeviceFlash: document.getElementById('btn-device-flash'),
  deviceSlotFlash: document.getElementById('device-slot-flash'),
  btnUseOnlineFw: document.getElementById('btn-use-online-fw'),
  btnPickFirmware: document.getElementById('btn-pick-firmware'),
  firmwareSlot: document.getElementById('firmware-slot'),
  btnFlash: document.getElementById('btn-flash'),
  readerIconBadge: document.getElementById('reader-icon-badge'),
  btnDeviceReader: document.getElementById('btn-device-reader'),
  deviceSlotReader: document.getElementById('device-slot-reader'),
  bookIconBadge: document.getElementById('book-icon-badge'),
  btnPickBook: document.getElementById('btn-pick-book'),
  bookSlot: document.getElementById('book-slot'),
  lockIconBadge: document.getElementById('lock-icon-badge'),
  btnEditLock: document.getElementById('btn-edit-lock'),
  btnPickLock: document.getElementById('btn-pick-lock'),
  lockSlot: document.getElementById('lock-slot'),
  inputFirmware: document.getElementById('input-firmware'),
  inputBook: document.getElementById('input-book'),
  inputLockImage: document.getElementById('input-lock-image'),
  confirmDialog: document.getElementById('confirm-flash-dialog'),
  confirmMeta: document.getElementById('confirm-dialog-meta'),
  confirmNote: document.getElementById('confirm-dialog-note'),
  toast: document.getElementById('toast'),
};

let toastTimer = 0;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 2200);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function setStatus({ title = '就绪', detail = '', progress = null, tone = 'neutral', busy = state.busy }) {
  state.status = { title, detail, progress, tone };
  state.busy = busy;
  renderStatus();
  renderControlsState();
}

function renderStatus() {
  const s = state.status;
  const visible = state.busy || s.tone !== 'neutral' || s.detail.length > 0;
  el.statusBanner.hidden = !visible;
  if (!visible) return;

  el.statusBanner.className = `status-banner tone-${s.tone}`;
  el.statusTitle.textContent = s.title;

  if (state.busy) {
    el.statusIcon.className = 'status-icon is-busy';
    el.statusIcon.innerHTML = '';
  } else {
    el.statusIcon.className = 'status-icon';
    if (s.tone === 'success') el.statusIcon.innerHTML = ICONS.statusOk;
    else if (s.tone === 'warning') el.statusIcon.innerHTML = ICONS.statusWarn;
    else if (s.tone === 'error') el.statusIcon.innerHTML = ICONS.statusErr;
    else el.statusIcon.innerHTML = '<span class="status-dot"></span>';
  }

  const hasPct = state.busy && typeof s.progress === 'number';
  el.statusPct.hidden = !hasPct;
  if (hasPct) {
    el.statusPct.textContent = `${Math.round(Math.min(1, Math.max(0, s.progress)) * 100)}%`;
  }
  el.btnDismissStatus.hidden = state.busy;

  const showBody = s.detail.length > 0 || state.busy;
  el.statusBody.hidden = !showBody;
  el.statusDetail.textContent = s.detail;
  el.btnCancelTask.hidden = !state.busy;

  el.statusProgressWrap.hidden = !state.busy;
  if (state.busy) {
    if (typeof s.progress === 'number') {
      el.statusProgress.value = Math.round(Math.min(1, Math.max(0, s.progress)) * 100);
    } else {
      el.statusProgress.removeAttribute('value');
    }
  }
}

function renderDeviceSlot(slotEl, btnEl, { readerOnly }) {
  const activeTarget = readerOnly
    ? (state.target?.model === 'READER' ? state.target : null)
    : state.target;

  btnEl.textContent = activeTarget ? '更换' : '扫描';
  btnEl.classList.toggle('is-primary', !activeTarget);
  btnEl.disabled = state.busy;

  if (activeTarget) {
    const tag = (!readerOnly && activeTarget.model === 'READER')
      ? '<span class="reader-tag">阅读器</span>'
      : '';
    const sub = activeTarget.device?.id ? maskAddress(activeTarget.device.id) : activeTarget.model;
    slotEl.innerHTML = `
      <div class="selected-slot">
        <span class="selected-slot-icon">${ICONS.bt}</span>
        <div class="selected-slot-main">
          <div class="slot-title-row">
            <span class="slot-title">${escapeHtml(activeTarget.name)}</span>
            ${tag}
          </div>
          <span class="slot-meta mono">${escapeHtml(sub)}</span>
        </div>
      </div>
    `;
  } else {
    const text = readerOnly ? '开启阅读器蓝牙后点击扫描' : '开启蓝牙后点击扫描';
    slotEl.innerHTML = `
      <button type="button" class="empty-slot" data-action="${readerOnly ? 'scan-reader' : 'scan-flash'}" ${state.busy ? 'disabled' : ''}>
        <span class="empty-slot-icon">${ICONS.bt}</span>
        <span class="empty-slot-text">${text}</span>
      </button>
    `;
  }
}

function getActiveFirmwareMeta() {
  if (state.fwSource === 'local' && state.firmware) {
    return {
      fileName: state.firmware.fileName,
      projectName: state.firmware.projectName,
      version: state.firmware.version,
      size: state.firmware.bytes.length,
      sha256: state.firmware.sha256,
      isOnline: false,
      loaded: true,
      notes: [],
    };
  }
  if (state.fwSource === 'online' && state.remoteFw.manifest) {
    const m = state.remoteFw.manifest;
    const cached = state.remoteFw.cachedFw;
    return {
      fileName: cached ? cached.fileName : m.fileName,
      projectName: (cached && cached.projectName) || m.projectName || '',
      version: (cached && cached.version) || m.version || '',
      size: cached ? cached.bytes.length : m.size,
      sha256: cached ? cached.sha256 : m.sha256,
      isOnline: true,
      loaded: !!cached,
      manifest: m,
      notes: Array.isArray(m.notes) ? m.notes.slice(0, 2) : [],
    };
  }
  return null;
}

function renderFirmwareSlot() {
  const fw = getActiveFirmwareMeta();
  const hasRemote = state.remoteFw.status === 'ready' && !!state.remoteFw.manifest;

  // 在线模式下，主按钮弱化为“本地 .bin”；本地模式下，如存在在线版则显示“在线最新”切回入口
  if (fw?.isOnline) {
    el.btnPickFirmware.textContent = '本地 .bin';
    el.btnPickFirmware.classList.remove('is-primary');
    el.btnUseOnlineFw.hidden = true;
  } else if (fw && !fw.isOnline) {
    el.btnPickFirmware.textContent = '更换';
    el.btnPickFirmware.classList.remove('is-primary');
    el.btnUseOnlineFw.hidden = !hasRemote;
  } else {
    el.btnPickFirmware.textContent = '选择文件';
    el.btnPickFirmware.classList.add('is-primary');
    el.btnUseOnlineFw.hidden = !hasRemote;
  }
  el.btnPickFirmware.disabled = state.busy;
  el.btnUseOnlineFw.disabled = state.busy;

  el.stepBadge2.classList.toggle('is-done', !!fw);
  el.stepBadge2.innerHTML = fw ? ICONS.check : '2';

  if (!fw) {
    let extraHtml = '';
    if (state.remoteFw.status === 'loading') {
      extraHtml = '<div class="slot-inline-row"><span>正在检查在线最新固件…</span></div>';
    } else if (state.remoteFw.status === 'error') {
      extraHtml = `
        <div class="slot-inline-row">
          <span>未获取到在线固件，可直接选择本地 .bin</span>
          <button type="button" class="small-outline-btn" data-action="retry-manifest" ${state.busy ? 'disabled' : ''}>重试</button>
        </div>
      `;
    }
    el.firmwareSlot.innerHTML = `
      <button type="button" class="empty-slot" data-action="pick-fw" ${state.busy ? 'disabled' : ''}>
        <span class="empty-slot-icon">${ICONS.chip}</span>
        <span class="empty-slot-text">选择本地 .bin 文件</span>
      </button>
      ${extraHtml}
    `;
    return;
  }

  const metaParts = [];
  if (fw.projectName) metaParts.push(fw.projectName);
  if (fw.version) metaParts.push(`v${fw.version}`);
  metaParts.push(formatSize(fw.size));
  metaParts.push(`SHA ${fw.sha256.slice(0, 8)}…`);
  if (fw.isOnline) {
    metaParts.push(fw.loaded ? '已就绪' : '自动下载并校验');
  }

  const badgeHtml = fw.isOnline
    ? '<span class="online-tag">在线最新</span>'
    : '<span class="local-tag">本地文件</span>';

  const notesHtml = fw.isOnline && fw.notes.length > 0
    ? `<ul class="fw-notes">${fw.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`
    : '';

  el.firmwareSlot.innerHTML = `
    <div class="selected-slot is-stacked">
      <div class="slot-title-row">
        <span class="selected-slot-icon">${ICONS.chip}</span>
        <div class="selected-slot-main">
          <div class="slot-title-row">
            <span class="slot-title">${escapeHtml(fw.fileName)}</span>
            ${badgeHtml}
          </div>
          <span class="slot-meta">${escapeHtml(metaParts.join(' · '))}</span>
        </div>
      </div>
      ${notesHtml}
    </div>
  `;
}

function renderBookSlot() {
  const bk = state.book;
  const readerReady = state.target?.model === 'READER';
  el.bookIconBadge.classList.toggle('is-active', !!bk);
  el.btnPickBook.textContent = bk ? '更换' : '选择 TXT';
  el.btnPickBook.classList.toggle('is-primary', !bk);
  el.btnPickBook.disabled = state.busy;

  if (!bk) {
    el.bookSlot.innerHTML = `
      <button type="button" class="empty-slot" data-action="pick-book" ${state.busy ? 'disabled' : ''}>
        <span class="empty-slot-icon">${ICONS.book}</span>
        <span class="empty-slot-text">选择本地 .txt 文件</span>
      </button>
    `;
    return;
  }

  const encDesc = bk.enc === ENC_ASCII
    ? 'ASCII'
    : (bk.sourceEncoding === 'GBK' ? 'GB2312' : `${bk.sourceEncoding} → GB2312`);

  el.bookSlot.innerHTML = `
    <div class="selected-slot is-stacked">
      <label class="book-title-row" for="book-title-input">
        <span class="book-title-label">书名</span>
        <input id="book-title-input" class="book-title-input" type="text" maxlength="24" value="${escapeHtml(state.bookTitle)}" ${state.busy ? 'disabled' : ''}>
      </label>
      <div class="hairline"></div>
      <span class="slot-meta">${escapeHtml(`${encDesc} · ${formatSize(bk.bytes.length)}`)}</span>
    </div>
    <button type="button" class="primary-full-btn is-compact" id="btn-send-book" ${readerReady && !state.busy ? '' : 'disabled'}>发送电子书</button>
  `;

  const input = document.getElementById('book-title-input');
  input?.addEventListener('input', () => {
    state.bookTitle = input.value;
  });
  document.getElementById('btn-send-book')?.addEventListener('click', () => startSendBook());
}

function renderLockSlot() {
  const draft = state.lockDraft;
  const readerReady = state.target?.model === 'READER';
  el.lockIconBadge.classList.toggle('is-active', !!draft);
  el.btnEditLock.hidden = !draft;
  el.btnEditLock.disabled = state.busy;
  el.btnPickLock.textContent = draft ? '更换' : '选择图片';
  el.btnPickLock.classList.toggle('is-primary', !draft);
  el.btnPickLock.disabled = state.busy;

  if (!draft) {
    el.lockSlot.innerHTML = `
      <button type="button" class="empty-slot" data-action="pick-lock" ${state.busy ? 'disabled' : ''}>
        <span class="empty-slot-icon">${ICONS.image}</span>
        <span class="empty-slot-text">选择相册图片并编辑</span>
      </button>
    `;
    return;
  }

  el.lockSlot.innerHTML = `
    <button type="button" class="lock-preview-card" id="btn-preview-edit-lock" title="点击编辑锁屏图" ${state.busy ? 'disabled' : ''}>
      <canvas id="lock-card-canvas" width="250" height="122"></canvas>
    </button>
    <button type="button" class="primary-full-btn is-compact" id="btn-send-lock" ${readerReady && !state.busy ? '' : 'disabled'}>设为锁屏图</button>
  `;
  const cv = document.getElementById('lock-card-canvas');
  if (cv) {
    cv.getContext('2d').putImageData(draft.rendered.preview, 0, 0);
  }
  document.getElementById('btn-preview-edit-lock')?.addEventListener('click', () => openLockEditor());
  document.getElementById('btn-send-lock')?.addEventListener('click', () => startSendLock());
}

function renderControlsState() {
  const hasTarget = !!state.target;
  const hasFw = !!getActiveFirmwareMeta();
  el.stepBadge1.classList.toggle('is-done', hasTarget);
  el.stepBadge1.innerHTML = hasTarget ? ICONS.check : '1';
  el.readerIconBadge.classList.toggle('is-active', state.target?.model === 'READER');
  el.btnFlash.disabled = !(hasTarget && hasFw && !state.busy);

  renderDeviceSlot(el.deviceSlotFlash, el.btnDeviceFlash, { readerOnly: false });
  renderDeviceSlot(el.deviceSlotReader, el.btnDeviceReader, { readerOnly: true });
  renderFirmwareSlot();
  renderBookSlot();
  renderLockSlot();
}

function selectTab(next) {
  if (state.busy || state.tab === next) return;
  state.tab = next;
  const isFlash = next === 'flash';
  el.tabFlash.setAttribute('aria-selected', isFlash ? 'true' : 'false');
  el.tabTransfer.setAttribute('aria-selected', !isFlash ? 'true' : 'false');
  el.panelFlash.hidden = !isFlash;
  el.panelTransfer.hidden = isFlash;
  if (isFlash) {
    el.panelFlash.setAttribute('tabindex', '0');
    el.panelTransfer.removeAttribute('tabindex');
  } else {
    el.panelTransfer.setAttribute('tabindex', '0');
    el.panelFlash.removeAttribute('tabindex');
  }
  if (state.status.tone !== 'neutral') {
    setStatus({ title: '就绪', detail: '', progress: null, tone: 'neutral', busy: false });
  }
}

async function runJob(name, jobFn) {
  if (state.busy) return;
  const ctrl = new AbortController();
  state.abortCtrl = ctrl;
  setStatus({ title: '准备…', detail: '', progress: null, tone: 'neutral', busy: true });
  logger.i('APP', `任务启动: ${name}`);
  try {
    const res = await jobFn(ctrl.signal, (title, detail = '', progress = null) => {
      setStatus({ title, detail, progress, tone: 'neutral', busy: true });
    });
    logger.i('APP', `任务结束: ${name} tone=${res?.tone || 'neutral'} title=${res?.title || ''}`);
    setStatus({
      title: res?.title || '就绪',
      detail: res?.detail || '',
      progress: null,
      tone: res?.tone || 'neutral',
      busy: false,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      logger.w('APP', `任务已取消: ${name}`);
      setStatus({ title: '已取消', detail: '', progress: null, tone: 'warning', busy: false });
    } else {
      logger.e('APP', `任务失败: ${name}`, err);
      setStatus({ title: '失败', detail: err?.message || '未知错误', progress: null, tone: 'error', busy: false });
    }
  } finally {
    state.abortCtrl = null;
  }
}

async function scanDevice(readerOnly) {
  if (state.busy) return;
  if (!navigator.bluetooth) {
    setStatus({
      title: '当前环境不支持 Web Bluetooth',
      detail: '请使用 Chrome / Edge，并通过 HTTPS 或 localhost 访问',
      tone: 'error',
      busy: false,
    });
    return;
  }
  try {
    const picked = await requestBleDevice({ readerOnly, logger });
    state.target = picked;
    setStatus({ title: '就绪', detail: '', progress: null, tone: 'neutral', busy: false });
    showToast(`已选择 ${picked.name}`);
  } catch (err) {
    if (err?.name === 'NotFoundError') return; // 用户取消选择器
    logger.e('SCAN', '选择设备失败', err);
    setStatus({ title: '扫描失败', detail: err?.message || '无法打开蓝牙选择器', tone: 'error', busy: false });
  }
}

function openConfirmFlash() {
  const fw = getActiveFirmwareMeta();
  if (!state.target || !fw || state.busy) return;
  const rows = [
    ['设备', state.target.name, false],
    ['标识', state.target.device?.id ? maskAddress(state.target.device.id) : state.target.model, true],
    ['来源', fw.isOnline ? '在线最新' : '本地文件', false],
    ['固件', fw.fileName, false],
    ['大小', formatSize(fw.size), true],
    ['SHA', `${fw.sha256.slice(0, 12)}…`, true],
  ];
  el.confirmMeta.innerHTML = rows.map(([k, v, mono]) => `
    <div class="dialog-meta-row">
      <span class="dialog-meta-label">${escapeHtml(k)}</span>
      <span class="dialog-meta-value${mono ? ' mono' : ''}">${escapeHtml(v)}</span>
    </div>
  `).join('');
  const baseNote = state.target.model === 'READER'
    ? '原地更新阅读器固件并重启，不动原厂槽，电量需 ≥20%。'
    : '写入非运行 OTA 槽并重启，电量需 ≥20%。';
  el.confirmNote.textContent = (fw.isOnline && !fw.loaded)
    ? `确认后将先自动下载并校验固件。${baseNote}`
    : baseNote;
  el.confirmDialog.returnValue = '';
  el.confirmDialog.showModal();
}

async function ensureFirmwareBytes(signal, onStage) {
  if (state.fwSource === 'local' && state.firmware) {
    return state.firmware;
  }
  if (state.fwSource !== 'online' || !state.remoteFw.manifest) {
    throw new Error('未选择可用固件');
  }
  if (state.remoteFw.cachedFw) {
    state.firmware = state.remoteFw.cachedFw;
    return state.remoteFw.cachedFw;
  }

  const m = state.remoteFw.manifest;
  onStage('下载在线固件…', `0 B / ${formatSize(m.size)}`, 0);
  logger.i('FW', `开始下载在线固件 ${m.url} (${m.size} B)`);

  const res = await fetch(m.url, { signal, cache: 'no-cache' });
  if (!res.ok) {
    throw new Error(`下载在线固件失败（HTTP ${res.status}）`);
  }

  let bytes;
  const totalHeader = Number(res.headers.get('content-length')) || m.size || 0;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      const pct = totalHeader > 0 ? Math.min(1, received / totalHeader) : null;
      const detail = totalHeader > 0
        ? `${formatSize(received)} / ${formatSize(totalHeader)}`
        : formatSize(received);
      onStage('下载在线固件…', detail, pct);
    }
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  } else {
    const buf = await res.arrayBuffer();
    bytes = new Uint8Array(buf);
  }

  onStage('校验在线固件…', formatSize(bytes.length), null);
  const info = await parseFirmwareInfo(m.fileName, bytes);
  if (m.sha256 && info.sha256.toLowerCase() !== String(m.sha256).toLowerCase()) {
    throw new Error(`在线固件校验失败（SHA-256 不匹配：${info.sha256.slice(0, 12)}）`);
  }
  state.remoteFw.cachedFw = info;
  state.firmware = info;
  logger.i('FW', `在线固件下载并校验成功 ${info.fileName} size=${info.bytes.length} B sha=${info.sha256.slice(0, 16)}`);
  return info;
}

function startFlash() {
  const target = state.target;
  const fwMeta = getActiveFirmwareMeta();
  if (!target || !fwMeta) return;

  runJob('WEB-FLASH', async (signal, onStage) => {
    const fw = await ensureFirmwareBytes(signal, onStage);
    if (target.model === 'READER') {
      if (fw.projectName !== 'miaopaper_e2_e2s') {
        return { title: '固件不匹配', detail: '仅支持 miaopaper_e2_e2s 固件', tone: 'error' };
      }
      return await flashReaderOta(target.device, fw, { onStage, signal, logger });
    }
    return await flashViaA5(target.device, fw, { onStage, signal, logger });
  });
}

function startSendBook() {
  const target = state.target;
  const book = state.book;
  if (!target || target.model !== 'READER') {
    setStatus({ title: '请先选择阅读器', tone: 'warning', busy: false });
    return;
  }
  if (!book) {
    setStatus({ title: '未选择电子书', tone: 'warning', busy: false });
    return;
  }
  const chosenTitle = state.bookTitle.trim() || book.defaultTitle;
  const titleBytes = encodeBookTitle(chosenTitle);
  runJob('WEB-BOOK', async (signal, onStage) => {
    await uploadBookToReader(target.device, titleBytes, book.bytes, book.enc, { onStage, signal, logger });
    return {
      title: '电子书已发送',
      detail: `${chosenTitle} · ${formatSize(book.bytes.length)}`,
      tone: 'success',
    };
  });
}

function startSendLock() {
  const target = state.target;
  const draft = state.lockDraft;
  if (!target || target.model !== 'READER') {
    setStatus({ title: '请先选择阅读器', tone: 'warning', busy: false });
    return;
  }
  if (!draft) {
    setStatus({ title: '未选择图片', tone: 'warning', busy: false });
    return;
  }
  runJob('WEB-LOCK', async (signal, onStage) => {
    await uploadLockImageToReader(target.device, draft.rendered.payload, { onStage, signal, logger });
    return { title: '锁屏图已更新', detail: '', tone: 'success' };
  });
}

async function handleFirmwareFile(file) {
  if (!file) return;
  await runJob('WEB-LOAD-FW', async () => {
    const buf = await file.arrayBuffer();
    const info = await parseFirmwareInfo(file.name, new Uint8Array(buf));
    state.firmware = info;
    state.fwSource = 'local';
    logger.i('FW', `加载本地固件 ${file.name} size=${info.bytes.length} B project=${info.projectName} ver=${info.version} sha=${info.sha256.slice(0, 16)}`);
    return { title: '就绪', detail: '', tone: 'neutral' };
  });
}

async function loadRemoteManifest() {
  state.remoteFw.status = 'loading';
  state.remoteFw.error = '';
  renderControlsState();

  try {
    const res = await fetch('./firmware/manifest.json', { cache: 'no-cache' });
    if (res.status === 404) {
      state.remoteFw.status = 'unavailable';
      state.remoteFw.manifest = null;
      logger.i('FW', '未检测到同域在线固件清单（404），保持本地选择模式');
      renderControlsState();
      return;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const manifest = await res.json();
    if (!manifest || !manifest.url || !manifest.fileName || !manifest.size || !manifest.sha256) {
      throw new Error('manifest.json 缺少必要字段');
    }
    state.remoteFw.manifest = manifest;
    state.remoteFw.status = 'ready';
    if (manifest.tag) {
      el.versionBadge.textContent = manifest.tag;
    }
    if (state.fwSource === 'none') {
      state.fwSource = 'online';
    }
    logger.i('FW', `已加载在线固件清单 ${manifest.tag || ''} ${manifest.fileName} (${manifest.size} B, sha=${String(manifest.sha256).slice(0, 12)})`);
  } catch (err) {
    state.remoteFw.status = 'error';
    state.remoteFw.manifest = null;
    state.remoteFw.error = err?.message || '未知错误';
    logger.w('FW', `加载在线固件清单失败: ${state.remoteFw.error}`);
  }
  renderControlsState();
}

function detectEnvWarning() {
  const ua = navigator.userAgent || '';
  const isInAppBrowser = /MicroMessenger|QQ\/|MQQBrowser|Weibo|BytedanceWebview/i.test(ua);
  const isIOS = /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  if (isInAppBrowser) {
    return {
      title: '请点右上角，在浏览器中打开',
      detail: '微信 / QQ 等内置浏览器不支持网页蓝牙。可复制网址后改用电脑或 Android 的 Chrome / Edge 打开。',
    };
  }
  if (isIOS) {
    return {
      title: 'iPhone / iPad 的 Safari 不支持网页蓝牙',
      detail: '请复制网址到电脑或 Android 的 Chrome / Edge 打开，或在 iOS 上使用 Bluefy 浏览器。本地 TXT 转码与锁屏图制作仍可体验。',
    };
  }
  if (!window.isSecureContext) {
    return {
      title: '当前页面非安全上下文',
      detail: 'Web Bluetooth 需要 HTTPS 或 localhost 访问。本地固件校验、TXT 转码与锁屏图制作仍可使用。',
    };
  }
  if (!navigator.bluetooth) {
    return {
      title: '当前浏览器不支持 Web Bluetooth',
      detail: '请复制网址并使用桌面或 Android 的 Chrome / Edge 打开。本地固件校验、TXT 转码与锁屏图制作仍可正常体验。',
    };
  }
  return null;
}

async function copyCurrentUrl() {
  const url = window.location.href;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      showToast('已复制网址');
      return;
    }
  } catch {
    // 继续走临时文本框回退
  }
  const ta = document.createElement('textarea');
  ta.value = url;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  showToast(ok ? '已复制网址' : '请手动复制地址栏链接');
}

async function handleBookFile(file) {
  if (!file) return;
  await runJob('WEB-LOAD-BOOK', async (_signal, onStage) => {
    onStage('解析电子书…', '', null);
    const buf = await file.arrayBuffer();
    const prepared = prepareTxtBook(file.name, new Uint8Array(buf));
    state.book = prepared;
    state.bookTitle = prepared.defaultTitle;
    logger.i('BOOK', `加载电子书 ${file.name} srcEnc=${prepared.sourceEncoding} out=${prepared.bytes.length} B enc=${prepared.enc}`);
    return { title: '就绪', detail: '', tone: 'neutral' };
  });
}

const editor = new LockImageEditor({
  onCancel: () => {},
  onConfirm: (result) => {
    state.lockDraft = result;
    renderControlsState();
  },
});

function openLockEditor() {
  if (!state.lockDraft || state.busy) return;
  editor.open({
    fileName: state.lockDraft.fileName,
    source: state.lockDraft.source,
    initialParams: state.lockDraft.params,
  });
}

async function handleLockImageFile(file) {
  if (!file) return;
  await runJob('WEB-LOAD-IMG', async (_signal, onStage) => {
    onStage('读取图片…', '', null);
    const src = await loadImageSource(file);
    logger.i('LOCK', `加载锁屏图 ${file.name} size=${src.width}x${src.height}`);
    // 等状态复位后再切入全屏编辑器，避免遮挡
    setTimeout(() => editor.open({ fileName: file.name, source: src }), 0);
    return { title: '就绪', detail: '', tone: 'neutral' };
  });
}

function buildDiagnosticHeader() {
  const fw = getActiveFirmwareMeta();
  const remoteDesc = state.remoteFw.manifest
    ? `${state.remoteFw.status} (${state.remoteFw.manifest.tag || ''} ${state.remoteFw.manifest.fileName})`
    : `${state.remoteFw.status}${state.remoteFw.error ? `: ${state.remoteFw.error}` : ''}`;
  const lines = [
    '=== E2/E2S 工具箱 Web 版 诊断摘要 ===',
    `导出时间: ${new Date().toISOString()}`,
    `工具版本: ${APP_VERSION}`,
    `浏览器: ${navigator.userAgent}`,
    `Web Bluetooth: ${navigator.bluetooth ? '可用' : '不可用'} / 安全上下文: ${window.isSecureContext}`,
    `当前页面: tab=${state.tab}, busy=${state.busy}, tone=${state.status.tone}, title=${state.status.title}`,
    `选中设备: ${state.target ? `${state.target.name} (${state.target.model})` : '无'}`,
    `在线固件清单: ${remoteDesc}`,
    `当前固件: ${fw ? `${fw.fileName} (${fw.isOnline ? '在线' : '本地'}, ${fw.size} B, ${fw.projectName || '未知'}, ${fw.version || '未知'}, loaded=${fw.loaded}, sha256=${fw.sha256})` : '未选择'}`,
    `当前电子书: ${state.book ? `${state.book.fileName} (srcEnc=${state.book.sourceEncoding}, out=${state.book.bytes.length} B)` : '未选择'}`,
  ];
  return lines.join('\n');
}

function setupDropZone(cardEl, handler) {
  cardEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!state.busy) cardEl.classList.add('is-dragover');
  });
  cardEl.addEventListener('dragleave', () => cardEl.classList.remove('is-dragover'));
  cardEl.addEventListener('drop', (e) => {
    e.preventDefault();
    cardEl.classList.remove('is-dragover');
    if (state.busy) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) handler(file);
  });
}

function bindEvents() {
  el.tabFlash.addEventListener('click', () => selectTab('flash'));
  el.tabTransfer.addEventListener('click', () => selectTab('transfer'));

  // 键盘左右方向键在双 Tab 间切换
  [el.tabFlash, el.tabTransfer].forEach((tabBtn) => {
    tabBtn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const next = state.tab === 'flash' ? 'transfer' : 'flash';
        selectTab(next);
        (next === 'flash' ? el.tabFlash : el.tabTransfer).focus();
      }
    });
  });

  el.btnDeviceFlash.addEventListener('click', () => scanDevice(false));
  el.btnDeviceReader.addEventListener('click', () => scanDevice(true));
  el.btnUseOnlineFw.addEventListener('click', () => {
    if (state.busy || state.remoteFw.status !== 'ready') return;
    state.fwSource = 'online';
    renderControlsState();
    showToast('已切换至在线最新固件');
  });
  el.btnPickFirmware.addEventListener('click', () => el.inputFirmware.click());
  el.btnPickBook.addEventListener('click', () => el.inputBook.click());
  el.btnPickLock.addEventListener('click', () => el.inputLockImage.click());
  el.btnEditLock.addEventListener('click', () => openLockEditor());
  el.btnFlash.addEventListener('click', () => openConfirmFlash());
  el.btnCopyUrl.addEventListener('click', () => copyCurrentUrl());

  el.btnDismissStatus.addEventListener('click', () => {
    if (!state.busy) setStatus({ title: '就绪', detail: '', progress: null, tone: 'neutral', busy: false });
  });
  el.btnCancelTask.addEventListener('click', () => {
    logger.w('APP', '用户点击取消当前任务');
    state.abortCtrl?.abort();
  });
  el.btnExportLog.addEventListener('click', () => {
    const fileName = logger.download(buildDiagnosticHeader());
    showToast(`已导出 ${fileName}`);
  });

  // 空槽位委托点击
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || state.busy) return;
    const act = btn.dataset.action;
    if (act === 'scan-flash') scanDevice(false);
    else if (act === 'scan-reader') scanDevice(true);
    else if (act === 'pick-fw') el.inputFirmware.click();
    else if (act === 'retry-manifest') loadRemoteManifest();
    else if (act === 'pick-book') el.inputBook.click();
    else if (act === 'pick-lock') el.inputLockImage.click();
  });

  el.inputFirmware.addEventListener('change', () => {
    const f = el.inputFirmware.files?.[0];
    el.inputFirmware.value = '';
    handleFirmwareFile(f);
  });
  el.inputBook.addEventListener('change', () => {
    const f = el.inputBook.files?.[0];
    el.inputBook.value = '';
    handleBookFile(f);
  });
  el.inputLockImage.addEventListener('change', () => {
    const f = el.inputLockImage.files?.[0];
    el.inputLockImage.value = '';
    handleLockImageFile(f);
  });

  el.confirmDialog.addEventListener('close', () => {
    const val = el.confirmDialog.returnValue;
    el.confirmDialog.returnValue = '';
    if (val === 'confirm') startFlash();
  });

  setupDropZone(document.getElementById('card-firmware'), handleFirmwareFile);
  setupDropZone(document.getElementById('card-book'), handleBookFile);
  setupDropZone(document.getElementById('card-lock'), handleLockImageFile);
}

function init() {
  el.versionBadge.textContent = APP_VERSION;
  const envWarn = detectEnvWarning();
  if (envWarn) {
    el.envWarning.hidden = false;
    el.envWarningTitle.textContent = envWarn.title;
    el.envWarningDetail.textContent = envWarn.detail;
  }
  logger.i('APP', `init version=${APP_VERSION} bt=${!!navigator.bluetooth} secure=${window.isSecureContext} warn=${!!envWarn}`);
  bindEvents();
  renderStatus();
  renderControlsState();
  // 非阻塞检查同域在线固件清单，本地无文件时自动静默降级
  loadRemoteManifest();
}

init();
