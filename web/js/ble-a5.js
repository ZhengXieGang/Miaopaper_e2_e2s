/**
 * Paperang E2 / E2S 原厂 A5 BLE 协议栈与刷机流程（Web Bluetooth，1:1 对齐 A5Protocol.java / A5Flasher.java）。
 */

import { MAX_IMAGE, sha256Bytes, bytesToHex } from './media.js';

export const A5_SERVICE_UUID = '0000ff00-c243-40b9-ac41-a10ba3ad5d1a';
export const A5_DATA_UUID = '0000ff01-c243-40b9-ac41-a10ba3ad5d1a';
export const A5_WRITE_UUID = '0000ff02-c243-40b9-ac41-a10ba3ad5d1a';
export const A5_CONTROL_UUID = '0000ff03-c243-40b9-ac41-a10ba3ad5d1a';

const MAX_PAYLOAD = 4114;
const REQUEST = 1;
const RESPONSE = 2;
const SYSTEM = 1;
const SERIAL = 2;
const VERSION = 7;
const MODEL = 8;
const SELECT = 19;
const HANDSHAKE = 23;
const ROUTE = 240;
const EMPTY = new Uint8Array(0);
const RECONNECT_COOLDOWN_MS = 700;
const NOTICE_GRACE_MS = 3000;

export function isStockVersion(version) {
  return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version);
}

/**
 * 原厂 CRC32Util.crc32_standard：标准反射型 CRC-32，初始值 896963873 (0x35769521)。
 */
