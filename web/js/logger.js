/**
 * 环形诊断日志记录与文本导出工具（对齐 Android AppLog）。
 */

const MAX_ENTRIES = 2000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

function formatNow() {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function formatStampForFile() {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function maskAddress(id) {
  if (!id) return 'unknown';
  const s = String(id);
  if (s.length <= 6) return s;
  return `${s.slice(0, 3)}…${s.slice(-4)}`;
}

export function shortHex(bytes, maxBytes = 8) {
  if (!bytes || !bytes.length) return '';
  const n = Math.min(bytes.length, maxBytes);
  let out = '';
  for (let i = 0; i < n; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return bytes.length > maxBytes ? `${out}…` : out;
}

export class AppLogger {
  constructor() {
    this.entries = [];
  }

  push(level, tag, message) {
    const line = `${formatNow()} ${level}/${tag}: ${message}`;
    this.entries.push(line);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    if (level === 'E') {
      console.error(line);
    } else if (level === 'W') {
      console.warn(line);
    } else {
      console.info(line);
    }
  }

  i(tag, message) {
    this.push('I', tag, message);
  }

  w(tag, message) {
    this.push('W', tag, message);
  }

  e(tag, message, err) {
    const detail = err ? `${message} | ${err.message || err}` : message;
    this.push('E', tag, detail);
  }

  buildExportText(header) {
    return `${header}\n--- 日志记录 (${this.entries.length} 行) ---\n${this.entries.join('\n')}\n`;
  }

  download(header) {
    const text = this.buildExportText(header);
    const fileName = `e2s_web_log_${formatStampForFile()}.txt`;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return fileName;
  }
}
