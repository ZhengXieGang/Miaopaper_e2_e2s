/**
 * 独立全屏锁屏图编辑器（1:1 复刻 Android LockImageEditor.kt）。
 * 支持鼠标/单指拖动平移、双指捏合绕质心缩放、滚轮绕光标缩放、4 种抖动算法与实时 250×122 预览。
 */

import {
  LOCK_W,
  LOCK_VISIBLE_H,
  MIN_ZOOM,
  MAX_ZOOM,
  defaultLockParams,
  isDefaultLockParams,
  logicalScale,
  renderLockImage,
} from './media.js';

function computeCropRect(canvasW, canvasH) {
  const ratio = LOCK_W / LOCK_VISIBLE_H;
  const maxW = canvasW * 0.84;
  const maxH = canvasH * 0.78;
  let w = maxW;
  let h = w / ratio;
  if (h > maxH) {
    h = maxH;
    w = h * ratio;
  }
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

function clampOffsets(source, params, rawX, rawY) {
  const scale = logicalScale(source.width, source.height, params);
  const swap = ((params.rotation % 180) + 180) % 180 === 90;
  const halfW = ((swap ? source.height : source.width) * scale) / 2;
  const halfH = ((swap ? source.width : source.height) * scale) / 2;
  const limitX = Math.max(LOCK_W * 0.75, halfW + LOCK_W * 0.35);
  const limitY = Math.max(LOCK_VISIBLE_H * 0.75, halfH + LOCK_VISIBLE_H * 0.35);
  return {
    offsetX: Math.min(limitX, Math.max(-limitX, rawX)),
    offsetY: Math.min(limitY, Math.max(-limitY, rawY)),
  };
}

export class LockImageEditor {
  constructor({ onCancel, onConfirm }) {
    this.onCancel = onCancel;
    this.onConfirm = onConfirm;

    this.root = document.getElementById('lock-editor');
    this.stage = document.getElementById('editor-stage');
    this.cropCanvas = document.getElementById('editor-crop-canvas');
    this.previewCanvas = document.getElementById('editor-preview-canvas');
    this.previewCtx = this.previewCanvas.getContext('2d');
    this.cropCtx = this.cropCanvas.getContext('2d');

    this.btnCancel = document.getElementById('btn-editor-cancel');
    this.btnDone = document.getElementById('btn-editor-done');
    this.ditherGroup = document.getElementById('editor-dither-group');
    this.brightnessInput = document.getElementById('editor-brightness');
    this.brightnessLabel = document.getElementById('editor-brightness-label');
    this.brightnessVal = document.getElementById('editor-brightness-val');
    this.contrastInput = document.getElementById('editor-contrast');
    this.contrastVal = document.getElementById('editor-contrast-val');
    this.btnRotate = document.getElementById('btn-editor-rotate');
    this.btnFit = document.getElementById('btn-editor-fit');
    this.btnInvert = document.getElementById('btn-editor-invert');
    this.btnReset = document.getElementById('btn-editor-reset');

    this.source = null;
    this.fileName = 'lock.png';
    this.params = defaultLockParams();
    this.rendered = null;
    this.isOpen = false;
    this.rafId = 0;

    this.pointers = new Map();
    this.prevPinchDist = 0;
    this.prevCentroid = null;

    this.bindEvents();
  }

  bindEvents() {
    this.btnCancel.addEventListener('click', () => this.closeAndCancel());
    this.btnDone.addEventListener('click', () => {
      if (!this.source || !this.rendered) return;
      const result = {
        fileName: this.fileName,
        source: this.source,
        params: { ...this.params },
        rendered: this.rendered,
      };
      this.hide();
      this.onConfirm(result);
    });

    this.ditherGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      const mode = btn.dataset.mode;
      if (mode !== this.params.ditherMode) {
        this.params.ditherMode = mode;
        this.syncControls();
        this.scheduleRender();
      }
    });

    this.brightnessInput.addEventListener('input', () => {
      this.params.brightness = Number(this.brightnessInput.value);
      this.syncControls();
      this.scheduleRender();
    });

    this.contrastInput.addEventListener('input', () => {
      this.params.contrast = Number(this.contrastInput.value);
      this.syncControls();
      this.scheduleRender();
    });

    this.btnRotate.addEventListener('click', () => {
      this.params.rotation = (this.params.rotation + 90) % 360;
      this.params.offsetX = 0;
      this.params.offsetY = 0;
      this.params.zoom = 1;
      this.syncControls();
      this.scheduleRender();
    });

    this.btnFit.addEventListener('click', () => {
      this.params.fitMode = this.params.fitMode === 'fill' ? 'fit' : 'fill';
      this.params.offsetX = 0;
      this.params.offsetY = 0;
      this.params.zoom = 1;
      this.syncControls();
      this.scheduleRender();
    });

    this.btnInvert.addEventListener('click', () => {
      this.params.invert = !this.params.invert;
      this.syncControls();
      this.scheduleRender();
    });

    this.btnReset.addEventListener('click', () => {
      this.params = defaultLockParams();
      this.syncControls();
      this.scheduleRender();
    });

    // Pointer Events：单指/鼠标拖动 + 双指捏合缩放
    this.stage.addEventListener('pointerdown', (e) => {
      if (!this.isOpen) return;
      this.stage.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.stage.classList.add('is-dragging');
      this.resetGestureBaseline();
    });

    this.stage.addEventListener('pointermove', (e) => {
      if (!this.pointers.has(e.pointerId) || !this.source) return;
      const prev = this.pointers.get(e.pointerId);
      const curr = { x: e.clientX, y: e.clientY };
      this.pointers.set(e.pointerId, curr);

      const rect = this.stage.getBoundingClientRect();
      const { w: cropW } = computeCropRect(rect.width, rect.height);
      const k = cropW / LOCK_W;

      if (this.pointers.size === 1) {
        const dx = curr.x - prev.x;
        const dy = curr.y - prev.y;
        const clamped = clampOffsets(this.source, this.params, this.params.offsetX + dx / k, this.params.offsetY + dy / k);
        this.params.offsetX = clamped.offsetX;
        this.params.offsetY = clamped.offsetY;
        this.syncControls();
        this.scheduleRender();
      } else if (this.pointers.size >= 2) {
        const pts = Array.from(this.pointers.values()).slice(0, 2);
        const cx = (pts[0].x + pts[1].x) / 2;
        const cy = (pts[0].y + pts[1].y) / 2;
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (this.prevPinchDist > 1 && this.prevCentroid) {
          const zoomChange = dist / this.prevPinchDist;
          const oldZoom = this.params.zoom;
          const newZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, oldZoom * zoomChange));
          const zoomRatio = newZoom / oldZoom;
          const lx = (cx - rect.left - rect.width / 2) / k;
          const ly = (cy - rect.top - rect.height / 2) / k;
          const panX = cx - this.prevCentroid.x;
          const panY = cy - this.prevCentroid.y;
          const nextParams = { ...this.params, zoom: newZoom };
          const rawX = (this.params.offsetX - lx) * zoomRatio + lx + panX / k;
          const rawY = (this.params.offsetY - ly) * zoomRatio + ly + panY / k;
          const clamped = clampOffsets(this.source, nextParams, rawX, rawY);
          this.params.zoom = newZoom;
          this.params.offsetX = clamped.offsetX;
          this.params.offsetY = clamped.offsetY;
          this.syncControls();
          this.scheduleRender();
        }
        this.prevPinchDist = dist;
        this.prevCentroid = { x: cx, y: cy };
      }
    });

    const onPointerEnd = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size === 0) {
        this.stage.classList.remove('is-dragging');
      }
      this.resetGestureBaseline();
    };
    this.stage.addEventListener('pointerup', onPointerEnd);
    this.stage.addEventListener('pointercancel', onPointerEnd);

    // 桌面端滚轮绕鼠标光标缩放
    this.stage.addEventListener('wheel', (e) => {
      if (!this.isOpen || !this.source) return;
      e.preventDefault();
      const rect = this.stage.getBoundingClientRect();
      const { w: cropW } = computeCropRect(rect.width, rect.height);
      const k = cropW / LOCK_W;
      const oldZoom = this.params.zoom;
      const factor = Math.exp(-e.deltaY * 0.0018);
      const newZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, oldZoom * factor));
      const zoomRatio = newZoom / oldZoom;
      const lx = (e.clientX - rect.left - rect.width / 2) / k;
      const ly = (e.clientY - rect.top - rect.height / 2) / k;
      const nextParams = { ...this.params, zoom: newZoom };
      const rawX = (this.params.offsetX - lx) * zoomRatio + lx;
      const rawY = (this.params.offsetY - ly) * zoomRatio + ly;
      const clamped = clampOffsets(this.source, nextParams, rawX, rawY);
      this.params.zoom = newZoom;
      this.params.offsetX = clamped.offsetX;
      this.params.offsetY = clamped.offsetY;
      this.syncControls();
      this.scheduleRender();
    }, { passive: false });

    window.addEventListener('resize', () => {
      if (this.isOpen) this.drawCropStage();
    });

    window.addEventListener('keydown', (e) => {
      if (this.isOpen && e.key === 'Escape') {
        e.preventDefault();
        this.closeAndCancel();
      }
    });
  }

  resetGestureBaseline() {
    if (this.pointers.size >= 2) {
      const pts = Array.from(this.pointers.values()).slice(0, 2);
      this.prevPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      this.prevCentroid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    } else {
      this.prevPinchDist = 0;
      this.prevCentroid = null;
    }
  }

  open({ fileName, source, initialParams }) {
    this.fileName = fileName;
    this.source = source;
    this.params = initialParams ? { ...initialParams } : defaultLockParams();
    this.pointers.clear();
    this.isOpen = true;
    this.root.hidden = false;
    document.getElementById('app-shell').hidden = true;
    this.syncControls();
    this.renderNow();
    this.btnDone.focus();
  }

  hide() {
    this.isOpen = false;
    this.root.hidden = true;
    document.getElementById('app-shell').hidden = false;
    this.pointers.clear();
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  closeAndCancel() {
    this.hide();
    this.onCancel?.();
  }

  syncControls() {
    for (const btn of this.ditherGroup.querySelectorAll('[data-mode]')) {
      const active = btn.dataset.mode === this.params.ditherMode;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    this.brightnessLabel.textContent = this.params.ditherMode === 'threshold' ? '阈值' : '亮度';
    this.brightnessInput.value = String(this.params.brightness);
    this.brightnessVal.textContent = this.params.brightness > 0 ? `+${this.params.brightness}` : String(this.params.brightness);
    this.contrastInput.value = String(this.params.contrast);
    this.contrastVal.textContent = this.params.contrast > 0 ? `+${this.params.contrast}` : String(this.params.contrast);

    this.btnRotate.classList.toggle('is-active', this.params.rotation !== 0);
    this.btnFit.textContent = this.params.fitMode === 'fill' ? '完整' : '铺满';
    this.btnFit.classList.toggle('is-active', this.params.fitMode === 'fit');
    this.btnInvert.classList.toggle('is-active', this.params.invert);
    this.btnReset.disabled = isDefaultLockParams(this.params);
  }

  scheduleRender() {
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.renderNow();
    });
  }

  renderNow() {
    if (!this.source) return;
    this.rendered = renderLockImage(this.source, this.params);
    this.previewCtx.putImageData(this.rendered.preview, 0, 0);
    this.drawCropStage();
  }

  drawCropStage() {
    if (!this.source || !this.isOpen) return;
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.round(w * dpr);
    const ch = Math.round(h * dpr);
    if (this.cropCanvas.width !== cw || this.cropCanvas.height !== ch) {
      this.cropCanvas.width = cw;
      this.cropCanvas.height = ch;
    }

    const ctx = this.cropCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#1A1C1F';
    ctx.fillRect(0, 0, w, h);

    const { w: cropW, h: cropH } = computeCropRect(w, h);
    const cropLeft = (w - cropW) / 2;
    const cropTop = (h - cropH) / 2;
    const cropRight = cropLeft + cropW;
    const cropBottom = cropTop + cropH;
    const k = cropW / LOCK_W;
    const scale = logicalScale(this.source.width, this.source.height, this.params) * k;

    // 1) 取景框内部纸白底
    ctx.fillStyle = '#FAFAF7';
    ctx.fillRect(cropLeft, cropTop, cropW, cropH);

    // 2) 绘制同源变换矩阵原图
    ctx.save();
    ctx.translate(w / 2 + this.params.offsetX * k, h / 2 + this.params.offsetY * k);
    ctx.scale(scale, scale);
    if (this.params.rotation) {
      ctx.rotate((this.params.rotation * Math.PI) / 180);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.source, -this.source.width / 2, -this.source.height / 2);
    ctx.restore();

    // 3) 取景框外半透明暗遮罩
    ctx.fillStyle = 'rgba(0, 0, 0, 0.56)';
    ctx.fillRect(0, 0, w, cropTop);
    ctx.fillRect(0, cropBottom, w, h - cropBottom);
    ctx.fillRect(0, cropTop, cropLeft, cropH);
    ctx.fillRect(cropRight, cropTop, w - cropRight, cropH);

    // 4) 极淡三分辅助线
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i <= 2; i++) {
      const gx = cropLeft + (cropW * i) / 3;
      const gy = cropTop + (cropH * i) / 3;
      ctx.moveTo(gx, cropTop);
      ctx.lineTo(gx, cropBottom);
      ctx.moveTo(cropLeft, gy);
      ctx.lineTo(cropRight, gy);
    }
    ctx.stroke();

    // 5) 取景框细线
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(cropLeft, cropTop, cropW, cropH);

    // 6) 四角珊瑚橙 L 形角标
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim() || '#EA580C';
    const cornerLen = Math.min(14, cropH * 0.2);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    // 左上
    ctx.moveTo(cropLeft, cropTop + cornerLen);
    ctx.lineTo(cropLeft, cropTop);
    ctx.lineTo(cropLeft + cornerLen, cropTop);
    // 右上
    ctx.moveTo(cropRight - cornerLen, cropTop);
    ctx.lineTo(cropRight, cropTop);
    ctx.lineTo(cropRight, cropTop + cornerLen);
    // 左下
    ctx.moveTo(cropLeft, cropBottom - cornerLen);
    ctx.lineTo(cropLeft, cropBottom);
    ctx.lineTo(cropLeft + cornerLen, cropBottom);
    // 右下
    ctx.moveTo(cropRight - cornerLen, cropBottom);
    ctx.lineTo(cropRight, cropBottom);
    ctx.lineTo(cropRight, cropBottom - cornerLen);
    ctx.stroke();
  }
}