export function a5Crc32(bytes, off = 0, len = bytes.length - off) {
  let crc = (896963873 ^ 0xFFFFFFFF) >>> 0;
  for (let i = off; i < off + len; i++) {
    crc ^= bytes[i] & 0xFF;
    for (let k = 0; k < 8; k++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function le16(b, off) {
  return (b[off] & 0xFF) | ((b[off + 1] & 0xFF) << 8);
}

function le32(b, off) {
  return (le16(b, off) + le16(b, off + 2) * 0x10000) >>> 0;
}

function put16(b, off, n) {
  b[off] = n & 0xFF;
  b[off + 1] = (n >>> 8) & 0xFF;
}

function encodeLe16(n) {
  return new Uint8Array([n & 0xFF, (n >>> 8) & 0xFF]);
}

function encodeLe32(n) {
  return new Uint8Array([
    n & 0xFF,
    (n >>> 8) & 0xFF,
    (n >>> 16) & 0xFF,
    (n >>> 24) & 0xFF,
  ]);
}

function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function a5EncodeFrame(parent, child, type, content = EMPTY) {
  if ((parent & ~0xFF) !== 0 || (child & ~0xFF) !== 0 || (type & ~0xFF) !== 0 || content.length > MAX_PAYLOAD - 5) {
    throw new Error('Invalid A5 frame fields');
  }
  const payloadLength = 5 + content.length;
  const out = new Uint8Array(payloadLength + 9);
  out[0] = 0xA5;
  out[1] = 1;
  put16(out, 2, payloadLength);
  out[4] = parent;
  out[5] = child;
  out[6] = type;
  put16(out, 7, content.length);
  out.set(content, 9);
  const crc = a5Crc32(out, 4, payloadLength);
  out[4 + payloadLength] = crc & 0xFF;
  out[5 + payloadLength] = (crc >>> 8) & 0xFF;
  out[6 + payloadLength] = (crc >>> 16) & 0xFF;
  out[7 + payloadLength] = (crc >>> 24) & 0xFF;
  out[out.length - 1] = 0x5A;
  return out;
}

function isE2OrE2sAscii(data, start, end) {
  const len = end - start;
  if (len === 2) return data[start] === 0x45 && data[start + 1] === 0x32; // "E2"
  if (len === 3) return data[start] === 0x45 && data[start + 1] === 0x32 && data[start + 2] === 0x53; // "E2S"
  return false;
}

/** 校验 (1,8) 型号返回是否为 Paperang E2 或 E2S（兼容裸 ASCII 与原厂 TLV）。 */
export function isSupportedA5Model(model) {
  if (!model || !model.length) return false;
  if (isE2OrE2sAscii(model, 0, model.length)) return true;
  if (model.length < 9 || model[0] !== 1) return false;
  const typeLen = le16(model, 1);
  if (typeLen < 1 || typeLen > 4) return false;
  const nameOff = typeLen + 3;
  if (model.length < nameOff + 5 || model[nameOff] !== 2) return false;
  const nameLen = le16(model, nameOff + 1);
  if (nameLen < 2 || nameLen !== model.length - nameOff - 3) return false;
  const start = nameOff + 3;
  let end = model.length;
  while (end > start && model[end - 1] === 0) end--;
  return isE2OrE2sAscii(model, start, end);
}

/** A5 响应帧流式解析器（可分片喂入 FF01 通知字节，自动跳过脏字节）。 */
export class A5StreamParser {
  constructor() {
    this.rx = new Uint8Array(MAX_PAYLOAD + 9);
    this.used = 0;
  }

  reset() {
    this.used = 0;
  }

  feed(fragment, matchParent, matchChild) {
    for (let i = 0; i < fragment.length; i++) {
      if (this.used >= this.rx.length) {
        this.used = 0;
      }
      this.rx[this.used++] = fragment[i];
      while (this.used > 0) {
        let discard = 1;
        if (this.rx[0] === 0xA5) {
          if (this.used < 2) break;
          if (this.rx[1] === 1) {
            if (this.used < 4) break;
            const payloadLength = le16(this.rx, 2);
            if (payloadLength >= 5 && payloadLength <= MAX_PAYLOAD) {
              const total = payloadLength + 9;
              if (this.used < total) break;
              if (this.rx[total - 1] === 0x5A && a5Crc32(this.rx, 4, payloadLength) === le32(this.rx, 4 + payloadLength)) {
                if (le16(this.rx, 7) === payloadLength - 5 && this.rx[6] === RESPONSE &&
                    this.rx[4] === matchParent && this.rx[5] === matchChild) {
                  const content = this.rx.slice(9, 4 + payloadLength);
                  this.used = 0;
                  return content;
                }
                discard = total;
              }
            }
          }
        }
        this.used -= discard;
        if (this.used > 0) {
          this.rx.copyWithin(0, discard, discard + this.used);
        }
      }
    }
    return null;
  }
}

function parseReply(content) {
  if (content.length < 3 || le16(content, 1) !== content.length - 3) {
    throw new Error('A5 状态/数据长度格式不正确');
  }
  return {
    status: content[0] & 0xFF,
    data: content.slice(3),
  };
}

function parseOk(content, child) {
  const r = parseReply(content);
  if (r.status !== 1) throw new Error(`查询 (1,${child}) 失败`);
  return r.data;
}

function parseAsciiText(data, field) {
  if (data.length === 0 || data.length > 64) throw new Error(`${field}长度不正确`);
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) end--;
  if (end === 0) throw new Error(`${field}为空`);
  let out = '';
  for (let i = 0; i < end; i++) {
    const b = data[i];
    if (b < 0x21 || b > 0x7E) throw new Error(`${field}包含无效字符`);
    out += String.fromCharCode(b);
  }
  return out;
}

function intValue(data) {
  if (data.length >= 4) return le32(data, 0);
  if (data.length >= 2) return le16(data, 0);
  return -1;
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

let lastA5CloseMs = 0;

class A5Session {
  constructor(device, logger, signal) {
    this.device = device;
    this.logger = logger;
    this.signal = signal;
    this.server = null;
    this.dataChr = null;
    this.writeChr = null;
    this.controlChr = null;
    this.parser = new A5StreamParser();
    this.pending = null;
    this.failure = null;
    this.ready = false;
    this.typeNotice = false;
    this.peerSegment = 0;
    this.controlWaiters = [];
    this.onDataBound = this.handleData.bind(this);
    this.onControlBound = this.handleControl.bind(this);
    this.onDisconnectBound = this.handleDisconnect.bind(this);
  }

  handleDisconnect() {
    this.fail(new Error('连接已断开'));
  }

  fail(err) {
    if (!this.failure) this.failure = err;
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(this.failure);
    }
    while (this.controlWaiters.length) {
      this.controlWaiters.shift()();
    }
  }

  handleControl(event) {
    const dv = event.target.value;
    if (!dv || dv.byteLength === 0) return;
    const val = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    this.logger?.i('E2S', `FF03 控制通知 ${val.length} B: ${bytesToHex(val)}`);
    if (val[0] === 1) {
      if (val.length !== 2 || val[1] !== 3) {
        this.fail(new Error('FF03 设备类型通知不符合 E2 / E2S'));
        return;
      }
      this.typeNotice = true;
    } else if (val[0] === 2) {
      const seg = val.length === 3 ? (val[1] | (val[2] << 8)) : 0;
      if (seg < 20 || seg > 514) {
        this.fail(new Error('FF03 分段长度通知无效'));
        return;
      }
      this.peerSegment = seg;
    }
    while (this.controlWaiters.length) {
      this.controlWaiters.shift()();
    }
  }

  handleData(event) {
    if (!this.pending || !this.ready || this.failure) return;
    const dv = event.target.value;
    if (!dv || dv.byteLength === 0) return;
    const frag = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    const content = this.parser.feed(frag, this.pending.parent, this.pending.child);
    if (content) {
      const p = this.pending;
      this.pending = null;
      p.resolve(content);
    }
  }

  async open() {
    const remain = RECONNECT_COOLDOWN_MS - (Date.now() - lastA5CloseMs);
    if (lastA5CloseMs && remain > 0) {
      await sleep(remain, this.signal);
    }
    this.device.addEventListener('gattserverdisconnected', this.onDisconnectBound);
    this.server = await this.device.gatt.connect();
    const service = await this.server.getPrimaryService(A5_SERVICE_UUID);
    this.dataChr = await service.getCharacteristic(A5_DATA_UUID);
    this.writeChr = await service.getCharacteristic(A5_WRITE_UUID);
    this.controlChr = await service.getCharacteristic(A5_CONTROL_UUID);

    this.dataChr.addEventListener('characteristicvaluechanged', this.onDataBound);
    this.controlChr.addEventListener('characteristicvaluechanged', this.onControlBound);
    await this.dataChr.startNotifications();
    await this.controlChr.startNotifications();

    // 等待 FF03 设备类型与分段长度就绪通知（最多 3 s）
    const deadline = Date.now() + NOTICE_GRACE_MS;
    while ((!this.typeNotice || this.peerSegment === 0) && !this.failure) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, left);
        this.controlWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (this.failure) throw this.failure;
    if (this.peerSegment === 0) {
      this.peerSegment = 182;
      this.logger?.w('E2S', '未收到完整 FF03 就绪通知，按默认分段 182 B 继续');
    }
    this.ready = true;
    this.logger?.i('E2S', `A5 会话就绪 segment=${this.peerSegment} ff03=${this.typeNotice}`);
  }

  async sendFrame(frame) {
    let offset = 0;
    while (offset < frame.length) {
      if (this.signal?.aborted) throw new DOMException('已取消', 'AbortError');
      if (this.failure) throw this.failure;
      const max = Math.min(this.peerSegment, 512);
      const part = frame.subarray(offset, Math.min(offset + max, frame.length));
      try {
        if (typeof this.writeChr.writeValueWithoutResponse === 'function' && this.writeChr.properties.writeWithoutResponse) {
          await this.writeChr.writeValueWithoutResponse(part);
        } else {
          await this.writeChr.writeValueWithResponse(part);
        }
      } catch (err) {
        // 若浏览器底层报告单次写入超长，自适应降级分段重试
        if (this.peerSegment > 20 && /length|size|too long|exceed/i.test(err?.message || '')) {
          this.logger?.w('E2S', `FF02 分段 ${this.peerSegment} 超限，降级至 20 B`);
          this.peerSegment = 20;
          continue;
        }
        throw err;
      }
      offset += part.length;
    }
  }

  async request(parent, child, content = EMPTY, timeoutMs = 5000) {
    if (this.failure) throw this.failure;
    const frame = a5EncodeFrame(parent, child, REQUEST, content);
    this.parser.reset();

    let timer = null;
    const onAbort = () => this.fail(new DOMException('已取消', 'AbortError'));
    this.signal?.addEventListener('abort', onAbort, { once: true });

    const waitPromise = new Promise((resolve, reject) => {
      this.pending = { parent, child, resolve, reject };
      timer = setTimeout(() => {
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(new Error(`等待 A5 (${parent},${child}) 应答超时`));
        }
      }, timeoutMs);
    });

    try {
      await this.sendFrame(frame);
      return await waitPromise;
    } catch (err) {
      this.fail(err);
      throw err;
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', onAbort);
      this.pending = null;
      this.parser.reset();
    }
  }

  async close() {
    try {
      this.dataChr?.removeEventListener('characteristicvaluechanged', this.onDataBound);
      this.controlChr?.removeEventListener('characteristicvaluechanged', this.onControlBound);
      this.device.removeEventListener('gattserverdisconnected', this.onDisconnectBound);
      if (this.server?.connected) {
        this.server.disconnect();
      }
    } catch {
      // 忽略断开收尾异常
    } finally {
      lastA5CloseMs = Date.now();
    }
  }
}

