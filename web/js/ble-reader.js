/**
 * 阅读器固件 BLE 内容传输（0x10..0x1A / 0x30..0x32 / 0xDD）与原地 OTA（0x50..0x54）。
 * 对齐 Android ReaderTransfer.java / ReaderOtaFlasher.java 与 docs/PROTOCOL.md。
 */

import { A5_SERVICE_UUID } from './ble-a5.js';
import { LOCK_IMAGE_BYTES, bytesToHex } from './media.js';

export const SVC_MAIN = '0000221f-0000-1000-8000-00805f9b34fb';
export const CHR_MAIN = '0000331f-0000-1000-8000-00805f9b34fb';
export const CHR_MAIN_NTF = '00003320-0000-1000-8000-00805f9b34fb';
export const SVC_RXTX = '00001f10-0000-1000-8000-00805f9b34fb';
export const CHR_RXTX = '00001f1f-0000-1000-8000-00805f9b34fb';

const OP_BOOK_BEGIN = 0x10;
const OP_BOOK_DATA = 0x11;
const OP_BOOK_END = 0x12;
const OP_DEV_STATUS = 0x19;
const OP_CATALOG_COMPACT = 0x1A;
const OP_LOCK_BEGIN = 0x30;
const OP_LOCK_DATA = 0x31;
const OP_LOCK_END = 0x32;
const OP_OTA_INFO = 0x50;
const OP_OTA_BEGIN = 0x51;
const OP_OTA_DATA = 0x52;
const OP_OTA_END = 0x53;
const OP_OTA_ABORT = 0x54;
const OP_SET_TIME = 0xDD;

const ST_OK = 0x00;
const ST_SLOTS_FULL = 0x01;
const ST_NO_SPACE = 0x02;
const ST_LOW_BATT = 0x10;
const ST_STAGE_DIRTY = 0x11;
const ST_BAD_IMAGE = 0x12;
const ST_SHA_MISMATCH = 0x13;
const ST_SEQ = 0x14;
const ST_FLASH_ERR = 0x15;
const ST_LOCKED = 0x16;
const ST_BAD_PARAM = 0xFD;
const ST_BUSY = 0xFE;

const WINDOW_TIMEOUT_MS = 4000;
const OTA_WINDOW_TIMEOUT_MS = 1500;
const RECONNECT_COOLDOWN_MS = 500;

let lastCloseMs = 0;

export function resolveDeviceModel(name) {
  if (!name) return null;
  if (name === 'Paperang_E2') return 'E2';
  if (name === 'Paperang_E2S') return 'E2S';
  if (name === 'Miaopaper' || name === 'MPP_E2S' || name.startsWith('MPP_')) return 'READER';
  return null;
}

export async function requestBleDevice({ readerOnly = false, logger } = {}) {
  if (!navigator.bluetooth) {
    throw new Error('当前浏览器不支持 Web Bluetooth，请使用 Chrome / Edge');
  }
  const filters = readerOnly
    ? [{ namePrefix: 'Miaopaper' }, { namePrefix: 'MPP_' }]
    : [
        { name: 'Paperang_E2' },
        { name: 'Paperang_E2S' },
        { namePrefix: 'Miaopaper' },
        { namePrefix: 'MPP_' },
      ];
  const optionalServices = readerOnly
    ? [SVC_MAIN, SVC_RXTX, 0x180F, 0x181A, 0x180A]
    : [A5_SERVICE_UUID, SVC_MAIN, SVC_RXTX, 0x180F, 0x181A, 0x180A];

  logger?.i('SCAN', `发起 Web Bluetooth 选择器 readerOnly=${readerOnly}`);
  const device = await navigator.bluetooth.requestDevice({ filters, optionalServices });
  const name = device.name || '';
  const model = resolveDeviceModel(name);
  if (!model) {
    throw new Error(`不支持的设备名称：${name || '(空)'}`);
  }
  if (readerOnly && model !== 'READER') {
    throw new Error('请选择运行第三方阅读器固件的 Miaopaper / MPP_E2S 设备');
  }
  logger?.i('SCAN', `已选择设备 name=${name} model=${model}`);
  return { device, name, model };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已取消', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('已取消', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function bookStatusError(st) {
  switch (st) {
    case ST_SLOTS_FULL: return '书库目录已满，请先删书';
    case ST_NO_SPACE: return '存储空间不足';
    case ST_BAD_PARAM: return '书名或文件参数无效';
    case ST_BUSY: return '设备忙，请稍后重试';
    default: return `写入被拒绝（请确认阅读器已解锁，0x${st.toString(16).padStart(2, '0').toUpperCase()}）`;
  }
}

