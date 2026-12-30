/**
 * selection.js —— 选区系统
 *
 * 选区 = 一张与文档等大的画布（选中处 alpha=255，未选中处透明）。
 * 绘制/填充/形状/滤镜/曲线/清除等像素操作按选区裁剪；变换/移动类操作仍作用于整层。
 *
 * 蚂蚁线：从选区位图提取边界线段串成闭环（Path2D），以黑白双 dash 交替描边，
 * 定时器推进 lineDashOffset 产生流动效果；轮廓只在选区变化时重建一次。
 */
(function () {
  'use strict';

  let sel = null;          // { canvas, ctx, version, bits, bbox, path }
  let antsPhase = 0;       // 蚂蚁线动画相位
  let antsOffset = null;   // 选区平移拖拽中的临时偏移（重绘蚂蚁线时应用）
  let shapeKind = 'rect';  // 选区形状：rect | ellipse（选项栏）

  function newSelCanvas() {
    const d = PL.state.doc;
    const c = document.createElement('canvas');
    c.width = d.width;
    c.height = d.height;
    return {
      canvas: c,
      ctx: c.getContext('2d', { willReadFrequently: true }),
      version: 0, bits: null, bbox: null, path: null,
    };
  }

  /**
   * 从选区位图提取轮廓：每个选中像素与未选中邻居之间生成一条单位边界段，
   * 再按顶点把段串成闭环。文档边界外视为未选中，因此「全选」也会描出画布边框。
   */
  function traceOutline(bits, w, h) {
    const at = (x, y) => (x >= 0 && y >= 0 && x < w && y < h) ? bits[y * w + x] : 0;
    const segs = [];
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const c = bits[row + x];
        if (c !== at(x - 1, y)) segs.push([x, y, x, y + 1]);
        if (c !== at(x, y - 1)) segs.push([x, y, x + 1, y]);
      }
    }
    // 顶点 → 关联段索引
    const vkey = (x, y) => y * (w + 1) + x;
    const incident = new Map();
    segs.forEach((s, i) => {
      for (const v of [vkey(s[0], s[1]), vkey(s[2], s[3])]) {
        let a = incident.get(v);
        if (!a) incident.set(v, a = []);
        a.push(i);
      }
    });
    // 贪心串环：每段恰好用一次，终点无未用段即闭环
    const used = new Uint8Array(segs.length);
    const loops = [];
    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const loop = [segs[i][0], segs[i][1]];
      let vx = segs[i][2], vy = segs[i][3];
      while (true) {
        loop.push(vx, vy);
        const list = incident.get(vkey(vx, vy));
        let nxt = -1;
        if (list) for (const j of list) if (!used[j]) { nxt = j; break; }
        if (nxt === -1) break;
        used[nxt] = 1;
        const s = segs[nxt];
        if (s[0] === vx && s[1] === vy) { vx = s[2]; vy = s[3]; }
        else { vx = s[0]; vy = s[1]; }
      }
      loops.push(loop);
    }
    const path = new Path2D();
    for (const loop of loops) {
      path.moveTo(loop[0], loop[1]);
      for (let k = 2; k < loop.length; k += 2) path.lineTo(loop[k], loop[k + 1]);
      path.closePath();
    }
    return path;
  }

  function antsTick() {
    if (!sel || document.hidden) return;
    antsPhase = (antsPhase + 1) % 8; // 与 dash 周期（4+4）一致，循环无缝
    if (PL.tools && PL.tools.redrawOverlay) PL.tools.redrawOverlay();
  }

  PL.selection = {
    isActive() { return !!sel; },
    canvas() { return sel ? sel.canvas : null; },
    version() { return sel ? sel.version : -1; },

    /** 选区形状（选项栏下拉） */
    get shapeKind() { return shapeKind; },
    set shapeKind(v) { shapeKind = v === 'ellipse' ? 'ellipse' : 'rect'; },

    /** 版本失效：位图缓存 / 包围盒 / 轮廓全部重建 */
    _bump() {
      if (!sel) return;
      sel.version++;
      sel.bits = null;
      sel.bbox = null;
      sel.path = null;
    },

    /** 按矩形/椭圆设置选区；mode = replace | add | subtract */
    setFromShape(x, y, w, h, ellipse, mode) {
      const d = PL.state.doc;
      if (!sel || mode === 'replace') sel = newSelCanvas();
      const c = sel.ctx;
      c.save();
      if (mode === 'subtract') c.globalCompositeOperation = 'destination-out';
      c.fillStyle = '#ffffff';
      c.beginPath();
      if (ellipse) {
        c.ellipse(x + w / 2, y + h / 2, Math.max(w / 2, 0.5), Math.max(h / 2, 0.5), 0, 0, Math.PI * 2);
      } else {
        c.rect(x, y, w, h);
      }
      c.fill();
      c.restore();
      this._bump();
      if (!this.bounds()) { this.deselect(); return; } // 选区为空（如减选掉全部）→ 自动取消
      PL.compositor.clearOverlay();
    },

    /** 用一张「区域蒙版画布」设置选区（套索/魔棒共用）；mode = replace | add | subtract */
    setFromMaskCanvas(region, mode) {
      const d = PL.state.doc;
      if (!sel || mode === 'replace') sel = newSelCanvas();
      const c = sel.ctx;
      c.save();
      c.globalCompositeOperation = mode === 'subtract' ? 'destination-out' : 'source-over';
      c.drawImage(region, 0, 0);
      c.restore();
      this._bump();
      if (!this.bounds()) { this.deselect(); return; }
      PL.compositor.clearOverlay();
    },

    /** 套索：把多边形点列栅格化为选区 */
    setFromPolygon(points, mode) {
      if (!points || points.length < 3) return;
      const d = PL.state.doc;
      const region = document.createElement('canvas');
      region.width = d.width;
      region.height = d.height;
      const rc = region.getContext('2d');
      rc.fillStyle = '#ffffff';
      rc.beginPath();
      rc.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) rc.lineTo(points[i].x, points[i].y);
      rc.closePath();
      rc.fill();
      this.setFromMaskCanvas(region, mode);
    },

    selectAll() {
      const d = PL.state.doc;
      if (!sel) sel = newSelCanvas();
      sel.ctx.save();
      sel.ctx.globalCompositeOperation = 'source-over';
      sel.ctx.fillStyle = '#ffffff';
      sel.ctx.fillRect(0, 0, d.width, d.height);
      sel.ctx.restore();
      this._bump();
      PL.compositor.clearOverlay();
    },

    /** 反选；无选区时等价于全选 */
    invert() {
      const d = PL.state.doc;
      if (!sel) { this.selectAll(); return; }
      const tmp = document.createElement('canvas');
      tmp.width = d.width;
      tmp.height = d.height;
      const tc = tmp.getContext('2d');
      tc.fillStyle = '#ffffff';
      tc.fillRect(0, 0, d.width, d.height);
      tc.globalCompositeOperation = 'destination-out';
      tc.drawImage(sel.canvas, 0, 0);
      sel.ctx.save();
      sel.ctx.globalCompositeOperation = 'source-over';
      sel.ctx.clearRect(0, 0, d.width, d.height);
      sel.ctx.drawImage(tmp, 0, 0);
      sel.ctx.restore();
      this._bump();
      if (!this.bounds()) { this.deselect(); return; }
      PL.compositor.clearOverlay();
    },

    deselect(silent) {
      // 取消进行中的选区拖拽（若有）
      if (PL.tools && PL.tools.cancelMarqueeDrag) PL.tools.cancelMarqueeDrag();
      sel = null;
      antsOffset = null;
      if (!silent && PL.compositor) PL.compositor.clearOverlay();
    },

    /** 选区画布拷贝（平移拖拽基线） */
    clone() {
      if (!sel) return null;
      const d = PL.state.doc;
      const c = document.createElement('canvas');
      c.width = d.width;
      c.height = d.height;
      c.getContext('2d').drawImage(sel.canvas, 0, 0);
      return c;
    },

    /** 选区平移拖拽中：记录临时偏移（蚂蚁线跟随，选区位图在结束时一次性落位） */
    setAntsOffset(x, y) { antsOffset = { x, y }; },

    /** 平移结束：把偏移真正写入选区画布 */
    endTranslate(base, dx, dy) {
      if (!sel) return;
      const d = PL.state.doc;
      sel.ctx.save();
      sel.ctx.globalCompositeOperation = 'source-over';
      sel.ctx.clearRect(0, 0, d.width, d.height);
      sel.ctx.drawImage(base, dx, dy);
      sel.ctx.restore();
      antsOffset = null;
      this._bump();
      if (!this.bounds()) { this.deselect(); return; } // 完全拖出画布 → 自动取消
      PL.compositor.clearOverlay();
    },

    /** 选区位图（Uint8Array，1=选中），按版本惰性重建；同时得到包围盒 */
    bits() {
      if (!sel) return null;
      if (sel.bits) return sel.bits;
      const w = PL.state.doc.width, h = PL.state.doc.height;
      const d = sel.ctx.getImageData(0, 0, w, h).data;
      const b = new Uint8Array(w * h);
      let minX = w, minY = h, maxX = -1, maxY = -1;
      for (let p = 0, i = 3; p < b.length; p++, i += 4) {
        if (d[i] > 127) {
          b[p] = 1;
          const x = p % w, y = (p / w) | 0;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      sel.bits = b;
      sel.bbox = maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
      return b;
    },

    /** 选区包围盒（惰性） */
    bounds() {
      if (!sel) return null;
      if (!sel.bits) this.bits();
      return sel.bbox;
    },

    /** 选区轮廓 Path2D（惰性，按版本缓存）——供蚂蚁线描边与 ctx.clip 使用 */
    outlinePath() {
      if (!sel) return null;
      if (sel.path) return sel.path;
      sel.path = traceOutline(this.bits(), PL.state.doc.width, PL.state.doc.height);
      return sel.path;
    },

    /** 在覆盖层上描蚂蚁线（黑白双 dash 交替；平移拖拽时带临时偏移） */
    drawAnts(ctx) {
      if (!sel) return;
      const path = sel.path || this.outlinePath();
      const z = PL.state.zoom || 1;
      ctx.save();
      if (antsOffset) ctx.translate(antsOffset.x, antsOffset.y);
      ctx.lineWidth = 1 / z;
      ctx.setLineDash([4 / z, 4 / z]);
      ctx.strokeStyle = 'rgba(0,0,0,.9)';
      ctx.lineDashOffset = -antsPhase / z;
      ctx.stroke(path);
      ctx.strokeStyle = 'rgba(255,255,255,.95)';
      ctx.lineDashOffset = (-antsPhase + 4) / z;
      ctx.stroke(path);
      ctx.restore();
    },

    /** 文档尺寸变化 / 打开工程后调用：选区失效 */
    resetForDocChange() { this.deselect(true); },

    init() {
      const shape = document.getElementById('selShape');
      if (shape) {
        shape.addEventListener('change', () => { PL.selection.shapeKind = shape.value; });
      }
      const wire = (id, fn) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', fn);
      };
      wire('btnSelAll', () => PL.selection.selectAll());
      wire('btnSelInvert', () => PL.selection.invert());
      wire('btnSelNone', () => PL.selection.deselect());
      setInterval(antsTick, 90);
    },
  };
})();