async function querySystem(session, child) {
  return parseOk(await session.request(SYSTEM, child, EMPTY, 3000), child);
}

async function handshake(session) {
  const challenge = new Uint8Array(16);
  const hexChars = '0123456789abcdef';
  const rand = new Uint8Array(16);
  crypto.getRandomValues(rand);
  for (let i = 0; i < 16; i++) {
    challenge[i] = hexChars.charCodeAt(rand[i] & 15);
  }
  const req = new Uint8Array(3 + 16);
  req[0] = 1;
  put16(req, 1, 16);
  req.set(challenge, 3);
  const tlvs = parseOk(await session.request(SYSTEM, HANDSHAKE, req, 5000), HANDSHAKE);

  let seen = 0;
  for (let off = 0; off < tlvs.length;) {
    if (tlvs.length - off < 3) throw new Error('握手参数头不完整');
    const id = tlvs[off];
    const len = le16(tlvs, off + 1);
    off += 3;
    if (id < 1 || id > 4 || (seen & (1 << id)) !== 0 || len === 0 || len > tlvs.length - off) {
      throw new Error('握手参数格式不正确');
    }
    if (id === 1) {
      if (len !== challenge.length) throw new Error('握手 challenge 长度不匹配');
      for (let i = 0; i < len; i++) {
        if (tlvs[off + i] !== challenge[i]) throw new Error('握手 challenge 不匹配');
      }
    }
    seen |= (1 << id);
    off += len;
  }
  if ((seen & 0x0E) !== 0x0E) throw new Error('握手缺少必要参数');
}