function lockStatusError(st) {
  switch (st) {
    case ST_BAD_PARAM: return '图片尺寸不符';
    case ST_BUSY: return '设备忙，请稍后重试';
    case ST_LOCKED: return '阅读器已锁屏，请先解锁';
    default: return `错误码 0x${st.toString(16).padStart(2, '0').toUpperCase()}`;
  }
}

function otaStatusError(st) {
  switch (st) {
    case ST_LOW_BATT: return '电量不足（需 ≥20% 或充电中）';
    case ST_STAGE_DIRTY: return '暂存区存在未知数据，拒绝覆盖';
    case ST_BAD_IMAGE: return '镜像头或项目校验失败';
    case ST_SHA_MISMATCH: return '整包 SHA-256 校验不一致';
    case ST_SEQ: return '分片序号不连续';
    case ST_FLASH_ERR: return '暂存区 Flash 擦写失败';
    case ST_LOCKED: return '阅读器已锁屏，请先解锁';
    case ST_BAD_PARAM: return 'OTA 参数无效';
    case ST_BUSY: return '设备正忙，请稍后重试';
    default: return `设备返回错误码 0x${st.toString(16).padStart(2, '0').toUpperCase()}`;
  }
}

function stageNotReadyMessage(info) {
  switch (info.stageReason) {
    case 1: return '运行槽状态异常，无法原地升级';
    case 2: return '设备启用了安全启动或 Flash 加密';
    case 3: return `物理 Flash 容量不足（实测 ${info.flashMb || '?'} MB，需 ≥8 MB）`;
    case 4: return `暂存区与分区表重叠（0x${bytesToHex(info.stageHead)}）`;
    case 5: return '读取暂存区失败';
    case 6: return `暂存区存在未知非空数据（首字 0x${bytesToHex(info.stageHead)}）`;
    default: return '暂存区未就绪';
  }
}

function parseOtaInfo(rsp) {
  if (!rsp || rsp.length < 10 || rsp[1] !== ST_OK) {
    const st = rsp && rsp.length >= 2 ? rsp[1] : 0xFF;
    throw new Error(`读取阅读器状态失败：${otaStatusError(st)}`);
  }
  const maxSize = ((rsp[3] << 24) | (rsp[4] << 16) | (rsp[5] << 8) | rsp[6]) >>> 0;
  const flags = rsp[8];
  const info = {
    protoVer: rsp[2],
    maxSize,
    runningSlot: rsp[7],
    flags,
    charging: (flags & (1 << 0)) !== 0,
    stageOk: (flags & (1 << 1)) !== 0,
    otherStock: (flags & (1 << 2)) !== 0,
    locked: (flags & (1 << 3)) !== 0,
    hasBacklight: (flags & (1 << 4)) !== 0,
    battPct: rsp[9],
    appElfSha256: null,
    version: '',
    project: '',
    stageReason: 0,
    flashMb: 0,
    stageHead: new Uint8Array(4),
  };

  let off = 10;
  if (rsp.length >= off + 32) {
    info.appElfSha256 = rsp.slice(off, off + 32);
    off += 32;
  }
  if (rsp.length >= off + 1) {
    const vlen = rsp[off++];
    if (rsp.length >= off + vlen) {
      info.version = new TextDecoder('ascii').decode(rsp.subarray(off, off + vlen));
      off += vlen;
    }
  }
  if (rsp.length >= off + 1) {
    const plen = rsp[off++];
    if (rsp.length >= off + plen) {
      info.project = new TextDecoder('ascii').decode(rsp.subarray(off, off + plen));
      off += plen;
    }
  }
  if (rsp.length >= off + 6) {
    info.stageReason = rsp[off++];
    info.flashMb = rsp[off++];
    info.stageHead = rsp.slice(off, off + 4);
  }
  return info;
}

