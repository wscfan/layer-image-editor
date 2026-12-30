/**
 * tools.js —— 绘图工具与指针交互
 *
 * 画笔/橡皮采用「离屏笔迹缓冲」：印章以全不透明度画进缓冲，
 * 每次移动把 缓冲按工具不透明度 一次性合成回图层，
 * 保证单笔不透明度均匀（避免重叠印章反复叠加）。
 */
(function () {
  'use strict';

  /** 进行中的操作状态 */
  const T = {
    drawing: false,
    stroke: null,  // 画笔 / 橡皮
    shape: null,   // 矩形 / 椭圆
    marquee: null, // 选区拖拽（矩形 / 椭圆框选）
    selMove: null, // 选区平移拖拽
    lasso: null,   // 套索拖拽
    crop: null,    // 裁剪框拖拽
    moveOp: null,  // 移动图层
    xform: null,   // 缩放 / 变换
    session: null, // 自由变换会话中的单次手势
    pan: null,     // 画布平移（抓手工具）
  };

  const STAMP_SPACING_RATIO = 0.12;  // 印章间距 = 笔刷直径 × 该比例

  let lastPos = null;       // 最近指针位置（文档坐标），供覆盖层重绘（蚂蚁线 tick）使用
  let xformSession = null;  // 自由变换会话（Ctrl+Shift+T）：{layer, base, maskBase, fx, fy, angle, dx, dy, startBox}
  let cropRect = null;      // 已放置待应用的裁剪框 {x, y, w, h}

  /* 笔迹按选区裁剪用的离屏缓冲（复用，随文档尺寸重建） */
  let selBuf = null;
  function strokeSelBuf(w, h) {
    if (!selBuf || selBuf.canvas.width !== w || selBuf.canvas.height !== h) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      selBuf = { canvas: c, ctx: c.getContext('2d') };
    }
    return selBuf;
  }

  /* ================= 小工具函数 ================= */

  function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbaStr(hex, a) {
    const [r, g, b] = hexToRgb(hex);
    return `rgba(${r},${g},${b},${a})`;
  }

  /** 取当前图层；若文档没有任何图层且是绘制类操作，则自动新建一层 */
  function activeLayerForPainting() {
    const s = PL.state;
    let l = s.stack.getById(s.activeId);
    if (!l) {
      l = new PL.Layer('图层 ' + Math.max(1, ++s.layerSeq), s.doc.width, s.doc.height);
      s.stack.add(l);
      s.activeId = l.id;
      PL.history.commit('新建图层');
      PL.layerpanel.render();
    }
    return l;
  }

  /** 选中图层并刷新面板（供文字编辑等使用） */
  function selectLayerById(id) {
    PL.state.activeId = id;
    PL.layerpanel.render();
  }

  function teLayerId(te) { return te.layer ? te.layer.id : null; }

  /** 颜色 → 等亮度的灰度（蒙版只认灰度：白=显示，黑=隐藏） */
  function grayHex(hex) {
    const [r, g, b] = hexToRgb(hex);
    const v = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    const h = v.toString(16).padStart(2, '0');
    return '#' + h + h + h;
  }

  /**
   * 当前绘制目标：处于蒙版编辑态（state.maskEditId === 图层 id 且图层有蒙版）时
   * 画笔/橡皮/油漆桶/形状 画进蒙版，否则画进图层像素。
   */
  function paintTarget(layer) {
    const s = PL.state;
    if (layer && layer.mask && s.maskEditId === layer.id) {
      return { ctx: layer.maskCtx, isMask: true };
    }
    return { ctx: layer.ctx, isMask: false };
  }

  /* ================= 画笔 / 橡皮 ================= */

  /**
   * 笔尖预渲染缓存：把「圆形软边笔尖」预渲染成小图，绘制时直接 drawImage。
   * 避免每个印章都 createRadialGradient（长笔画 + 大笔刷时是成千上万次对象分配）。
   */
  let tipCache = { key: null, canvas: null };

  function brushTip(size, hardness, color) {
    const key = size + '|' + hardness.toFixed(3) + '|' + color;
    if (tipCache.key === key) return tipCache.canvas;
    const r = Math.max(0.5, size / 2);
    const s = Math.max(2, Math.ceil(r * 2) + 2);   // 画布边长（含 1px 余量）
    const c = document.createElement('canvas');
    c.width = s;
    c.height = s;
    const g = c.getContext('2d');
    const cx = s / 2, cy = s / 2;
    if (hardness >= 0.98) {
      g.fillStyle = color;
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fill();
    } else {
      const grd = g.createRadialGradient(cx, cy, 0, cx, cy, r);
      grd.addColorStop(0, rgbaStr(color, 1));
      grd.addColorStop(Math.max(0.01, hardness), rgbaStr(color, 1));
      grd.addColorStop(1, rgbaStr(color, 0));
      g.fillStyle = grd;
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fill();
    }
    tipCache = { key, canvas: c };
    return c;
  }

  /** 盖一个印章（复用预渲染笔尖） */
  function stamp(ctx, x, y, size, color, hardness) {
    const tip = brushTip(size, hardness, color);
    const s = tip.width;
    ctx.drawImage(tip, x - s / 2, y - s / 2);
  }

  /** 沿路径以固定间距盖章 */
  function stampLine(ctx, from, to, o) {
    stamp(ctx, from.x, from.y, o.size, o.color, o.hardness);
    const dx = to.x - from.x, dy = to.y - from.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.01) return;
    const step = Math.max(0.8, o.size * STAMP_SPACING_RATIO);
    const n = Math.ceil(dist / step);
    for (let i = 1; i <= n; i++) {
      stamp(ctx, from.x + dx * i / n, from.y + dy * i / n, o.size, o.color, o.hardness);
    }
  }

  function beginStroke(layer, p) {
    const tgt = paintTarget(layer);
    if (!tgt.isMask) PL.bakeIfText(layer); // 画笔/橡皮直接改像素，文字图层需固化（蒙版目标不影响文字）
    const buf = document.createElement('canvas');
    buf.width = layer.width;
    buf.height = layer.height;
    // 蒙版目标：颜色转灰度；橡皮在蒙版上 = 画黑（隐藏）。
    // 蒙版始终用 source-over（保持不透明灰度画布的不变量），
    // destination-out 会把画布擦透明，破坏蒙版语义。
    const o = PL.state.toolOptions;
    const color = tgt.isMask
      ? (PL.state.tool === 'eraser' ? '#000000' : grayHex(o.color))
      : o.color;
    T.stroke = {
      layer,
      erase: PL.state.tool === 'eraser',
      base: tgt.isMask ? layer.cloneMask() : layer.clonePixels(), // 笔画开始前的目标基线
      buf,
      bufCtx: buf.getContext('2d'),
      last: p,
      opacity: o.opacity, // 笔画内不透明度固定，避免中途改动导致区域间浓淡不一
      targetCtx: tgt.ctx,
      isMask: tgt.isMask,
      color,
    };
    stampLine(T.stroke.bufCtx, p, p, { ...o, color });
    compositeStroke();
    T.drawing = true;
  }

  function moveStroke(p) {
    const o = PL.state.toolOptions;
    const from = T.stroke.last;
    stampLine(T.stroke.bufCtx, from, p, { ...o, color: T.stroke.color });
    T.stroke.last = p;
    compositeStroke();
  }

  /**
   * 基线 + 笔迹缓冲 → 绘制目标（图层像素或蒙版；橡皮用 destination-out 抠除）。
   *
   * 实测：曾改为「只重绘脏矩形」，但在 willReadFrequently 的软件渲染画布上，
   * 带源矩形的 drawImage 会走慢路径（1440 次合成 41ms → 333ms）。
   * 因此保留全画布合成（3 次整幅操作走快速内存拷贝路径，约 0.03ms/次）。
   */
  function compositeStroke() {
    const { layer, base, buf, erase, targetCtx, isMask } = T.stroke;
    const c = targetCtx;
    c.save();
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, layer.width, layer.height);
    c.drawImage(base, 0, 0);
    c.globalAlpha = T.stroke.opacity;
    // 蒙版目标永远 source-over（橡皮在蒙版上画黑）；图层目标橡皮才用 destination-out
    c.globalCompositeOperation = (erase && !isMask) ? 'destination-out' : 'source-over';
    const lockAlpha = !isMask && layer.lockAlpha;
    if ((PL.selection && PL.selection.isActive()) || lockAlpha) {
      // 选区裁剪 / 锁定透明：笔迹先在缓冲里完成遮罩再合成，既有像素不受影响
      const sb = strokeSelBuf(layer.width, layer.height);
      sb.ctx.save();
      sb.ctx.globalAlpha = 1;
      sb.ctx.globalCompositeOperation = 'source-over';
      sb.ctx.clearRect(0, 0, layer.width, layer.height);
      sb.ctx.drawImage(buf, 0, 0);
      if (lockAlpha) {
        sb.ctx.globalCompositeOperation = 'destination-in';
        sb.ctx.drawImage(base, 0, 0); // 只保留原有像素覆盖到的区域
      }
      if (PL.selection && PL.selection.isActive()) {
        sb.ctx.globalCompositeOperation = 'destination-in';
        sb.ctx.drawImage(PL.selection.canvas(), 0, 0);
      }
      sb.ctx.restore();
      c.drawImage(sb.canvas, 0, 0);
    } else {
      c.drawImage(buf, 0, 0);
    }
    c.restore();
    if (isMask) layer.markMaskDirty();
    else layer.markDirty();
    PL.render();
  }

  function endStroke() {
    const { erase, isMask } = T.stroke;
    T.stroke = null;
    T.drawing = false;
    PL.history.commit((erase ? '橡皮擦' : '画笔') + (isMask ? '（蒙版）' : ''));
    PL.refreshAll();
  }

  /* ================= 移动图层 ================= */

  function beginMove(layer, p) {
    T.moveOp = {
      layer,
      base: layer.clonePixels(),
      maskBase: layer.mask ? layer.cloneMask() : null, // 蒙版与内容一起移动
      start: p,
    };
    T.drawing = true;
  }

  function doMove(p) {
    const { layer, base, maskBase, start } = T.moveOp;
    const dx = Math.round(p.x - start.x);
    const dy = Math.round(p.y - start.y);
    T.moveOp.d = { dx, dy };
    const c = layer.ctx;
    c.save();
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, layer.width, layer.height);
    c.drawImage(base, dx, dy);
    c.restore();
    layer.markDirty();
    if (maskBase && layer.mask) {
      const mc = layer.maskCtx;
      mc.save();
      mc.globalAlpha = 1;
      mc.globalCompositeOperation = 'source-over';
      mc.clearRect(0, 0, layer.width, layer.height);
      mc.drawImage(maskBase, dx, dy);
      mc.restore();
      layer.markMaskDirty();
    }
    PL.render();
  }

  /* ================= 矩形 / 椭圆 ================= */

  /** 由起点/当前点得到归一化矩形；square 时约束为正方形 */
  function shapeRect(a, b, square) {
    let w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
    let x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    if (square) {
      const s = Math.max(w, h);
      const sx = b.x >= a.x ? 1 : -1, sy = b.y >= a.y ? 1 : -1;
      x = Math.min(a.x, a.x + sx * s);
      y = Math.min(a.y, a.y + sy * s);
      w = h = s;
    }
    return { x, y, w, h };
  }

  /**
   * 在覆盖层上实时预览形状：按当前颜色/样式/不透明度绘制真实效果，
   * 叠加虚线边界与尺寸提示（尺寸文字在屏幕上恒定大小，不受缩放影响）。
   */
  function drawShapePreview() {
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    const { start, cur, shift } = T.shape;
    const r = shapeRect(start, cur, shift);
    if (r.w < 0.5 && r.h < 0.5) return; // 尚未拖出形状
    const o = PL.state.toolOptions;
    const z = PL.state.zoom;
    ctx.save();
    // 1) 实际效果：与 commitShape 完全一致的填充/描边（有选区时只显示选区内部分）
    const hasSel = PL.selection && PL.selection.isActive();
    ctx.globalAlpha = o.opacity;
    ctx.fillStyle = o.color;
    ctx.strokeStyle = o.color;
    ctx.lineWidth = o.strokeWidth;
    ctx.beginPath();
    if (PL.state.tool === 'rect') ctx.rect(r.x, r.y, r.w, r.h);
    else ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
    if (hasSel) {
      ctx.save();
      ctx.clip(PL.selection.outlinePath());
      if (o.shapeMode === 'stroke') ctx.stroke();
      else ctx.fill();
      ctx.restore();
      // 恢复当前路径（save/restore 不含路径，无需重建）
      ctx.beginPath();
      if (PL.state.tool === 'rect') ctx.rect(r.x, r.y, r.w, r.h);
      else ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
    } else if (o.shapeMode === 'stroke') ctx.stroke();
    else ctx.fill();
    // 2) 虚线边界（复用同一路径），便于观察位置与大小
    ctx.globalAlpha = 1;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1, 1.2 / z);
    ctx.setLineDash([6 / z, 4 / z]);
    ctx.stroke();
    // 3) 尺寸提示
    ctx.setLineDash([]);
    ctx.font = `${12 / z}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,.8)';
    ctx.shadowBlur = 2 / z;
    ctx.fillText(`${Math.round(r.w)} × ${Math.round(r.h)}`, r.x, Math.max(14 / z, r.y - 6 / z));
    ctx.restore();
  }

  /* ================= 选区（矩形 / 椭圆框选） ================= */

  /** 框选预览：选区外压暗 + 虚线边界（蚂蚁线由 clearOverlay 统一重绘） */
  function drawMarqueePreview() {
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    const m = T.marquee;
    const r = shapeRect(m.start, m.cur, m.mode === 'replace' && m.shift);
    if (r.w < 0.5 && r.h < 0.5) return;
    const z = PL.state.zoom;
    const d = PL.state.doc;
    ctx.save();
    // 选区外压暗
    ctx.fillStyle = 'rgba(0,0,0,.35)';
    ctx.fillRect(0, 0, d.width, d.height);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    if (m.ellipse) ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
    else ctx.rect(r.x, r.y, r.w, r.h);
    ctx.fill();
    // 虚线边界
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1, 1.2 / z);
    ctx.setLineDash([4 / z, 4 / z]);
    ctx.beginPath();
    if (m.ellipse) ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
    else ctx.rect(r.x, r.y, r.w, r.h);
    ctx.stroke();
    ctx.restore();
  }

  /** 覆盖层整体重绘：按当前状态恢复画笔光圈 / 形状预览 / 变换框（蚂蚁线由 clearOverlay 补描） */
  function redrawOverlay() {
    PL.compositor.clearOverlay();
    if (PL.state.spacePan || T.pan) return;
    if (T.stroke) { if (lastPos) drawBrushCursor(lastPos); return; }
    if (T.session || xformSession) { drawSessionUI(); return; }
    if (T.shape) { drawShapePreview(); return; }
    if (T.marquee) { drawMarqueePreview(); return; }
    if (T.lasso) { drawLassoPreview(); return; }
    if (T.crop) { drawCropPreview(); return; }
    if (cropRect && PL.state.tool === 'crop') { drawCropUI(cropRect); return; }
    if (T.selMove) return; // 蚂蚁线带平移偏移，clearOverlay 已画
    if (T.xform) { drawXformUI(refreshBBox()); return; }
    if (PL.state.tool === 'brush' || PL.state.tool === 'eraser') {
      if (lastPos && !PL.state.spacePan) drawBrushCursor(lastPos);
    } else if (PL.state.tool === 'scale') {
      drawXformUI(refreshBBox());
    } else if (PL.state.tool === 'crop' && cropRect) {
      drawCropUI(cropRect);
    }
  }

  /** Esc 取消选区时调用：终止进行中的框选 / 选区平移拖拽 */
  function cancelMarqueeDrag() {
    if (!T.marquee && !T.selMove) return;
    T.marquee = null;
    T.selMove = null;
    T.drawing = false;
    PL.compositor.clearOverlay();
  }

  /* ================= 套索（自由圈选） ================= */

  function drawLassoPreview() {
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    const m = T.lasso;
    if (!m || m.pts.length < 2) return;
    const z = PL.state.zoom;
    const d = PL.state.doc;
    ctx.save();
    // 选区外压暗：整幅 dim，再按多边形挖空
    ctx.fillStyle = 'rgba(0,0,0,.35)';
    ctx.fillRect(0, 0, d.width, d.height);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(m.pts[0].x, m.pts[0].y);
    for (let i = 1; i < m.pts.length; i++) ctx.lineTo(m.pts[i].x, m.pts[i].y);
    if (!m.open) ctx.closePath();
    ctx.fill();
    // 路径虚线
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1, 1.2 / z);
    ctx.setLineDash([4 / z, 4 / z]);
    ctx.beginPath();
    ctx.moveTo(m.pts[0].x, m.pts[0].y);
    for (let i = 1; i < m.pts.length; i++) ctx.lineTo(m.pts[i].x, m.pts[i].y);
    if (!m.open) ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  /* ================= 魔棒（按颜色取样选区） ================= */

  /**
   * 取样选区：返回 rgba(255,255,255,255) 的区域蒙版画布。
   * contiguous=true 时从种子点泛洪（与油漆桶同算法），false 时全图匹配相似色。
   */
  function wandRegion(srcCanvas, w, h, p, tol, contiguous) {
    const region = document.createElement('canvas');
    region.width = w;
    region.height = h;
    const rc = region.getContext('2d', { willReadFrequently: true });
    const sx = Math.floor(p.x), sy = Math.floor(p.y);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return region;
    const sc = srcCanvas.getContext('2d');
    const d = sc.getImageData(0, 0, w, h).data;
    const si = (sy * w + sx) * 4;
    const tr = d[si], tg = d[si + 1], tb = d[si + 2], ta = d[si + 3];
    const match = (i) => Math.abs(d[i] - tr) <= tol && Math.abs(d[i + 1] - tg) <= tol &&
      Math.abs(d[i + 2] - tb) <= tol && Math.abs(d[i + 3] - ta) <= tol;
    const mask = new Uint8Array(w * h);
    if (contiguous) {
      const stack = [sy * w + sx];
      while (stack.length) {
        const pi = stack.pop();
        if (mask[pi]) continue;
        const i = pi * 4;
        if (!match(i)) continue;
        mask[pi] = 1;
        const x = pi % w, y = (pi / w) | 0;
        if (x > 0) stack.push(pi - 1);
        if (x < w - 1) stack.push(pi + 1);
        if (y > 0) stack.push(pi - w);
        if (y < h - 1) stack.push(pi + w);
      }
    } else {
      for (let pi = 0; pi < mask.length; pi++) {
        if (match(pi * 4)) mask[pi] = 1;
      }
    }
    const img = rc.createImageData(w, h);
    for (let pi = 0; pi < mask.length; pi++) {
      if (mask[pi]) {
        const i = pi * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
        img.data[i + 3] = 255;
      }
    }
    rc.putImageData(img, 0, 0);
    return region;
  }

  /* ================= 裁剪工具 ================= */

  function updateCropLabel(r) {
    const el = document.getElementById('cropSize');
    if (el) el.textContent = r ? `${Math.round(r.w)} × ${Math.round(r.h)} px` : '—';
  }

  /** 在覆盖层上画裁剪 UI：区域外压暗 + 三分线 + 虚线边框 + 尺寸 */
  function drawCropUI(r) {
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    updateCropLabel(r);
    if (!r) return;
    const z = PL.state.zoom;
    const d = PL.state.doc;
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,.5)';
    ctx.fillRect(0, 0, d.width, d.height);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.globalCompositeOperation = 'source-over';
    // 三分构图线
    ctx.strokeStyle = 'rgba(255,255,255,.28)';
    ctx.lineWidth = Math.max(1, 1 / z);
    ctx.beginPath();
    for (let i = 1; i <= 2; i++) {
      ctx.moveTo(r.x + (r.w * i) / 3, r.y);
      ctx.lineTo(r.x + (r.w * i) / 3, r.y + r.h);
      ctx.moveTo(r.x, r.y + (r.h * i) / 3);
      ctx.lineTo(r.x + r.w, r.y + (r.h * i) / 3);
    }
    ctx.stroke();
    // 边框
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1, 1.4 / z);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    // 尺寸提示
    ctx.font = `${12 / z}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,.8)';
    ctx.shadowBlur = 2 / z;
    ctx.fillText(`${Math.round(r.w)} × ${Math.round(r.h)}`, r.x, Math.max(14 / z, r.y - 6 / z));
    ctx.restore();
  }

  function drawCropPreview() {
    const c = T.crop;
    drawCropUI(shapeRect(c.start, c.cur, c.shift));
  }

  function applyCrop() {
    if (!cropRect) return;
    const r = cropRect;
    cropRect = null;
    updateCropLabel(null);
    PL.compositor.clearOverlay();
    PL.actions.cropTo(r);
  }

  function cancelCrop() {
    if (!cropRect) return;
    cropRect = null;
    updateCropLabel(null);
    PL.compositor.clearOverlay();
  }

  /* ================= 自由变换会话（Ctrl+Shift+T） =================
     PS 式变换模式：进入后可连续缩放（拖角）/ 旋转（拖角外环）/ 平移（拖内部），
     全部以内容中心为锚累积；Enter 或 ✓ 提交为一条历史，Esc 或 ✕ 还原。 */

  function sessionCenter(s) {
    return {
      x: s.startBox.x + s.startBox.w / 2 + s.dx,
      y: s.startBox.y + s.startBox.h / 2 + s.dy,
    };
  }

  /** 把指针位置逆变换回未旋转/未缩放的本地坐标（手柄命中检测用） */
  function sessionLocalPoint(p, s) {
    const c = sessionCenter(s);
    let x = p.x - c.x, y = p.y - c.y;
    const cos = Math.cos(-s.angle), sin = Math.sin(-s.angle);
    const rx = x * cos - y * sin, ry = x * sin + y * cos;
    return {
      x: rx / s.fx + s.startBox.x + s.startBox.w / 2,
      y: ry / s.fy + s.startBox.y + s.startBox.h / 2,
    };
  }

  /** 变换后的四角屏幕位置（会话 UI / 旋转环命中用） */
  function sessionCorners(s) {
    const c = sessionCenter(s);
    const cos = Math.cos(s.angle), sin = Math.sin(s.angle);
    return HANDLE_KEYS.map(k => {
      const p = cornerOf(s.startBox, k);
      const lx = (p.x - s.startBox.x - s.startBox.w / 2) * s.fx;
      const ly = (p.y - s.startBox.y - s.startBox.h / 2) * s.fy;
      return { x: c.x + lx * cos - ly * sin, y: c.y + lx * sin + ly * cos, key: k };
    });
  }

  function beginXformSession() {
    const l = activeLayer();
    if (!l) return;
    const box = refreshBBox(true);
    if (!box) return;
    commitXformIfSession(); // 已有会话先提交
    PL.bakeIfText(l);       // 会话内文字固化为像素（旋转无法用文字数据表达）
    xformSession = {
      layer: l,
      base: l.clonePixels(),
      maskBase: l.mask ? l.cloneMask() : null,
      startBox: box,
      fx: 1, fy: 1, angle: 0, dx: 0, dy: 0,
    };
    drawSessionUI();
    updateXformButtons();
  }

  /** 把会话参数（绕内容中心累积）应用到图层与蒙版 */
  function sessionApply() {
    const s = xformSession;
    if (!s) return;
    const c0x = s.startBox.x + s.startBox.w / 2;
    const c0y = s.startBox.y + s.startBox.h / 2;
    const apply = (ctx, src) => {
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, s.layer.width, s.layer.height);
      ctx.translate(c0x + s.dx, c0y + s.dy);
      ctx.rotate(s.angle);
      ctx.scale(s.fx, s.fy);
      ctx.translate(-c0x, -c0y);
      ctx.drawImage(src, 0, 0);
      ctx.restore();
    };
    apply(s.layer.ctx, s.base);
    s.layer.markDirty();
    if (s.maskBase && s.layer.mask) {
      apply(s.layer.maskCtx, s.maskBase);
      s.layer.markMaskDirty();
    }
    PL.render();
  }

  function commitXformIfSession() {
    const s = xformSession;
    if (!s) return;
    xformSession = null;
    T.session = null;
    T.drawing = false;
    updateXformButtons();
    if (s.fx === 1 && s.fy === 1 && s.angle === 0 && !s.dx && !s.dy) {
      PL.compositor.clearOverlay(); // 无实际变化：静默退出
      return;
    }
    PL.compositor.clearOverlay();
    PL.history.commit('自由变换');
    PL.refreshAll();
  }

  function cancelXformIfSession() {
    const s = xformSession;
    if (!s) return;
    xformSession = null;
    T.session = null;
    T.drawing = false;
    updateXformButtons();
    // 还原 base
    const l = s.layer;
    l.ctx.save();
    l.ctx.globalAlpha = 1;
    l.ctx.globalCompositeOperation = 'source-over';
    l.ctx.clearRect(0, 0, l.width, l.height);
    l.ctx.drawImage(s.base, 0, 0);
    l.ctx.restore();
    l.markDirty();
    if (s.maskBase && l.mask) {
      l.maskCtx.save();
      l.maskCtx.globalAlpha = 1;
      l.maskCtx.globalCompositeOperation = 'source-over';
      l.maskCtx.clearRect(0, 0, l.width, l.height);
      l.maskCtx.drawImage(s.maskBase, 0, 0);
      l.maskCtx.restore();
      l.markMaskDirty();
    }
    PL.compositor.clearOverlay();
    PL.render();
  }

  function updateXformButtons() {
    const commit = document.getElementById('btnXformCommit');
    const cancel = document.getElementById('btnXformCancel');
    if (commit) commit.classList.toggle('hidden', !xformSession);
    if (cancel) cancel.classList.toggle('hidden', !xformSession);
  }

  function drawSessionUI() {
    const s = xformSession;
    if (!s) return;
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    const corners = sessionCorners(s);
    const z = PL.state.zoom;
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1, 1.2 / z);
    ctx.setLineDash([6 / z, 4 / z]);
    ctx.beginPath();
    corners.forEach((c, i) => (i ? ctx.lineTo(c.x, c.y) : ctx.moveTo(c.x, c.y)));
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1 / z;
    const hs = 9 / z;
    for (const c of corners) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#000000';
      ctx.fillRect(c.x - hs / 2, c.y - hs / 2, hs, hs);
      ctx.strokeRect(c.x - hs / 2, c.y - hs / 2, hs, hs);
    }
    // 尺寸 + 角度提示
    const top = corners.reduce((a, b) => (b.y < a.y ? b : a), corners[0]);
    const deg = Math.round((s.angle * 180) / Math.PI);
    ctx.font = `${12 / z}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,.8)';
    ctx.shadowBlur = 2 / z;
    ctx.fillText(
      `${Math.round(s.startBox.w * s.fx)} × ${Math.round(s.startBox.h * s.fy)}${deg ? ' · ' + deg + '°' : ''}`,
      top.x, Math.max(14 / z, top.y - 8 / z));
    ctx.restore();
  }

  /** 会话中的手势开始：type = scale | rotate | move */
  function sessionGestureStart(type, p, handle) {
    const s = xformSession;
    T.session = {
      type, handle,
      start: p,
      snap: { fx: s.fx, fy: s.fy, angle: s.angle, dx: s.dx, dy: s.dy },
    };
    T.drawing = true;
  }

  function sessionGestureMove(p, shift) {
    const s = xformSession;
    const g = T.session;
    if (!s || !g) return;
    const c = sessionCenter(s);
    if (g.type === 'move') {
      s.dx = g.snap.dx + (p.x - g.start.x);
      s.dy = g.snap.dy + (p.y - g.start.y);
    } else if (g.type === 'scale') {
      // 以当前中心为锚：与手势起点相比的距离比例（Shift = 自由拉伸）
      const r0 = Math.max(1e-6, Math.hypot(g.start.x - c.x, g.start.y - c.y));
      const f = Math.hypot(p.x - c.x, p.y - c.y) / r0;
      const minF = 1 / Math.max(s.startBox.w, s.startBox.h);
      if (shift) {
        s.fx = Math.max(minF, g.snap.fx * (Math.abs(p.x - c.x) / Math.max(1e-6, Math.abs(g.start.x - c.x))));
        s.fy = Math.max(minF, g.snap.fy * (Math.abs(p.y - c.y) / Math.max(1e-6, Math.abs(g.start.y - c.y))));
      } else {
        s.fx = s.fy = Math.max(minF, g.snap.fx * f);
      }
    } else if (g.type === 'rotate') {
      const a0 = Math.atan2(g.start.y - c.y, g.start.x - c.x);
      let delta = Math.atan2(p.y - c.y, p.x - c.x) - a0;
      if (shift) delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12); // 15° 吸附
      s.angle = g.snap.angle + delta;
    }
    sessionApply();
    drawSessionUI();
  }

  function fillWithColor(color) {
    const l = activeLayer();
    if (!l) return;
    PL.bakeIfText(l);
    const tmp = document.createElement('canvas');
    tmp.width = l.width;
    tmp.height = l.height;
    const tc = tmp.getContext('2d');
    tc.fillStyle = color;
    tc.fillRect(0, 0, l.width, l.height);
    if (l.lockAlpha) {
      tc.globalCompositeOperation = 'destination-in';
      tc.drawImage(l.canvas, 0, 0);
    }
    if (PL.selection && PL.selection.isActive()) {
      tc.globalCompositeOperation = 'destination-in';
      tc.drawImage(PL.selection.canvas(), 0, 0);
    }
    const c = l.ctx;
    c.save();
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    c.drawImage(tmp, 0, 0);
    c.restore();
    l.markDirty();
    PL.history.commit('填充颜色');
    PL.refreshAll();
  }

  function commitShape() {
    const layer = T.shape.layer;
    const r = shapeRect(T.shape.start, T.shape.cur, T.shape.shift);
    PL.compositor.clearOverlay();
    T.shape = null;
    T.drawing = false;
    // 尺寸检查必须放在固化之前：误点时不应把文字图层固化成不可编辑的像素层
    if (r.w < 1 || r.h < 1) return;
    const tgt = paintTarget(layer);
    if (!tgt.isMask) PL.bakeIfText(layer); // 形状直接改像素，文字图层需固化
    const o = PL.state.toolOptions;
    const color = tgt.isMask ? grayHex(o.color) : o.color;
    const c = tgt.ctx;
    const drawShape = (ctx) => {
      ctx.beginPath();
      if (PL.state.tool === 'rect') ctx.rect(r.x, r.y, r.w, r.h);
      else ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
      if (o.shapeMode === 'stroke') ctx.stroke();
      else ctx.fill();
    };
    const hasSel = PL.selection && PL.selection.isActive();
    const lockAlpha = !tgt.isMask && layer.lockAlpha;
    if (hasSel || lockAlpha) {
      // 有选区/锁定透明：形状画进临时画布，先按原像素 alpha、再按选区裁剪后合成
      const tmp = document.createElement('canvas');
      tmp.width = layer.width;
      tmp.height = layer.height;
      const tc = tmp.getContext('2d');
      tc.globalAlpha = o.opacity;
      tc.fillStyle = color;
      tc.strokeStyle = color;
      tc.lineWidth = o.strokeWidth;
      drawShape(tc);
      tc.globalAlpha = 1;
      if (lockAlpha) {
        tc.globalCompositeOperation = 'destination-in';
        tc.drawImage(layer.canvas, 0, 0); // 此时 layer.canvas 仍是形状绘制前的原像素
      }
      if (hasSel) {
        tc.globalCompositeOperation = 'destination-in';
        tc.drawImage(PL.selection.canvas(), 0, 0);
      }
      c.save();
      c.globalAlpha = 1;
      c.globalCompositeOperation = 'source-over';
      c.drawImage(tmp, 0, 0);
      c.restore();
    } else {
      c.save();
      c.globalAlpha = o.opacity;
      c.fillStyle = color;
      c.strokeStyle = color;
      c.lineWidth = o.strokeWidth;
      drawShape(c);
      c.restore();
    }
    if (tgt.isMask) layer.markMaskDirty();
    else layer.markDirty();
    PL.history.commit('绘制形状' + (tgt.isMask ? '（蒙版）' : ''));
    PL.refreshAll();
  }

  /* ================= 缩放 / 变换（编辑打开图片的大小） ================= */

  const HANDLE_KEYS = ['nw', 'ne', 'sw', 'se'];
  const resizeCursors = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' };

  function cornerOf(box, handle) {
    switch (handle) {
      case 'nw': return { x: box.x, y: box.y };
      case 'ne': return { x: box.x + box.w, y: box.y };
      case 'sw': return { x: box.x, y: box.y + box.h };
      default:   return { x: box.x + box.w, y: box.y + box.h };
    }
  }

  function oppositeHandle(h) { return { nw: 'se', se: 'nw', ne: 'sw', sw: 'ne' }[h]; }

  /**
   * 计算图层不透明内容的包围盒（alpha > 0），空图层返回 null。
   * 用 Uint32Array 视图逐像素扫描，比逐字节访问快 3~4 倍。
   */
  function getContentBBox(layer) {
    const w = layer.width, h = layer.height;
    const img = layer.ctx.getImageData(0, 0, w, h);
    const px = new Uint32Array(img.data.buffer);
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let i = 0; i < px.length; i++) {
      if ((px[i] >>> 24) === 0) continue;   // alpha = 0
      const x = i % w, y = (i / w) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  }

  let bboxCache = null; // { layerId, pxv, box }

  function activeLayer() {
    return PL.state.stack ? PL.state.stack.getById(PL.state.activeId) : null;
  }

  /** 取当前图层内容包围盒（按 图层id@像素版本 缓存，像素未变则不重算） */
  function refreshBBox(force) {
    const l = activeLayer();
    if (!l) { bboxCache = null; return null; }
    const pxv = l._pxv || 0;
    if (!force && bboxCache && bboxCache.layerId === l.id && bboxCache.pxv === pxv) {
      return bboxCache.box;
    }
    const box = getContentBBox(l);
    bboxCache = { layerId: l.id, pxv, box };
    return box;
  }

  /** 命中检测：是否点在手柄上（命中半径为屏幕 10px） */
  function hitHandle(p, box) {
    if (!box) return null;
    const r = 10 / PL.state.zoom;
    for (const k of HANDLE_KEYS) {
      const c = cornerOf(box, k);
      if (Math.abs(p.x - c.x) <= r && Math.abs(p.y - c.y) <= r) return k;
    }
    return null;
  }

  /** 把 base 像素以 (ax,ay) 为锚点缩放 fx/fy 倍（可选平移 dx,dy）画回图层 */
  /** 把同一变换应用到蒙版（与像素保持对齐） */
  function applyMaskTransform(layer, maskBase, fx, fy, ax, ay, dx = 0, dy = 0) {
    if (!maskBase || !layer.mask) return;
    const mc = layer.maskCtx;
    mc.save();
    mc.globalAlpha = 1;
    mc.globalCompositeOperation = 'source-over';
    mc.clearRect(0, 0, layer.width, layer.height);
    mc.setTransform(fx, 0, 0, fy, ax - fx * ax + dx, ay - fy * ay + dy);
    mc.drawImage(maskBase, 0, 0);
    mc.setTransform(1, 0, 0, 1, 0, 0);
    mc.restore();
    layer.markMaskDirty();
  }

  function applyScaleAbout(layer, base, fx, fy, ax, ay, dx = 0, dy = 0, maskBase = null) {
    const c = layer.ctx;
    c.save();
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, layer.width, layer.height);
    c.setTransform(fx, 0, 0, fy, ax - fx * ax + dx, ay - fy * ay + dy);
    c.drawImage(base, 0, 0);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.restore();
    layer.markDirty();
    applyMaskTransform(layer, maskBase, fx, fy, ax, ay, dx, dy);
    PL.render();
  }

  function updateXformSizeLabel(box) {
    const el = document.getElementById('xformSize');
    if (el) el.textContent = box ? `${Math.round(box.w)} × ${Math.round(box.h)} px` : '空';
  }

  /** 变换框 + 四角手柄 + 尺寸提示 */
  function drawXformUI(box) {
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    updateXformSizeLabel(box);
    if (!box) return;
    const z = PL.state.zoom;
    ctx.save();
    // 虚线边框
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1, 1.2 / z);
    ctx.setLineDash([6 / z, 4 / z]);
    ctx.strokeRect(box.x, box.y, box.w, box.h);
    // 四角手柄
    ctx.setLineDash([]);
    ctx.lineWidth = 1 / z;
    const s = 9 / z;
    for (const k of HANDLE_KEYS) {
      const c = cornerOf(box, k);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#000000';
      ctx.fillRect(c.x - s / 2, c.y - s / 2, s, s);
      ctx.strokeRect(c.x - s / 2, c.y - s / 2, s, s);
    }
    // 尺寸提示
    ctx.font = `${12 / z}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,.8)';
    ctx.shadowBlur = 2 / z;
    ctx.fillText(`${Math.round(box.w)} × ${Math.round(box.h)}`, box.x, Math.max(16 / z, box.y - 6 / z));
    ctx.restore();
  }

  /* ================= 油漆桶（扫描线泛洪填充） ================= */

  /**
   * @returns {boolean} 是否实际修改了像素（未修改则不入撤销历史）
   */
  /** 泛洪填充（可直接作用于任意 ctx，供图层与蒙版共用；selBits 限制选区，lockAlpha 保护透明像素） */
  function floodFillOn(ctx, w, h, p, colorHex, tol, selBits, lockAlpha) {
    const sx = Math.floor(p.x), sy = Math.floor(p.y);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return false;
    const [fr, fg, fb] = hexToRgb(colorHex);
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const si = (sy * w + sx) * 4;
    const tr = d[si], tg = d[si + 1], tb = d[si + 2], ta = d[si + 3];
    if (tr === fr && tg === fg && tb === fb && ta === 255) return false;
    // 锁定透明：先存原始像素（RGBA），填充后把原本透明的像素还原
    const orig32 = lockAlpha
      ? new Uint32Array(new Uint8ClampedArray(d).buffer)
      : null;
    const visited = new Uint8Array(w * h);
    const stack = [sy * w + sx];
    const allowed = (pi) => !selBits || selBits[pi] === 1;
    if (!allowed(sy * w + sx)) return false; // 种子点不在选区内
    while (stack.length) {
      const pi = stack.pop();
      if (visited[pi] || !allowed(pi)) continue;
      const i = pi * 4;
      if (Math.abs(d[i] - tr) > tol || Math.abs(d[i + 1] - tg) > tol ||
          Math.abs(d[i + 2] - tb) > tol || Math.abs(d[i + 3] - ta) > tol) continue;
      visited[pi] = 1;
      d[i] = fr; d[i + 1] = fg; d[i + 2] = fb; d[i + 3] = 255;
      const x = pi % w, y = (pi / w) | 0;
      if (x > 0) stack.push(pi - 1);
      if (x < w - 1) stack.push(pi + 1);
      if (y > 0) stack.push(pi - w);
      if (y < h - 1) stack.push(pi + w);
    }
    if (orig32) {
      for (let pi = 0; pi < visited.length; pi++) {
        if (visited[pi] && orig32[pi] >>> 24 === 0) { // 原本 alpha=0 → 还原
          const i = pi * 4;
          const o = orig32[pi];
          d[i] = o & 255; d[i + 1] = (o >>> 8) & 255; d[i + 2] = (o >>> 16) & 255; d[i + 3] = 0;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    return true;
  }

  function floodFill(layer, p) {
    const o = PL.state.toolOptions;
    const tgt = paintTarget(layer);
    if (!tgt.isMask) PL.bakeIfText(layer);
    const color = tgt.isMask ? grayHex(o.color) : o.color;
    const selBits = (PL.selection && PL.selection.isActive()) ? PL.selection.bits() : null;
    const lock = !tgt.isMask && layer.lockAlpha;
    if (!floodFillOn(tgt.ctx, layer.width, layer.height, p, color, o.tolerance, selBits, lock)) return false;
    if (tgt.isMask) layer.markMaskDirty();
    else layer.markDirty();
    return true;
  }

  /* ================= 文字：画布上直接编辑 ================= */

  const TEXT_FONT = `-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
  const measureCtx = document.createElement('canvas').getContext('2d');

  /** 把文字数据渲染为图层像素，并记录包围盒（用于再次编辑的命中测试） */
  function renderTextLayer(layer) {
    const t = layer.text;
    const lh = t.fontSize * 1.3;
    const c = layer.ctx;
    c.save();
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, layer.width, layer.height);
    c.font = `600 ${t.fontSize}px ${TEXT_FONT}`;
    c.textBaseline = 'top';
    c.fillStyle = t.color;
    c.globalAlpha = t.opacity != null ? t.opacity : 1;
    t.content.split('\n').forEach((line, i) => c.fillText(line, t.x, t.y + i * lh));
    c.restore();
    layer.markDirty();
    layer._textBox = measureTextBox(t);
  }

  function measureTextBox(t) {
    measureCtx.font = `600 ${t.fontSize}px ${TEXT_FONT}`;
    const lines = t.content.split('\n');
    let w = 1;
    lines.forEach(line => { w = Math.max(w, measureCtx.measureText(line).width || 1); });
    return { x: t.x, y: t.y, w, h: Math.max(1, lines.length * t.fontSize * 1.3) };
  }

  /** 命中测试：从顶到底找被点中的文字图层 */
  function hitTextLayer(p) {
    const layers = PL.state.stack.layers;
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      if (!l.text) continue;
      if (!l._textBox) l._textBox = measureTextBox(l.text);
      const b = l._textBox;
      const slack = Math.max(6, l.text.fontSize * 0.25);
      if (p.x >= b.x - slack && p.x <= b.x + b.w + slack &&
          p.y >= b.y - slack && p.y <= b.y + b.h + slack) return l;
    }
    return null;
  }

  function applyTextStyle(el, t) {
    const z = PL.state.zoom;
    el.style.left = (t.x * z) + 'px';
    el.style.top = (t.y * z) + 'px';
    el.style.fontSize = (t.fontSize * z) + 'px';
    el.style.color = t.color;
    el.style.fontFamily = TEXT_FONT;
    el.style.lineHeight = '1.3';
  }

  /** 编辑框随内容自动伸缩（换行、加长） */
  function sizeTextEditor() {
    const te = T.textEdit;
    if (!te) return;
    const z = PL.state.zoom;
    const b = measureTextBox({ ...te.data, content: te.el.value });
    te.el.style.width = Math.max(60, b.w * z + 20) + 'px';
    te.el.style.height = (b.h * z + 10) + 'px';
  }

  /** 打开画布编辑框；layer 为空 = 新建文字，否则编辑该图层 */
  function openTextEditor(layer, p) {
    closeTextEditor(true); // 先放弃未提交的编辑
    const o = PL.state.toolOptions;
    let data;
    if (layer) {
      data = { ...layer.text };
      // 同步选项栏，保证提交参数与原文字一致
      o.fontSize = data.fontSize;
      o.color = data.color;
      o.opacity = data.opacity != null ? data.opacity : 1;
      syncTextOptionUI();
    } else {
      data = { content: '', x: p.x, y: p.y, fontSize: o.fontSize, color: o.color, opacity: o.opacity };
    }
    const el = document.createElement('textarea');
    el.id = 'textEditor';
    el.placeholder = '输入文字…（Esc 取消 · Ctrl+Enter 或点空白处完成）';
    applyTextStyle(el, data);
    el.value = data.content;
    document.getElementById('stagewrap').appendChild(el);

    el.addEventListener('input', sizeTextEditor);
    el.addEventListener('keydown', (e) => {
      e.stopPropagation(); // 编辑时不触发全局快捷键
      if (e.key === 'Escape') closeTextEditor(true);
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); closeTextEditor(false); }
    });
    el.addEventListener('blur', () => closeTextEditor(false));

    T.textEdit = { layer, data, el };
    sizeTextEditor();
    el.focus();
    try { el.setSelectionRange(el.value.length, el.value.length); } catch (err) { /* 忽略 */ }
  }

  /** 关闭编辑框：cancel=true 丢弃，否则提交到文字图层 */
  function closeTextEditor(cancel) {
    const te = T.textEdit;
    if (!te) return;
    T.textEdit = null;
    const content = te.el.value.replace(/\s+$/, '');
    te.el.remove();
    if (cancel) return;

    const o = PL.state.toolOptions;
    if (!content) {
      // 重新编辑时清空内容 = 删除该文字图层
      if (te.layer) {
        PL.state.stack.remove(te.layer.id);
        const top = PL.state.stack.top;
        PL.state.activeId = top ? top.id : null;
        PL.history.commit('删除文字图层');
        PL.refreshAll();
      }
      return;
    }

    const name = content.split('\n')[0].slice(0, 12) || '文字';
    if (te.layer) {
      te.layer.text = { ...te.data, content, fontSize: o.fontSize, color: o.color, opacity: o.opacity };
      te.layer.name = name;
      renderTextLayer(te.layer);
      PL.history.commit('编辑文字');
      PL.refreshAll();
    } else {
      const l = new PL.Layer(name, PL.state.doc.width, PL.state.doc.height);
      l.text = { ...te.data, content, fontSize: o.fontSize, color: o.color, opacity: o.opacity };
      renderTextLayer(l);
      PL.state.stack.add(l);
      PL.state.activeId = l.id;
      PL.history.commit('添加文字');
      PL.refreshAll();
    }
  }

  /** 把选项栏控件同步为当前编辑文字的参数 */
  function syncTextOptionUI() {
    const o = PL.state.toolOptions;
    const fs = document.getElementById('fontSize');
    const color = document.getElementById('brushColor');
    const op = document.getElementById('toolOpacity');
    const opVal = document.getElementById('toolOpacityVal');
    if (fs) fs.value = o.fontSize;
    if (color) color.value = o.color;
    if (op) {
      op.value = Math.round((o.opacity != null ? o.opacity : 1) * 100);
      if (opVal) opVal.textContent = op.value + '%';
    }
  }

  /** 从合成结果取色（toBg=true 取到背景色，Alt+吸管） */
  function pickColor(p, toBg) {
    PL.compositor.renderSync(); // 取色必须读当前合成结果：立即刷新（并清掉未执行的 rAF）
    const stage = PL.compositor.stage();
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= stage.width || y >= stage.height) return;
    const d = stage.getContext('2d').getImageData(x, y, 1, 1).data;
    const hex = '#' + [d[0], d[1], d[2]].map(v => v.toString(16).padStart(2, '0')).join('');
    if (toBg) {
      PL.state.toolOptions.bgColor = hex;
      const bgEl = document.getElementById('bgColor');
      if (bgEl) bgEl.value = hex;
    } else {
      PL.state.toolOptions.color = hex;
      const el = document.getElementById('brushColor');
      if (el) el.value = hex;
    }
  }

  /* ================= 笔刷光标预览 ================= */

  function drawBrushCursor(p) {
    const ctx = PL.compositor.overlayCtx();
    PL.compositor.clearOverlay();
    const r = Math.max(1, PL.state.toolOptions.size / 2);
    const z = PL.state.zoom;
    ctx.save();
    ctx.lineWidth = 1 / z;
    ctx.strokeStyle = 'rgba(0,0,0,.8)';
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
    ctx.beginPath();
    ctx.arc(p.x, p.y, r + 1 / z, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /* ================= 指针事件 ================= */

  function onPointerDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const s = PL.state;
    const p = PL.compositor.toDoc(e);
    const tool = s.tool;

    if (s.spacePan || tool === 'pan') {
      T.pan = { sx: e.clientX, sy: e.clientY, px: s.pan.x, py: s.pan.y };
      T.drawing = true;
      e.target.setPointerCapture(e.pointerId);
      PL.compositor.stage().style.cursor = 'grabbing';
      return;
    }

    // 自由变换会话中：所有指针操作都是变换（PS 行为），与当前工具无关
    if (xformSession) {
      const s2 = xformSession;
      const corners = sessionCorners(s2);
      const local = sessionLocalPoint(p, s2);
      const handle = hitHandle(local, s2.startBox);
      const hr = 10 / PL.state.zoom;         // 手柄半径（屏幕 10px）
      const rr = 30 / PL.state.zoom;         // 旋转环外半径
      if (handle) {
        sessionGestureStart('scale', p, handle);
      } else {
        // 命中测试：框内 = 平移；角附近的环带 = 旋转
        let nearCorner = null, dist = Infinity;
        for (const c of corners) {
          const dd = Math.hypot(p.x - c.x, p.y - c.y);
          if (dd < dist) { dist = dd; nearCorner = c; }
        }
        const inside = local.x >= s2.startBox.x && local.x <= s2.startBox.x + s2.startBox.w &&
          local.y >= s2.startBox.y && local.y <= s2.startBox.y + s2.startBox.h;
        if (!inside && nearCorner && dist > hr && dist <= rr) sessionGestureStart('rotate', p, nearCorner.key);
        else if (inside) sessionGestureStart('move', p, null);
        else return;
      }
      e.target.setPointerCapture(e.pointerId);
      return;
    }

    if (tool === 'picker') { pickColor(p, e.altKey); return; }

    if (tool === 'lasso') {
      T.lasso = {
        pts: [p],
        open: true,
        mode: e.shiftKey ? 'add' : e.altKey ? 'subtract' : 'replace',
      };
      T.drawing = true;
      e.target.setPointerCapture(e.pointerId);
      drawLassoPreview();
      return;
    }

    if (tool === 'wand') {
      const layer = activeLayer();
      if (!layer) return;
      const mode = e.shiftKey ? 'add' : e.altKey ? 'subtract' : 'replace';
      const region = wandRegion(
        PL.compositor.displayCanvas(layer), layer.width, layer.height, p,
        s.toolOptions.tolerance, s.wandContiguous !== false);
      PL.selection.setFromMaskCanvas(region, mode);
      return;
    }

    if (tool === 'crop') {
      T.crop = { start: p, cur: p, shift: e.shiftKey };
      cropRect = null;
      T.drawing = true;
      e.target.setPointerCapture(e.pointerId);
      drawCropPreview();
      return;
    }

    if (tool === 'marquee') {
      const add = e.shiftKey, sub = e.altKey;
      const sb = PL.selection.isActive() ? PL.selection.bounds() : null;
      if (!add && !sub && sb &&
          p.x >= sb.x && p.x <= sb.x + sb.w && p.y >= sb.y && p.y <= sb.y + sb.h) {
        // 点在选区内部：拖动 = 平移选区
        T.selMove = { base: PL.selection.clone(), start: p, dx: 0, dy: 0 };
        T.drawing = true;
        PL.selection.setAntsOffset(0, 0);
        e.target.setPointerCapture(e.pointerId);
        return;
      }
      T.marquee = {
        start: p, cur: p,
        mode: add ? 'add' : sub ? 'subtract' : 'replace',
        ellipse: PL.selection.shapeKind === 'ellipse',
        shift: e.shiftKey,
      };
      T.drawing = true;
      e.target.setPointerCapture(e.pointerId);
      drawMarqueePreview();
      return;
    }

    if (tool === 'fill') {
      const layer = activeLayerForPainting();
      const isMask = !!(layer.mask && PL.state.maskEditId === layer.id);
      if (!floodFill(layer, p)) return;
      PL.history.commit('油漆桶填充' + (isMask ? '（蒙版）' : ''));
      PL.refreshAll();
      return;
    }

    if (tool === 'text') {
      if (T.textEdit) {
        const hit = hitTextLayer(p);
        // 点在自己的文字上：继续编辑；否则先提交，命中其它文字则转入编辑
        if (hit && teLayerId(T.textEdit) === hit.id) return;
        closeTextEditor(false);
        if (hit) openTextEditor(hit, p);
        return;
      }
      const hit = hitTextLayer(p);
      if (hit) {
        selectLayerById(hit.id);
        openTextEditor(hit, p);
      } else {
        openTextEditor(null, p);
      }
      return;
    }

    if (tool === 'scale') {
      const layer = s.stack.getById(s.activeId);
      if (!layer) return;
      const box = refreshBBox(true); // 按下时取最新包围盒
      if (!box) return;              // 空图层没有可变换的内容
      const handle = hitHandle(p, box);
      T.xform = {
        layer,
        base: layer.clonePixels(),
        maskBase: layer.mask ? layer.cloneMask() : null, // 蒙版与内容一起变换
        startBox: box,
        handle, // null = 拖内容移动
        start: p,
        textBase: layer.text ? { ...layer.text } : null, // 文字图层缩放改字号+位置，保持可编辑
      };
      T.drawing = true;
      e.target.setPointerCapture(e.pointerId);
      drawXformUI(box);
      return;
    }

    if (tool === 'move') {
      const layer = s.stack.getById(s.activeId);
      if (!layer) return;
      beginMove(layer, p);
      e.target.setPointerCapture(e.pointerId);
      return;
    }

    if (tool === 'rect' || tool === 'ellipse') {
      T.shape = { layer: activeLayerForPainting(), start: p, cur: p, shift: e.shiftKey };
      T.drawing = true;
      e.target.setPointerCapture(e.pointerId);
      drawShapePreview();
      return;
    }

    if (tool === 'brush' || tool === 'eraser') {
      beginStroke(activeLayerForPainting(), p);
      e.target.setPointerCapture(e.pointerId);
    }
  }

  function onPointerMove(e) {
    const p = PL.compositor.toDoc(e);
    lastPos = p;
    if (PL.updatePos) PL.updatePos(p);
    const s = PL.state;

    if (T.pan) {
      PL.state.pan.x = T.pan.px + (e.clientX - T.pan.sx);
      PL.state.pan.y = T.pan.py + (e.clientY - T.pan.sy);
      PL.compositor.applyPan();
      return;
    }

    if (!T.drawing) {
      if (xformSession) {
        // 会话悬停：按位置切换光标（手柄=缩放 / 框内=平移 / 角外环=旋转）
        const s2 = xformSession;
        const corners = sessionCorners(s2);
        const local = sessionLocalPoint(p, s2);
        const handle = hitHandle(local, s2.startBox);
        const hr = 10 / s.zoom, rr = 30 / s.zoom;
        const st = PL.compositor.stage();
        if (handle) st.style.cursor = resizeCursors[handle];
        else {
          const inside = local.x >= s2.startBox.x && local.x <= s2.startBox.x + s2.startBox.w &&
            local.y >= s2.startBox.y && local.y <= s2.startBox.y + s2.startBox.h;
          if (inside) st.style.cursor = 'move';
          else {
            let nearCorner = false;
            for (const c of corners) {
              const dd = Math.hypot(p.x - c.x, p.y - c.y);
              if (dd > hr && dd <= rr) { nearCorner = true; break; }
            }
            st.style.cursor = nearCorner ? 'grab' : 'default';
          }
        }
        drawSessionUI();
        return;
      }
      if (s.tool === 'crop' && cropRect) { drawCropUI(cropRect); return; }
      if (s.tool === 'brush' || s.tool === 'eraser') {
        if (!s.spacePan) drawBrushCursor(p); // 空格平移中不显示笔刷光圈
      } else if (s.tool === 'scale') {
        // 悬停：显示变换框并根据位置切换光标
        const box = refreshBBox();
        drawXformUI(box);
        const h = hitHandle(p, box);
        const stage = PL.compositor.stage();
        if (h) stage.style.cursor = resizeCursors[h];
        else stage.style.cursor = box && p.x >= box.x && p.x <= box.x + box.w &&
          p.y >= box.y && p.y <= box.y + box.h ? 'move' : 'default';
      } else if (s.tool === 'marquee') {
        // 悬停：选区内部显示移动光标
        const sb = PL.selection.isActive() ? PL.selection.bounds() : null;
        PL.compositor.stage().style.cursor =
          sb && p.x >= sb.x && p.x <= sb.x + sb.w && p.y >= sb.y && p.y <= sb.y + sb.h
            ? 'move' : 'crosshair';
      }
      return;
    }
    if (T.stroke) {
      moveStroke(p);
      drawBrushCursor(p);
    } else if (T.session) {
      sessionGestureMove(p, e.shiftKey);
    } else if (T.lasso) {
      const last = T.lasso.pts[T.lasso.pts.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) > 1.5 / s.zoom) T.lasso.pts.push(p);
      drawLassoPreview();
    } else if (T.crop) {
      T.crop.cur = p;
      T.crop.shift = e.shiftKey;
      drawCropPreview();
    } else if (T.marquee) {
      T.marquee.cur = p;
      T.marquee.shift = e.shiftKey;
      drawMarqueePreview();
    } else if (T.selMove) {
      T.selMove.dx = Math.round(p.x - T.selMove.start.x);
      T.selMove.dy = Math.round(p.y - T.selMove.start.y);
      PL.selection.setAntsOffset(T.selMove.dx, T.selMove.dy);
      PL.compositor.clearOverlay(); // 蚂蚁线跟随平移
    } else if (T.shape) {
      T.shape.cur = p;
      T.shape.shift = e.shiftKey;
      drawShapePreview();
    } else if (T.xform) {
      const xf = T.xform;
      if (!xf.handle) {
        // 拖内容中间：移动
        const dx = Math.round(p.x - xf.start.x);
        const dy = Math.round(p.y - xf.start.y);
        xf.d = { dx, dy };
        applyScaleAbout(xf.layer, xf.base, 1, 1, 0, 0, dx, dy, xf.maskBase);
        drawXformUI({ x: xf.startBox.x + dx, y: xf.startBox.y + dy, w: xf.startBox.w, h: xf.startBox.h });
      } else {
        // 拖角：默认等比缩放（以对角为锚点），Shift = 自由拉伸
        const a = cornerOf(xf.startBox, oppositeHandle(xf.handle));
        let fx, fy;
        if (e.shiftKey) {
          fx = Math.max(1, Math.abs(p.x - a.x)) / xf.startBox.w;
          fy = Math.max(1, Math.abs(p.y - a.y)) / xf.startBox.h;
        } else {
          const c0 = cornerOf(xf.startBox, xf.handle);
          const f = Math.hypot(p.x - a.x, p.y - a.y) /
            Math.max(1e-6, Math.hypot(c0.x - a.x, c0.y - a.y));
          fx = fy = Math.max(f, 1 / Math.max(xf.startBox.w, xf.startBox.h)); // 最小缩到 1px
        }
        // 文字图层等比缩放：改字号 + 位置，保持可再编辑（自由拉伸无法用文字表达，先固化像素）
        if (xf.textBase && !e.shiftKey) {
          const tb = xf.textBase, f = fx;
          xf.layer.text = {
            ...tb,
            fontSize: Math.max(1, tb.fontSize * f),
            x: a.x + (tb.x - a.x) * f,
            y: a.y + (tb.y - a.y) * f,
          };
          renderTextLayer(xf.layer);
          xf.layer.markDirty();
          if (xf.maskBase) applyMaskTransform(xf.layer, xf.maskBase, f, f, a.x, a.y);
          const nb = { w: xf.startBox.w * f, h: xf.startBox.h * f };
          nb.x = a.x === xf.startBox.x ? a.x : a.x - nb.w;
          nb.y = a.y === xf.startBox.y ? a.y : a.y - nb.h;
          drawXformUI(nb);
          return;
        }
        if (xf.textBase) { PL.bakeIfText(xf.layer); xf.textBase = null; }
        applyScaleAbout(xf.layer, xf.base, fx, fy, a.x, a.y, 0, 0, xf.maskBase);
        // 变换后的框（用于 UI 显示）
        const nb = { w: xf.startBox.w * fx, h: xf.startBox.h * fy };
        nb.x = a.x === xf.startBox.x ? a.x : a.x - nb.w;
        nb.y = a.y === xf.startBox.y ? a.y : a.y - nb.h;
        drawXformUI(nb);
      }
    } else if (T.moveOp) {
      doMove(p);
    }
  }

  function onPointerUp() {
    if (T.pan) {
      T.pan = null;
      T.drawing = false;
      PL.compositor.stage().style.cursor = PL.state.spacePan ? 'grab' : PL.cursorFor(PL.state.tool);
      return;
    }
    if (T.stroke) {
      endStroke();
    } else if (T.session) {
      T.session = null;    // 手势结束但会话继续（PS 行为：等 Enter/Esc/换工具）
      T.drawing = false;
    } else if (T.lasso) {
      const m = T.lasso;
      T.lasso = null;
      T.drawing = false;
      PL.compositor.clearOverlay();
      m.open = false;
      if (m.pts.length >= 3) PL.selection.setFromPolygon(m.pts, m.mode);
    } else if (T.crop) {
      const c = T.crop;
      T.crop = null;
      T.drawing = false;
      const r = shapeRect(c.start, c.cur, c.shift);
      const d = PL.state.doc;
      // 钳制到文档范围且面积有效才保留裁剪框
      const x = Math.max(0, Math.min(d.width - 1, r.x));
      const y = Math.max(0, Math.min(d.height - 1, r.y));
      const w = Math.min(r.w, d.width - x);
      const h = Math.min(r.h, d.height - y);
      if (w >= 1 && h >= 1) {
        cropRect = { x, y, w, h };
        drawCropUI(cropRect);
      } else {
        PL.compositor.clearOverlay();
        updateCropLabel(null);
      }
    } else if (T.marquee) {
      const m = T.marquee;
      T.marquee = null;
      T.drawing = false;
      PL.compositor.clearOverlay();
      const r = shapeRect(m.start, m.cur, m.mode === 'replace' && m.shift);
      if (r.w >= 1 && r.h >= 1) {
        PL.selection.setFromShape(r.x, r.y, r.w, r.h, m.ellipse, m.mode);
      }
    } else if (T.selMove) {
      const { base, dx, dy } = T.selMove;
      T.selMove = null;
      T.drawing = false;
      PL.selection.endTranslate(base, dx, dy);
    } else if (T.shape) {
      commitShape();
    } else if (T.xform) {
      const { layer, handle, d } = T.xform;
      if (layer.text && d) { // 拖内容移动：同步文字坐标，保持可再编辑
        layer.text.x += d.dx;
        layer.text.y += d.dy;
        layer._textBox = measureTextBox(layer.text);
      }
      T.xform = null;
      T.drawing = false;
      PL.history.commit(handle ? '缩放图层' : '移动图层');
      PL.refreshAll(); // onDocChanged 会刷新包围盒与变换框
    } else if (T.moveOp) {
      const { layer, d } = T.moveOp;
      T.moveOp = null;
      T.drawing = false;
      if (d && (d.dx || d.dy)) {
        // 移动文字图层：同步文字坐标，保持可再次编辑
        if (layer.text) {
          layer.text.x += d.dx;
          layer.text.y += d.dy;
          layer._textBox = measureTextBox(layer.text);
        }
        PL.history.commit('移动图层');
        PL.refreshAll();
      }
    }
  }

  /* ================= 导出 ================= */

  PL.tools = {
    get drawing() { return T.drawing; },

    /** 是否正在框选 / 平移选区（Esc 中断选区拖拽时使用） */
    get marqueeDragging() { return !!(T.marquee || T.selMove); },

    /** 是否处于自由变换会话（快捷键守卫 / Enter 提交 / Esc 取消） */
    get sessionActive() { return !!xformSession; },

    /** 当前会话手势类型（诊断/测试用） */
    get sessionGesture() { return T.session ? T.session.type : null; },

    /** 会话参数快照（诊断/测试用） */
    get sessionDebug() {
      return xformSession ? {
        startBox: { ...xformSession.startBox },
        fx: xformSession.fx, fy: xformSession.fy,
        angle: xformSession.angle, dx: xformSession.dx, dy: xformSession.dy,
      } : null;
    },

    /** 是否有待应用的裁剪框 */
    get cropPending() { return !!cropRect; },

    /** Ctrl+Shift+T：进入自由变换会话 */
    beginXformSession,

    /** Enter / 换工具 / 撤销前：提交会话为一条历史 */
    commitXformIfSession,

    /** Esc / 文档重建前：还原 base 并退出会话 */
    cancelXformIfSession,

    /** 裁剪：应用 / 取消当前裁剪框 */
    applyCrop,
    cancelCrop,

    /** 文档被重建（新建/改尺寸/打开工程）时丢弃会话与裁剪框 */
    onDocReset() {
      if (xformSession) {
        xformSession = null;
        T.session = null;
        T.drawing = false;
        updateXformButtons();
      }
      cropRect = null;
      updateCropLabel(null);
      T.lasso = null;
      T.crop = null;
    },

    /** Alt+Delete / Ctrl+Delete：按选区与锁定透明规则快速填充前/背景色 */
    fillWithColor,

    /** 供工程文件加载时重建文字命中框 */
    measureTextBox,

    /** 覆盖层整体重绘（蚂蚁线动画 tick 调用） */
    redrawOverlay,

    /** Esc 取消选区时终止进行中的框选 / 选区平移拖拽 */
    cancelMarqueeDrag,

    /** 切换到某工具时由 main.setTool 调用 */
    activate(tool) {
      if (tool === 'scale') drawXformUI(refreshBBox(true));
      if (tool === 'crop' && cropRect) drawCropUI(cropRect);
    },

    /** 文档/图层变化（提交、撤销等）后由 refreshAll 调用 */
    onDocChanged() {
      if (PL.state.tool === 'scale') drawXformUI(refreshBBox(true));
    },

    /** 画布缩放时同步文字编辑框的位置与样式 */
    onZoomChanged() {
      if (T.textEdit) {
        applyTextStyle(T.textEdit.el, T.textEdit.data);
        sizeTextEditor();
      }
    },

    /** 编辑文字时，选项栏改字号/颜色/不透明度 → 实时同步到编辑框（提交时写入图层） */
    onTextStyleChanged() {
      const te = T.textEdit;
      if (!te) return;
      const o = PL.state.toolOptions;
      te.data = { ...te.data, fontSize: o.fontSize, color: o.color, opacity: o.opacity };
      applyTextStyle(te.el, te.data);
      sizeTextEditor();
    },

    /** 切换工具前提交进行中的文字编辑 */
    commitTextIfEditing() {
      if (T.textEdit) closeTextEditor(false);
    },

    /** 数值缩放当前图层内容（关于内容中心，立即生效；自由变换会话期间禁用） */
    scaleContent(f) {
      if (xformSession) return;
      const l = activeLayer();
      if (!l) return;
      const box = refreshBBox(true);
      if (!box) return;
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      if (l.text) { // 文字图层：缩放字号与位置，保持可编辑
        const tb = l.text;
        l.text = { ...tb, fontSize: Math.max(1, tb.fontSize * f),
          x: cx + (tb.x - cx) * f, y: cy + (tb.y - cy) * f };
        renderTextLayer(l);
        l.markDirty();
        if (l.mask) applyMaskTransform(l, l.cloneMask(), f, f, cx, cy); // 蒙版同步缩放
      } else {
        PL.bakeIfText(l);
        applyScaleAbout(l, l.clonePixels(), f, f, cx, cy, 0, 0, l.mask ? l.cloneMask() : null);
      }
      PL.history.commit('缩放 ' + Math.round(f * 100) + '%');
      PL.refreshAll();
    },

    /** 等比缩放内容并居中铺满画布（自由变换会话期间禁用） */
    fitContent() {
      if (xformSession) return;
      const l = activeLayer();
      if (!l) return;
      const box = refreshBBox(true);
      if (!box) return;
      const d = PL.state.doc;
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      const f = Math.min(d.width / box.w, d.height / box.h);
      if (l.text) { // 文字图层：缩放字号与位置，保持可编辑
        const tb = l.text;
        l.text = { ...tb, fontSize: Math.max(1, tb.fontSize * f),
          x: d.width / 2 + (tb.x - cx) * f, y: d.height / 2 + (tb.y - cy) * f };
        renderTextLayer(l);
        // 蒙版与文字做同一变换（缩放并移向画布中心），否则文字移动后蒙版会错位
        if (l.mask) {
          applyMaskTransform(l, l.cloneMask(), f, f, cx, cy, d.width / 2 - cx, d.height / 2 - cy);
        }
      } else {
        PL.bakeIfText(l);
        applyScaleAbout(l, l.clonePixels(), f, f, cx, cy, d.width / 2 - cx, d.height / 2 - cy,
          l.mask ? l.cloneMask() : null);
      }
      PL.history.commit('内容适应画布');
      PL.refreshAll();
    },

    init() {
      const stage = PL.compositor.stage();
      // 裁剪 / 自由变换的确认按钮
      const wire = (id, fn) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', fn);
      };
      wire('btnCropApply', applyCrop);
      wire('btnCropCancel', cancelCrop);
      wire('btnXformCommit', commitXformIfSession);
      wire('btnXformCancel', cancelXformIfSession);
      stage.addEventListener('pointerdown', onPointerDown);
      stage.addEventListener('pointermove', onPointerMove);
      stage.addEventListener('pointerup', onPointerUp);
      stage.addEventListener('pointercancel', onPointerUp);
      stage.addEventListener('pointerleave', () => {
        if (!T.drawing) PL.compositor.clearOverlay();
        if (PL.updatePos) PL.updatePos(null);
      });
      // 双击文字图层：任意工具下直接进入文字编辑
      stage.addEventListener('dblclick', (e) => {
        if (PL.state.spacePan) return;
        const p = PL.compositor.toDoc(e);
        const hit = hitTextLayer(p);
        if (!hit) return;
        if (PL.setTool) PL.setTool('text');
        selectLayerById(hit.id);
        openTextEditor(hit, p);
      });
    },
  };
})();