async function inspectDevice(session, logger) {
  await handshake(session);
  const sn = parseAsciiText(await querySystem(session, SERIAL), '序列号');
  const model = await querySystem(session, MODEL);
  if (!isSupportedA5Model(model)) {
    throw new Error('不支持的设备型号（仅支持 E2 / E2S）');
  }
  const version = parseAsciiText(await querySystem(session, VERSION), '版本');
  logger?.i('A5', `握手与读取信息成功 snLen=${sn.length} modelBytes=${model.length} version=${version}`);
  return version;
}

/**
 * 通过原厂 A5 协议刷入固件（支持从非原厂测试固件先切回原厂）。
 */
export async function flashViaA5(device, fwInfo, { onStage, signal, logger } = {}) {
  const image = fwInfo.bytes;
  if (!image || image.length < 0x1000 || image.length > MAX_IMAGE || image[0] !== 0xE9) {
    return { title: '无法刷入', detail: '镜像校验失败', tone: 'error' };
  }
  const checkSha = bytesToHex(await sha256Bytes(image));
  if (checkSha.toLowerCase() !== fwInfo.sha256.toLowerCase()) {
    return { title: '无法刷入', detail: '镜像校验失败', tone: 'error' };
  }

  onStage?.('检查设备…', '', null);
  const inspectSession = new A5Session(device, logger, signal);
  let version;
  try {
    await inspectSession.open();
    version = await inspectDevice(inspectSession, logger);
    if (!isStockVersion(version)) {
      const route = await querySystem(inspectSession, ROUTE).catch(() => null);
      if (!route || route.length !== 1 || route[0] !== 1) {
        return { title: '无法刷入', detail: '固件不支持切回原厂', tone: 'error' };
      }
      const sel = parseReply(await inspectSession.request(SYSTEM, SELECT, EMPTY, 10000));
      if (sel.status !== 1) {
        return { title: '无法刷入', detail: `设备拒绝切换（${sel.status}）`, tone: 'error' };
      }
      return { title: '已发起切回原厂', detail: '请等待设备重启进入原厂同步模式后再刷入', tone: 'warning' };
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return { title: '无法刷入', detail: err.message || '连接设备失败', tone: 'error' };
  } finally {
    await inspectSession.close();
  }

  onStage?.('已是原厂固件', '开始写入', null);
  const uploadSession = new A5Session(device, logger, signal);
  let endNote = '';
  try {
    await uploadSession.open();
    const curVer = await inspectDevice(uploadSession, logger);
    if (!isStockVersion(curVer)) {
      return { title: '刷入失败', detail: `当前 ${curVer}，仅原厂固件可刷入`, tone: 'error' };
    }
    const rawBatt = intValue(await querySystem(uploadSession, 11));
    const batt = Math.floor(rawBatt / 10);
    if (rawBatt < 0 || batt < 20) {
      return { title: '刷入失败', detail: `电量 ${batt}%，需 ≥20%`, tone: 'error' };
    }
    const maxLen = intValue(await querySystem(uploadSession, 20));
    if (maxLen < 200 || maxLen > 5000) {
      return { title: '刷入失败', detail: '设备参数不可用', tone: 'error' };
    }
    const chunk = Math.min(maxLen - 18, 4096);
    if (chunk < 256) {
      return { title: '刷入失败', detail: '设备块长不可用', tone: 'error' };
    }
    const maxCache = intValue(await querySystem(uploadSession, 32));
    if (maxCache < 1) {
      return { title: '刷入失败', detail: '设备缓存不可用', tone: 'error' };
    }

    const startPayload = concatBytes(new Uint8Array([1, 2, 0, 1, 0, 2, 4, 0]), encodeLe32(image.length));
    const startAck = parseReply(await uploadSession.request(2, 1, startPayload, 15000));
    if (startAck.status !== 1) {
      return { title: '刷入失败', detail: '设备拒绝写入', tone: 'error' };
    }

    const total = Math.ceil(image.length / chunk);
    logger?.i('A5', `开始写入 stock=${curVer} batt=${batt}% maxLen=${maxLen} chunk=${chunk} maxCache=${maxCache} chunks=${total}`);
    const t0 = performance.now();
    let index = 1;
    let resumes = 0;

    while (index <= total) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      const offset = (index - 1) * chunk;
      const length = Math.min(chunk, image.length - offset);
      const content = concatBytes(encodeLe16(index), encodeLe16(length), image.subarray(offset, offset + length));
      const ack = parseReply(await uploadSession.request(2, 3, content, 20000));
      if (ack.status === 1) {
        const done = index;
        index++;
        if (done === 1 || done % 40 === 0 || done === total) {
          const secs = Math.max(0.05, (performance.now() - t0) / 1000);
          const kbps = (Math.min(done * chunk, image.length) / 1024) / secs;
          logger?.i('A5', `分块写入进度 ${done}/${total} (${kbps.toFixed(1)} KB/s)`);
        }
        onStage?.('写入固件', `${done} / ${total}`, done / total);
        continue;
      }
      const resume = ack.data.length >= 4 ? le32(ack.data, 0) : -1;
      if (resume >= 1 && resume <= total && ++resumes <= 8) {
        logger?.w('A5', `分块 ${index}/${total} 回退续传 -> ${resume} (第 ${resumes} 次)`);
        index = resume;
        continue;
      }
      return { title: '刷入失败', detail: `块 ${index}/${total} 被拒`, tone: 'error' };
    }

    try {
      const endAck = parseReply(await uploadSession.request(2, 2, EMPTY, 20000));
      logger?.i('A5', `结束指令 (2,2) 应答 status=${endAck.status}`);
      if (endAck.status !== 1) endNote = `结束状态 ${endAck.status}；`;
    } catch (err) {
      logger?.w('A5', `结束指令 (2,2) 应答丢失，继续触发重启: ${err.message}`);
      endNote = '结束应答丢失；';
    }
  } finally {
    await uploadSession.close();
  }

  // 新会话握手并发送 (1,19) 触发升级重启（最多重试 3 次）
  let triggerConfirmed = false;
  let triggerDispatched = false;
  let triggerError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (signal?.aborted) break;
    const triggerSession = new A5Session(device, logger, signal);
    let sentThis = false;
    try {
      await triggerSession.open();
      await handshake(triggerSession);
      sentThis = true;
      triggerDispatched = true;
      const tr = parseReply(await triggerSession.request(1, 19, EMPTY, 8000));
      logger?.i('A5', `OTA 触发 (1,19) 第 ${attempt} 次应答 status=${tr.status}`);
      triggerConfirmed = true;
      triggerError = null;
      break;
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      triggerError = err;
      logger?.w('A5', `OTA 触发 (1,19) 第 ${attempt} 次异常: ${err.message}`);
      if (triggerDispatched && !sentThis) {
        break;
      }
      if (attempt < 3) await sleep(2000, signal);
    } finally {
      await triggerSession.close();
    }
  }

  if (!triggerConfirmed && !triggerDispatched) {
    return {
      title: '刷入失败',
      detail: `${endNote}未能触发重启：${triggerError?.message || '未知错误'}`,
      tone: 'error',
    };
  }
  return { title: '刷入完成', detail: '请等待重启', tone: 'success' };
}