function parseBookWatermark(ntf, total) {
  if (!ntf || ntf.length !== 4) return -1;
  const w = (ntf[1] << 16) | (ntf[2] << 8) | ntf[3];
  return w <= total ? w : -1;
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

class ReaderSession {
  constructor(device, logger, signal) {
    this.device = device;
    this.logger = logger;
    this.signal = signal;
    this.server = null;
    this.mainChr = null;
    this.ntfChr = null;
    this.rxtxChr = null;
    this.dedicatedNotify = false;
    this.mtu = 247;
    this.notifies = [];
    this.waiters = [];
    this.failure = null;
    this.onNotifyBound = this.handleNotify.bind(this);
    this.onDisconnectBound = this.handleDisconnect.bind(this);
  }

  handleDisconnect() {
    this.failure = new Error('连接已断开');
    this.wake();
  }

  handleNotify(event) {
    const dv = event.target.value;
    if (!dv || dv.byteLength === 0) return;
    const copy = new Uint8Array(dv.byteLength);
    copy.set(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
    this.notifies.push(copy);
    this.wake();
  }

  wake() {
    while (this.waiters.length) {
      this.waiters.shift()();
    }
  }

  clearNotifications() {
    this.notifies.length = 0;
  }

  pollNotify(expectedOp) {
    if (this.failure) throw this.failure;
    while (this.notifies.length) {
      const p = this.notifies.shift();
      if (p && p.length > 0 && p[0] === expectedOp) return p;
    }
    return null;
  }

  async awaitNotify(expectedOp, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (true) {
      if (this.signal?.aborted) throw new DOMException('已取消', 'AbortError');
      const got = this.pollNotify(expectedOp);
      if (got) return got;
      const rem = end - Date.now();
      if (rem <= 0) return null;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, rem);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        this.signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(() => {
          clearTimeout(timer);
          this.signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    }
  }

  async open() {
    const remain = RECONNECT_COOLDOWN_MS - (Date.now() - lastCloseMs);
    if (lastCloseMs && remain > 0) {
      await sleep(remain, this.signal);
    }
    this.device.addEventListener('gattserverdisconnected', this.onDisconnectBound);
    this.server = await this.device.gatt.connect();
    const svc = await this.server.getPrimaryService(SVC_MAIN);
    this.mainChr = await svc.getCharacteristic(CHR_MAIN);

    try {
      this.ntfChr = await svc.getCharacteristic(CHR_MAIN_NTF);
      this.dedicatedNotify = true;
    } catch {
      this.ntfChr = this.mainChr;
      this.dedicatedNotify = false;
    }

    try {
      const rxSvc = await this.server.getPrimaryService(SVC_RXTX);
      this.rxtxChr = await rxSvc.getCharacteristic(CHR_RXTX);
    } catch {
      this.rxtxChr = null;
    }

    this.ntfChr.addEventListener('characteristicvaluechanged', this.onNotifyBound);
    await this.ntfChr.startNotifications();

    // 查询固件侧真实协商 MTU（0x19 返回第 5 字节为 att_mtu）
    try {
      this.clearNotifications();
      await this.writeMain(new Uint8Array([OP_DEV_STATUS]), true);
      const stRsp = await this.awaitNotify(OP_DEV_STATUS, 800);
      if (stRsp && stRsp.length >= 5 && stRsp[4] >= 23) {
        this.mtu = stRsp[4];
      }
    } catch {
      // 保留保守值等待后续写包自适应
    }
    this.logger?.i('XFER', `会话就绪 mtu=${this.mtu} dedicatedNotify=${this.dedicatedNotify} rxtx=${!!this.rxtxChr}`);
  }

  async writeMain(payload, withResponse = false) {
    if (this.signal?.aborted) throw new DOMException('已取消', 'AbortError');
    if (this.failure) throw this.failure;
    if (withResponse) {
      await this.mainChr.writeValueWithResponse(payload);
    } else if (typeof this.mainChr.writeValueWithoutResponse === 'function') {
      await this.mainChr.writeValueWithoutResponse(payload);
    } else {
      await this.mainChr.writeValueWithResponse(payload);
    }
  }

  async writeRxTx(payload) {
    if (!this.rxtxChr) return;
    if (typeof this.rxtxChr.writeValueWithoutResponse === 'function') {
      await this.rxtxChr.writeValueWithoutResponse(payload);
    } else {
      await this.rxtxChr.writeValueWithResponse(payload);
    }
  }

  async checkUnlockedBestEffort() {
    try {
      this.clearNotifications();
      await this.writeMain(new Uint8Array([OP_OTA_INFO]), true);
      const rsp = await this.awaitNotify(OP_OTA_INFO, 800);
      if (rsp && rsp.length >= 9 && rsp[1] === ST_OK) {
        const locked = (rsp[8] & (1 << 3)) !== 0;
        this.logger?.i('XFER', `锁屏预检 0x50 locked=${locked}`);
        if (locked) throw new Error('阅读器已锁屏，请先解锁');
      }
    } catch (err) {
      if (err?.message?.includes('锁屏')) throw err;
    }
  }

  async syncTimeBestEffort() {
    if (!this.rxtxChr) return;
    try {
      const now = new Date();
      const localUnix = Math.floor(now.getTime() / 1000) - now.getTimezoneOffset() * 60;
      const year = now.getFullYear();
      const month = now.getMonth() + 1;
      const day = now.getDate();
      const dow = now.getDay(); // 0=Sun .. 6=Sat
      const week = dow === 0 ? 7 : dow;
      const pkt = new Uint8Array([
        OP_SET_TIME,
        (localUnix >>> 24) & 0xFF,
        (localUnix >>> 16) & 0xFF,
        (localUnix >>> 8) & 0xFF,
        localUnix & 0xFF,
        (year >>> 8) & 0xFF,
        year & 0xFF,
        month,
        day,
        week,
      ]);
      await this.writeRxTx(pkt);
    } catch {
      // 对时失败不影响传书或锁屏
    }
  }

  async compactCatalogBestEffort() {
    try {
      this.clearNotifications();
      await this.writeMain(new Uint8Array([OP_CATALOG_COMPACT]), true);
      await this.awaitNotify(OP_CATALOG_COMPACT, 1500);
    } catch {
      // 忽略旧固件不支持
    }
  }

  async close() {
    try {
      this.ntfChr?.removeEventListener('characteristicvaluechanged', this.onNotifyBound);
      this.device.removeEventListener('gattserverdisconnected', this.onDisconnectBound);
      if (this.server?.connected) {
        this.server.disconnect();
      }
    } catch {
      // 忽略关闭异常
    } finally {
      lastCloseMs = Date.now();
    }
  }
}

/**
 * 上传电子书到阅读器（自动对时、清理残槽、8 KiB 窗口流控）。
 */
export async function uploadBookToReader(device, titleBytes, bookBytes, enc, { onStage, signal, logger } = {}) {
  const total = bookBytes.length;
  onStage?.('连接阅读器…', '', null);
  const s = new ReaderSession(device, logger, signal);
  try {
    await s.open();
    await s.checkUnlockedBestEffort();
    await s.syncTimeBestEffort();
    await s.compactCatalogBestEffort();

    onStage?.('准备传输…', '', 0);
    const beginPkt = new Uint8Array(6 + titleBytes.length);
    beginPkt[0] = OP_BOOK_BEGIN;
    beginPkt[1] = titleBytes.length;
    beginPkt.set(titleBytes, 2);
    beginPkt[2 + titleBytes.length] = (total >>> 16) & 0xFF;
    beginPkt[3 + titleBytes.length] = (total >>> 8) & 0xFF;
    beginPkt[4 + titleBytes.length] = total & 0xFF;
    beginPkt[5 + titleBytes.length] = enc === 1 ? 1 : 0;

    s.clearNotifications();
    await s.writeMain(beginPkt, true);
    const ack = await s.awaitNotify(OP_BOOK_BEGIN, 6000);
    if (!ack || ack.length < 2) throw new Error('设备无响应');
    if (ack[1] !== ST_OK) throw new Error(bookStatusError(ack[1]));

    const chunkMax = Math.max(16, Math.min(243, s.mtu - 4));
    const windowBytes = Math.min(8192, Math.max(chunkMax * 8, chunkMax * 32));
    logger?.i('BOOK', `流控参数 mtu=${s.mtu} chunkMax=${chunkMax} window=${windowBytes} dedicatedNotify=${s.dedicatedNotify}`);

    let sent = 0;
    let acked = 0;
    let pkts = 0;
    let writeMs = 0;
    let waitAckMs = 0;
    let lastUiMs = 0;
    const startMs = performance.now();

    const drainWatermarks = () => {
      while (true) {
        const ntf = s.pollNotify(OP_BOOK_DATA);
        if (!ntf) return;
        const w = parseBookWatermark(ntf, total);
        if (w < 0) continue;
        if (w === 0 && sent > chunkMax) throw new Error('设备中止了接收，请重试');
        if (w > acked) acked = w;
      }
    };

    const awaitWatermark = async (targetMin) => {
      const w0 = performance.now();
      const end = w0 + WINDOW_TIMEOUT_MS;
      while (acked < targetMin) {
        const rem = end - performance.now();
        if (rem <= 0) throw new Error('传输超时，设备未确认进度');
        const ntf = await s.awaitNotify(OP_BOOK_DATA, rem);
        if (!ntf) throw new Error('传输超时，设备未确认进度');
        const w = parseBookWatermark(ntf, total);
        if (w < 0) continue;
        if (w === 0 && sent > chunkMax) throw new Error('设备中止了接收，请重试');
        if (w > acked) acked = w;
      }
      waitAckMs += performance.now() - w0;
    };

    while (sent < total) {
      drainWatermarks();
      if (sent - acked >= windowBytes) {
        await awaitWatermark(acked + 1);
        continue;
      }
      const take = Math.min(chunkMax, total - sent);
      const pkt = new Uint8Array(1 + take);
      pkt[0] = OP_BOOK_DATA;
      pkt.set(bookBytes.subarray(sent, sent + take), 1);
      const t0 = performance.now();
      await s.writeMain(pkt, false);
      writeMs += performance.now() - t0;
      pkts++;
      sent += take;

      const now = performance.now();
      if (now - lastUiMs >= 150 || sent === total) {
        lastUiMs = now;
        const secs = Math.max(0.1, (now - startMs) / 1000);
        const kbps = (Math.max(acked, sent / 2) / 1024) / secs;
        onStage?.('传输电子书', `${Math.floor(sent / 1024)} / ${Math.ceil(total / 1024)} KB (${kbps.toFixed(1)} KB/s)`, sent / total);
      }
    }

    const drainEnd = performance.now() + 1500;
    while (acked < total) {
      const rem = drainEnd - performance.now();
      if (rem <= 0) break;
      const ntf = await s.awaitNotify(OP_BOOK_DATA, Math.min(rem, 250));
      if (!ntf) continue;
      const w = parseBookWatermark(ntf, total);
      if (w === 0) throw new Error('设备中止了接收，请重试');
      if (w > acked) acked = w;
    }

    const elapsedS = Math.max(0.1, (performance.now() - startMs) / 1000);
    const avgKbps = (total / 1024) / elapsedS;
    const avgWriteMs = pkts ? writeMs / pkts : 0;
    logger?.i('BOOK', `发送完成 total=${total} B acked=${acked} 耗时=${elapsedS.toFixed(2)}s 均速=${avgKbps.toFixed(1)} KB/s pkts=${pkts} avgWriteMs=${avgWriteMs.toFixed(2)} waitAckMs=${waitAckMs.toFixed(0)}`);

    onStage?.('保存书籍…', '', 1);
    s.clearNotifications();
    await s.writeMain(new Uint8Array([OP_BOOK_END]), true);
    const endAck = await s.awaitNotify(OP_BOOK_END, 12000);
    if (!endAck || endAck.length < 6) throw new Error('等待保存确认超时');
    const written = (endAck[3] << 16) | (endAck[4] << 8) | endAck[5];
    if (endAck[1] !== ST_OK || written !== total) {
      throw new Error(`校验失败（已收 ${written} / ${total} B）`);
    }
  } finally {
    await s.close();
  }
}

/**
 * 上传 4000 字节锁屏图片（逐包确认，零丢包）。
 */
export async function uploadLockImageToReader(device, payload, { onStage, signal, logger } = {}) {
  if (!payload || payload.length !== LOCK_IMAGE_BYTES) {
    throw new Error('锁屏图大小必须为 4000 B');
  }
  const startMs = performance.now();
  onStage?.('连接阅读器…', '', null);
  const s = new ReaderSession(device, logger, signal);
  try {
    await s.open();
    await s.checkUnlockedBestEffort();
    await s.syncTimeBestEffort();

    onStage?.('传输锁屏图…', '0 / 4000 B', 0);
    s.clearNotifications();
    await s.writeMain(new Uint8Array([
      OP_LOCK_BEGIN,
      0x00,
      (LOCK_IMAGE_BYTES >>> 8) & 0xFF,
      LOCK_IMAGE_BYTES & 0xFF,
    ]), true);
    const bAck = await s.awaitNotify(OP_LOCK_BEGIN, 5000);
    if (!bAck || bAck.length < 2) throw new Error('设备无响应');
    if (bAck[1] !== ST_OK) throw new Error(lockStatusError(bAck[1]));

    const chunkMax = Math.max(16, Math.min(200, s.mtu - 6));
    let off = 0;
    while (off < LOCK_IMAGE_BYTES) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      const take = Math.min(chunkMax, LOCK_IMAGE_BYTES - off);
      const pkt = new Uint8Array(3 + take);
      pkt[0] = OP_LOCK_DATA;
      pkt[1] = (off >>> 8) & 0xFF;
      pkt[2] = off & 0xFF;
      pkt.set(payload.subarray(off, off + take), 3);

      s.clearNotifications();
      await s.writeMain(pkt, true);
      const dAck = await s.awaitNotify(OP_LOCK_DATA, 5000);
      if (!dAck || dAck.length < 2 || dAck[1] !== ST_OK) {
        const dst = dAck && dAck.length >= 2 ? dAck[1] : 0xFF;
        throw new Error(`写入锁屏图失败：${lockStatusError(dst)}`);
      }
      off += take;
      onStage?.('传输锁屏图…', `${off} / ${LOCK_IMAGE_BYTES} B`, off / LOCK_IMAGE_BYTES);
    }

    onStage?.('应用锁屏图…', '', 1);
    s.clearNotifications();
    await s.writeMain(new Uint8Array([OP_LOCK_END]), true);
    const eAck = await s.awaitNotify(OP_LOCK_END, 6000);
    if (!eAck || eAck.length < 2 || eAck[1] !== ST_OK) {
      const est = eAck && eAck.length >= 2 ? eAck[1] : 0xFF;
      throw new Error(`保存锁屏图失败：${lockStatusError(est)}`);
    }
    logger?.i('LOCK', `锁屏图应用成功 耗时=${((performance.now() - startMs) / 1000).toFixed(2)}s`);
  } finally {
    await s.close();
  }
}

/**
 * 通过 0x50..0x54 对运行第三方固件的阅读器进行原生 BLE 原地 OTA。
 */
export async function flashReaderOta(device, fwInfo, { onStage, signal, logger } = {}) {
  const firmware = fwInfo.bytes;
  if (!firmware || firmware.length < 0x10000) {
    throw new Error('固件体积过小，不是有效的阅读器镜像');
  }
  if (fwInfo.projectName !== 'miaopaper_e2_e2s') {
    throw new Error('仅支持 miaopaper_e2_e2s 固件');
  }

  onStage?.('连接阅读器…', '', null);
  const s = new ReaderSession(device, logger, signal);
  let transferStarted = false;
  let verifiedApplied = false;
  try {
    await s.open();
    onStage?.('检查设备…', '', null);
    s.clearNotifications();
    await s.writeMain(new Uint8Array([OP_OTA_INFO]), true);
    const infoRsp = await s.awaitNotify(OP_OTA_INFO, 4000);
    if (!infoRsp) {
      throw new Error('当前阅读器固件暂不支持蓝牙直刷，请先在原厂同步模式更新一次本版本');
    }
    const info = parseOtaInfo(infoRsp);
    logger?.i('MPOTA', `设备状态 slot=${info.runningSlot} ver=${info.version} batt=${info.battPct}% chg=${info.charging} locked=${info.locked} stageOk=${info.stageOk}`);
    if (info.locked) throw new Error('阅读器已锁屏，请先解锁');
    if (!info.stageOk) throw new Error(stageNotReadyMessage(info));
    if (firmware.length > info.maxSize) {
      throw new Error(`固件过大（上限 ${Math.floor(info.maxSize / 1024)} KB）`);
    }
    if (!info.charging && info.battPct !== 0xFF && info.battPct < 20) {
      throw new Error(`电量不足（${info.battPct}%），需 ≥20% 或充电中`);
    }

    onStage?.('准备写入…', '', 0);
    const beginPkt = new Uint8Array(37);
    beginPkt[0] = OP_OTA_BEGIN;
    beginPkt[1] = (firmware.length >>> 24) & 0xFF;
    beginPkt[2] = (firmware.length >>> 16) & 0xFF;
    beginPkt[3] = (firmware.length >>> 8) & 0xFF;
    beginPkt[4] = firmware.length & 0xFF;
    beginPkt.set(fwInfo.sha256Bytes, 5);

    s.clearNotifications();
    await s.writeMain(beginPkt, true);
    const bAck = await s.awaitNotify(OP_OTA_BEGIN, 20000);
    if (!bAck || bAck.length < 6 || bAck[1] !== ST_OK) {
      const st = bAck && bAck.length >= 2 ? bAck[1] : 0xFF;
      throw new Error(`启动升级失败：${otaStatusError(st)}`);
    }
    const peerChunk = (bAck[2] << 8) | bAck[3];
    const peerWin = (bAck[4] << 8) | bAck[5];
    const chunkMax = Math.max(16, Math.min(peerChunk, Math.max(16, s.mtu - 7)));
    const windowBytes = Math.max(512, Math.min(peerWin, 8192));
    logger?.i('MPOTA', `OP_BEGIN ok chunkMax=${chunkMax} window=${windowBytes} mtu=${s.mtu}`);
    transferStarted = true;

    const total = firmware.length;
    let sent = 0;
    let acked = 0;
    let retx = 0;
    let lastUiMs = 0;
    const startMs = performance.now();
    s.clearNotifications();

    const handleOtaNtf = (ntf) => {
      if (!ntf || ntf.length < 6) return;
      const st = ntf[1];
      const written = ((ntf[2] << 24) | (ntf[3] << 16) | (ntf[4] << 8) | ntf[5]) >>> 0;
      if (st === ST_OK) {
        if (written > acked && written <= total) acked = written;
      } else if (st === ST_SEQ) {
        if (written <= total) {
          acked = written;
          sent = written;
          retx++;
        }
      } else {
        throw new Error(`写入固件失败：${otaStatusError(st)}`);
      }
    };

    while (acked < total) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      let got;
      while ((got = s.pollNotify(OP_OTA_DATA)) !== null) {
        handleOtaNtf(got);
      }
      if (acked >= total) break;

      if (sent < total && sent - acked < windowBytes) {
        const take = Math.min(chunkMax, total - sent);
        const pkt = new Uint8Array(4 + take);
        pkt[0] = OP_OTA_DATA;
        pkt[1] = (sent >>> 16) & 0xFF;
        pkt[2] = (sent >>> 8) & 0xFF;
        pkt[3] = sent & 0xFF;
        pkt.set(firmware.subarray(sent, sent + take), 4);
        await s.writeMain(pkt, false);
        sent += take;

        const now = performance.now();
        if (now - lastUiMs >= 120 || sent === total) {
          lastUiMs = now;
          const secs = Math.max(0.1, (now - startMs) / 1000);
          const kbps = (Math.max(acked, sent / 2) / 1024) / secs;
          onStage?.('写入固件', `${Math.floor(acked / 1024)} / ${Math.ceil(total / 1024)} KB (${kbps.toFixed(1)} KB/s)`, acked / total);
        }
        continue;
      }

      const ntf = await s.awaitNotify(OP_OTA_DATA, OTA_WINDOW_TIMEOUT_MS);
      if (!ntf) {
        if (acked < total) {
          const take = Math.min(chunkMax, total - acked);
          const pkt = new Uint8Array(4 + take);
          pkt[0] = OP_OTA_DATA;
          pkt[1] = (acked >>> 16) & 0xFF;
          pkt[2] = (acked >>> 8) & 0xFF;
          pkt[3] = acked & 0xFF;
          pkt.set(firmware.subarray(acked, acked + take), 4);
          await s.writeMain(pkt, false);
          sent = acked + take;
          retx++;
        }
        continue;
      }
      handleOtaNtf(ntf);
    }

    const elapsedS = Math.max(0.1, (performance.now() - startMs) / 1000);
    logger?.i('MPOTA', `流传输完成 total=${total} B 耗时=${elapsedS.toFixed(2)}s 均速=${((total / 1024) / elapsedS).toFixed(1)} KB/s retx=${retx}`);

    onStage?.('校验固件…', '', 1);
    s.clearNotifications();
    await s.writeMain(new Uint8Array([OP_OTA_END]), true);
    const eAck = await s.awaitNotify(OP_OTA_END, 25000);
    if (!eAck || eAck.length < 2 || eAck[1] !== ST_OK) {
      const st = eAck && eAck.length >= 2 ? eAck[1] : 0xFF;
      throw new Error(`校验失败：${otaStatusError(st)}`);
    }
    verifiedApplied = true;
  } catch (err) {
    if (transferStarted && !verifiedApplied) {
      try {
        await s.writeMain(new Uint8Array([OP_OTA_ABORT]), false);
      } catch {
        // 忽略取消异常
      }
    }
    throw err;
  } finally {
    await s.close();
  }

  onStage?.('写入并重启…', '请勿断电', null);
  await sleep(5000, signal);

  // 尝试回连同一设备对象核验 ELF SHA-256（部分浏览器不支持无扫描静默重连，做容错提示）
  onStage?.('验证新固件…', '', null);
  const vs = new ReaderSession(device, logger, signal);
  try {
    await vs.open();
    vs.clearNotifications();
    await vs.writeMain(new Uint8Array([OP_OTA_INFO]), true);
    const rsp = await vs.awaitNotify(OP_OTA_INFO, 4000);
    if (rsp) {
      const after = parseOtaInfo(rsp);
      if (fwInfo.appElfSha256 && after.appElfSha256) {
        if (equalBytes(fwInfo.appElfSha256, after.appElfSha256)) {
          return { title: '更新完成', detail: after.version ? `v${after.version}` : '新版本', tone: 'success' };
        }
        return { title: '版本未变化', detail: '请检查电量后重试', tone: 'warning' };
      }
      return { title: '更新完成', detail: '已重新上线', tone: 'success' };
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    logger?.w('MPOTA', `重启回连验证跳过: ${err.message}`);
  } finally {
    await vs.close();
  }
  return { title: '已写入，未确认回连', detail: '等待阅读器重启完成即可', tone: 'warning' };
}
