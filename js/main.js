/**
 * main.js —— 应用入口：文档管理、图层操作、导入导出、快捷键
 */
(function () {
  'use strict';

  const S = PL.state;

  let nudgeTimer = 0; // 方向键微调的防抖提交

  /** 对图层像素与蒙版应用同一个 2D 变换（绕画布中心；文字图层先固化） */
  function transformLayerPixels(l, setupTransform) {
    const base = l.clonePixels();
    const mb = l.mask ? l.cloneMask() : null;
    PL.bakeIfText(l); // 变换后文字数据与像素不再对齐，固化
    const apply = (ctx, src) => {
      const cx = l.width / 2, cy = l.height / 2;
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, l.width, l.height);
      setupTransform(ctx, cx, cy);
      // 补偿平移：使 setupTransform 中的 rotate/scale 以 (cx,cy) 为中心。
      // 若缺少这一步，rotate 的有效中心会偏移到 (I-R)⁻¹·t（实测曾绕错中心旋转）。
      ctx.translate(-cx, -cy);
      ctx.drawImage(src, 0, 0);
      ctx.restore();
    };
    apply(l.ctx, base);
    l.markDirty();
    if (mb) {
      apply(l.maskCtx, mb);
      l.markMaskDirty();
    }
  }

  /* ================= 图层操作 ================= */

  PL.actions = {
    newDocument,
    resizeDocument,

    /** 图层旋转（角度制，绕画布中心；蒙版同步，文字固化） */
    rotateLayer(deg) {
      const l = S.stack.getById(S.activeId);
      if (!l || !deg) return;
      const rad = deg * Math.PI / 180;
      transformLayerPixels(l, (ctx, cx, cy) => {
        ctx.translate(cx, cy);
        ctx.rotate(rad);
      });
      PL.history.commit('旋转图层 ' + deg + '°');
      PL.refreshAll();
    },

    /** 图层翻转：axis = 'h' 水平 / 'v' 垂直（蒙版同步，文字固化） */
    flipLayer(axis) {
      const l = S.stack.getById(S.activeId);
      if (!l) return;
      transformLayerPixels(l, (ctx, cx, cy) => {
        ctx.translate(cx, cy);
        ctx.scale(axis === 'h' ? -1 : 1, axis === 'v' ? -1 : 1);
      });
      PL.history.commit(axis === 'h' ? '水平翻转图层' : '垂直翻转图层');
      PL.refreshAll();
    },

    /** 方向键微调：像素级搬移（蒙版与文字坐标同步），连续按键防抖合并为一次历史 */
    nudgeLayer(dx, dy) {
      const l = S.stack.getById(S.activeId);
      if (!l || (!dx && !dy)) return;
      const base = l.clonePixels();
      const mb = l.mask ? l.cloneMask() : null;
      const c = l.ctx;
      c.save();
      c.globalAlpha = 1;
      c.globalCompositeOperation = 'source-over';
      c.clearRect(0, 0, l.width, l.height);
      c.drawImage(base, dx, dy);
      c.restore();
      l.markDirty();
      if (mb) {
        const mc = l.maskCtx;
        mc.save();
        mc.globalAlpha = 1;
        mc.globalCompositeOperation = 'source-over';
        mc.clearRect(0, 0, l.width, l.height);
        mc.drawImage(mb, dx, dy);
        mc.restore();
        l.markMaskDirty();
      }
      if (l.text) { // 文字图层保持可编辑：坐标同步
        l.text.x += dx;
        l.text.y += dy;
        if (l._textBox) { l._textBox.x += dx; l._textBox.y += dy; }
      }
      PL.render();
      clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => {
        PL.history.commit('微调图层位置');
        PL.refreshAll();
      }, 400);
    },

    /** 添加/删除图层蒙版；apply=true 时为「应用蒙版到像素」 */
    addMask(apply) {
      const l = S.stack.getById(S.activeId);
      if (!l) return;
      if (apply && l.mask) return PL.actions.applyMask();
      if (l.mask) {
        l.mask = null;
        l.maskCtx = null;
        l.maskEnabled = true;
        if (S.maskEditId === l.id) S.maskEditId = null;
        PL.history.commit('删除图层蒙版');
      } else {
        l.initMask('#ffffff');
        S.maskEditId = l.id; // 添加后直接进入蒙版编辑，便于立刻涂黑隐藏
        PL.history.commit('添加图层蒙版');
      }
      PL.refreshAll();
    },

    /** 停用/启用蒙版（保留蒙版内容，只停用其作用） */
    toggleMaskEnabled() {
      const l = S.stack.getById(S.activeId);
      if (!l || !l.mask) return;
      l.maskEnabled = l.maskEnabled === false;
      l.markMaskDirty(); // 刷新显示缓存键
      PL.history.commit(l.maskEnabled ? '启用蒙版' : '停用蒙版');
      PL.refreshAll();
    },

    /** 把蒙版效果固化进图层像素，然后移除蒙版 */
    applyMask() {
      const l = S.stack.getById(S.activeId);
      if (!l || !l.mask) return;
      const baked = PL.compositor.maskedPixels(l); // 只应用蒙版，不含曲线
      l.ctx.clearRect(0, 0, l.width, l.height);
      l.ctx.drawImage(baked, 0, 0);
      l.mask = null;
      l.maskCtx = null;
      l.maskEnabled = true;
      if (S.maskEditId === l.id) S.maskEditId = null;
      l.markDirty();
      PL.history.commit('应用图层蒙版');
      PL.refreshAll();
    },

    addLayer() {
      const l = new PL.Layer('图层 ' + (++S.layerSeq), S.doc.width, S.doc.height);
      S.stack.add(l);
      S.activeId = l.id;
      PL.history.commit('新建图层');
      PL.refreshAll();
    },

    duplicateLayer() {
      const src = S.stack.getById(S.activeId);
      if (!src) return;
      const l = new PL.Layer(src.name + ' 副本', src.width, src.height);
      l.ctx.drawImage(src.canvas, 0, 0);
      l.markDirty();
      l.visible = src.visible;
      l.opacity = src.opacity;
      l.blendMode = src.blendMode;
      if (src.curves) l.curves = JSON.parse(JSON.stringify(src.curves)); // 一并复制曲线
      if (src.text) { // 文字层复制后仍是可编辑的文字层
        l.text = { ...src.text };
        l._textBox = src._textBox ? { ...src._textBox } : null;
      }
      if (src.mask) { // 蒙版一并复制
        l.initMask();
        l.maskCtx.drawImage(src.mask, 0, 0);
        l.maskEnabled = src.maskEnabled !== false;
      }
      S.stack.add(l, src.id); // 插到原图层之上
      S.activeId = l.id;
      PL.history.commit('复制图层');
      PL.refreshAll();
    },

    deleteLayer() {
      const l = S.stack.getById(S.activeId);
      if (!l) return;
      S.stack.remove(l.id);
      const top = S.stack.top;
      S.activeId = top ? top.id : null;
      PL.history.commit('删除图层');
      PL.refreshAll();
    },

    /** 裁剪画布到给定矩形（内容平移到原点，不缩放） */
    cropTo(rect) {
      const x = Math.max(0, Math.round(rect.x));
      const y = Math.max(0, Math.round(rect.y));
      const w = Math.max(1, Math.min(S.doc.width - x, Math.round(rect.w)));
      const h = Math.max(1, Math.min(S.doc.height - y, Math.round(rect.h)));
      if (!w || !h) return;
      if (PL.tools && PL.tools.onDocReset) PL.tools.onDocReset();
      resizeDocument(w, h, 'keep', false, -x, -y, '裁剪画布');
    },

    /** dir: +1 上移 / -1 下移 */
    moveLayer(dir) {
      const l = S.stack.getById(S.activeId);
      if (!l) return;
      if (S.stack.move(l.id, dir)) {
        PL.history.commit(dir > 0 ? '图层上移' : '图层下移');
        PL.refreshAll();
      }
    },

    mergeDown() {
      const i = S.stack.indexOfId(S.activeId);
      if (i <= 0) return; // 已是最底层
      const top = S.stack.layers[i];
      const below = S.stack.layers[i - 1];
      PL.bakeIfText(below); // 合并会向下层写入像素，下层文字需固化
      const c = below.ctx;
      c.save();
      c.globalAlpha = top.opacity;
      c.globalCompositeOperation = top.blendMode;
      // 用「显示源」（像素→曲线→蒙版）合并：顶层的曲线与蒙版效果一并带入
      if (top.visible) c.drawImage(PL.compositor.displayCanvas(top), 0, 0);
      c.restore();
      below.markDirty();
      S.stack.remove(top.id);
      S.activeId = below.id;
      PL.history.commit('向下合并');
      PL.refreshAll();
    },
  };

  /* ================= 文档管理 ================= */

  function newDocument(width, height, bg, label) {
    S.doc.width = width;
    S.doc.height = height;
    S.stack = new PL.LayerStack();
    // 透明背景的初始层即「图层 1」，此后新建从 2 起算；否则从 1 起算
    S.layerSeq = bg == null ? 1 : 0;
    const l = new PL.Layer(bg == null ? '图层 1' : '背景', width, height,
      bg == null ? {} : { fill: bg });
    S.stack.add(l);
    S.activeId = l.id;
    S.previewFilter = '';
    S.previewLayerId = null;
    S.pristine = true;   // 新建文档属于「未编辑」状态：首张导入的图片可自适应画布尺寸
    PL.compositor.resizeCanvas();
    PL.compositor.fit();
    if (PL.tools && PL.tools.onDocReset) PL.tools.onDocReset(); // 丢弃变换会话/裁剪框
    if (PL.selection) PL.selection.resetForDocChange(); // 文档已换，选区失效
    PL.history.reset(label || '新建文档');
    PL.adjust.reset(false);
    PL.refreshAll();
  }

  /**
   * 修改画布尺寸：所有图层按新尺寸重建（可等比缩放内容并居中）。
   * bg: 'keep' 保持 / 颜色值 / 'transparent'
   * offX/offY：内容放置偏移（裁剪用；缺省 = 居中）
   */
  function resizeDocument(width, height, bg, scaleContent, offX, offY, label) {
    const old = S.doc;
    const s = scaleContent ? Math.min(width / old.width, height / old.height) : 1;
    const dx = offX != null ? offX : (width - old.width * s) / 2;
    const dy = offY != null ? offY : (height - old.height * s) / 2;
    const activeIdx = S.stack.indexOfId(S.activeId); // 记录当前层在栈中的位置（重建后 id 会变）

    const stack = new PL.LayerStack();
    S.stack.layers.forEach(l => {
      const nl = new PL.Layer(l.name, width, height);
      nl.visible = l.visible;
      nl.opacity = l.opacity;
      nl.blendMode = l.blendMode;
      nl.ctx.drawImage(l.canvas, dx, dy, old.width * s, old.height * s);
      nl.markDirty();
      if (l.text) {
        nl.text = { ...l.text, x: l.text.x * s + dx, y: l.text.y * s + dy, fontSize: l.text.fontSize * s };
        nl._textBox = null;
      }
      if (l.curves) nl.curves = JSON.parse(JSON.stringify(l.curves)); // 保留曲线设置
      if (l.mask) { // 蒙版随内容一起缩放
        nl.initMask();
        nl.maskCtx.drawImage(l.mask, dx, dy, old.width * s, old.height * s);
        nl.maskEnabled = l.maskEnabled !== false;
      }
      stack.layers.push(nl);
    });
    // 背景色：作为最底层新建一个背景层
    if (bg && bg !== 'keep') {
      const bgLayer = new PL.Layer('背景', width, height, bg === 'transparent' ? {} : { fill: bg });
      bgLayer.markDirty();
      stack.layers.unshift(bgLayer);
    }
    S.doc.width = width;
    S.doc.height = height;
    S.stack = stack;
    // 保持选中原来的那一层（按位置对应，而非按 id —— 重建后 id 已改变）
    const kept = activeIdx >= 0 ? stack.layers[activeIdx + (bg && bg !== 'keep' ? 1 : 0)] : null;
    S.activeId = kept ? kept.id : (stack.top ? stack.top.id : null);
    PL.compositor.resizeCanvas();
    PL.compositor.fit();
    if (PL.tools && PL.tools.onDocReset) PL.tools.onDocReset(); // 丢弃变换会话/裁剪框
    if (PL.selection) PL.selection.resetForDocChange(); // 画布尺寸已变，选区失效
    PL.history.commit(label || '调整文档尺寸');
    PL.refreshAll();
  }

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve({ img, name: file.name }); };
      img.onerror = reject;
      img.src = url;
    });
  }

  /**
   * 导入图片为图层。
   * 若文档尚未编辑过（pristine），用第一张图片的尺寸作为画布尺寸（上限 1800px）。
   */
  async function importFiles(fileList) {
    const all = [...fileList];
    // 工程文件优先：打开 .lpaint 会整体替换当前文档
    const proj = all.find(f => /\.lpaint$/i.test(f.name) || /\.json$/i.test(f.name));
    if (proj) {
      await PL.project.openFile(proj);
      return;
    }
    const files = all.filter(f => f.type.startsWith('image/'));
    if (!files.length) return;

    const loaded = [];
    for (const f of files) {
      try { loaded.push(await loadImageFile(f)); }
      catch (e) { console.warn('图片读取失败：', f.name); }
    }
    if (!loaded.length) return;

    if (S.pristine) {
      const first = loaded[0].img;
      const cap = 1800;
      const sc = Math.min(1, cap / Math.max(first.width, first.height));
      newDocument(
        Math.max(1, Math.round(first.width * sc)),
        Math.max(1, Math.round(first.height * sc)),
        null, '导入图片'
      );
    }

    loaded.forEach(({ img, name }) => {
      const base = name.replace(/\.[^.]+$/, '').slice(0, 24) || '图片';
      const l = PL.Layer.fromImage(base, img, S.doc.width, S.doc.height);
      S.stack.add(l);
      S.activeId = l.id;
    });
    PL.compositor.fit();
    PL.history.reset('导入图片');
    // 导入后文档已「编辑过」：必须在 history.reset 之后设置，
    // 否则下一次导入会误判为首次导入而重建文档、清空已有图层。
    S.pristine = false;
    PL.refreshAll();
  }

  /* ================= 工具切换 ================= */

  function setTool(tool) {
    if (PL.tools.commitXformIfSession) PL.tools.commitXformIfSession(); // 切工具前提交自由变换（PS 行为）
    if (PL.tools.commitTextIfEditing) PL.tools.commitTextIfEditing(); // 切工具前提交文字编辑
    S.tool = tool;
    document.querySelectorAll('#toolrail .tool').forEach(b =>
      b.classList.toggle('active', b.dataset.tool === tool));
    // 按工具显示对应选项（未标记 data-show 的常驻显示）
    document.querySelectorAll('#optionsbar .opt').forEach(o => {
      const list = o.dataset.show;
      const show = list === undefined ? true : list.split(/\s+/).includes(tool);
      o.classList.toggle('hidden', !show);
    });
    const stage = PL.compositor.stage();
    stage.style.cursor = PL.state.spacePan ? 'grab' : PL.cursorFor(tool);
    PL.compositor.clearOverlay();
    if (PL.tools.activate) PL.tools.activate(tool);
    PL.updateMaskNotice();
  }
  PL.setTool = setTool; // 供其他模块调用（如双击文字自动切到文字工具）

  /* ================= 状态刷新 ================= */

  PL.refreshAll = function () {
    if (PL.adjust && PL.state.previewFilter) PL.adjust.onDocChanged();
    PL.compositor.render();
    if (PL.tools && PL.tools.onDocChanged) PL.tools.onDocChanged();
    PL.layerpanel.render();
    if (PL.curves) PL.curves.refresh(); // 曲线面板跟随图层变化
    PL.updateStatus();
    PL.updateHistoryButtons();
    PL.updateMaskNotice();
  };

  /** 蒙版编辑态提示：处于蒙版编辑时在选项栏显示醒目提示 */
  PL.updateMaskNotice = function () {
    const el = document.getElementById('maskNotice');
    if (!el) return;
    const l = S.stack && S.stack.getById(S.activeId);
    const editing = !!(l && l.mask && S.maskEditId === l.id);
    el.classList.toggle('hidden', !editing);
  };

  PL.updateStatus = function () {
    document.getElementById('docInfo').textContent = `${S.doc.width} × ${S.doc.height} px`;
    document.getElementById('zoomLabel').textContent = Math.round(S.zoom * 100) + '%';
  };

  PL.updatePos = function (p) {
    document.getElementById('posInfo').textContent =
      p ? `${Math.floor(p.x)}, ${Math.floor(p.y)}` : '';
  };

  PL.updateHistoryButtons = function () {
    document.getElementById('btnUndo').disabled = !PL.history.canUndo();
    document.getElementById('btnRedo').disabled = !PL.history.canRedo();
    if (PL.historypanel && PL.historypanel.render) PL.historypanel.render(); // 历史面板跟随
  };

  /* ================= 快捷键 ================= */

  function isTyping(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' ||
      t.tagName === 'TEXTAREA' || t.isContentEditable);
  }

  function initKeyboard() {
    window.addEventListener('keydown', (e) => {
      // 弹框打开时只处理 Esc，避免误触发工具快捷键
      const adjCurOpen = PL.adjCur ? PL.adjCur.isOpen() : false;
      if (adjCurOpen || (PL.modal && PL.modal.isOpen())) {
        if (e.key === 'Escape') {
          if (adjCurOpen) PL.adjCur.close();
          else if (PL.modal) PL.modal.cancel();
        }
        return;
      }
      if (isTyping(e)) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();

      // Esc 优先级：自由变换会话 → 裁剪框 → 选区（框选/平移拖拽可中断）
      if (e.key === 'Escape') {
        if (PL.tools.sessionActive) { PL.tools.cancelXformIfSession(); return; }
        if (PL.tools.cropPending && S.tool === 'crop') { PL.tools.cancelCrop(); return; }
        if (!PL.tools.drawing || PL.tools.marqueeDragging) {
          if (PL.selection.isActive()) PL.selection.deselect(); // 内部会终止选区拖拽
          else PL.tools.cancelMarqueeDrag();
          return;
        }
        return;
      }

      // Enter：提交自由变换 / 应用裁剪
      if (e.key === 'Enter') {
        if (PL.tools.sessionActive) { PL.tools.commitXformIfSession(); return; }
        if (PL.tools.cropPending && S.tool === 'crop') { PL.tools.applyCrop(); return; }
      }

      // 自由变换会话 / 手势进行中屏蔽其余全部快捷键：
      // 撤销/复制会重建图层数据，破坏进行中的操作（工具状态持有旧图层引用）
      if (PL.tools.drawing || PL.tools.sessionActive) return;

      if (mod && k === 'z') {
        e.preventDefault();
        e.shiftKey ? PL.history.redo() : PL.history.undo();
        return;
      }
      if (mod && k === 'y') { e.preventDefault(); PL.history.redo(); return; }
      if (mod && k === 's') { e.preventDefault(); PL.project.saveFile(); return; }
      if (mod && k === 'd') { e.preventDefault(); PL.actions.duplicateLayer(); return; }
      if (mod && k === 'j') { e.preventDefault(); PL.actions.duplicateLayer(); return; } // PS: Ctrl+J 复制图层
      if (mod && e.shiftKey && k === 't') { e.preventDefault(); PL.tools.beginXformSession(); return; } // 自由变换
      if (mod && k === 't') { e.preventDefault(); PL.tools.beginXformSession(); return; } // 浏览器可能保留 Ctrl+T，尽力而为
      if (mod && k === 'a') { e.preventDefault(); PL.selection.selectAll(); return; }
      if (mod && e.shiftKey && k === 'i') { e.preventDefault(); PL.selection.invert(); return; }
      if (mod && (e.key === 'Delete' || e.key === 'Backspace')) {
        // Ctrl+Delete = 用背景色填充选区/图层（PS 惯例）
        e.preventDefault();
        PL.tools.fillWithColor(S.toolOptions.bgColor);
        return;
      }
      if (mod) return;

      // 方向键微调当前图层（Shift = 10px；连续按键防抖合并为一次历史）
      const NUDGE = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      if (NUDGE[e.key]) {
        e.preventDefault();
        const [dx, dy] = NUDGE[e.key];
        PL.actions.nudgeLayer(e.shiftKey ? dx * 10 : dx, e.shiftKey ? dy * 10 : dy);
        return;
      }

      const map = {
        b: 'brush', e: 'eraser', m: 'move', g: 'fill',
        r: 'rect', o: 'ellipse', t: 'text', i: 'picker', s: 'scale', h: 'pan',
        u: 'marquee', l: 'lasso', w: 'wand', c: 'crop',
      };
      if (map[k]) { setTool(map[k]); return; }

      // X / D：交换、重置前/背景色（PS 惯例）
      if (k === 'x' || k === 'd') {
        const o = S.toolOptions;
        if (k === 'x') {
          const t = o.color;
          o.color = o.bgColor;
          o.bgColor = t;
        } else {
          o.color = '#000000';
          o.bgColor = '#ffffff';
        }
        if (PL.dialogs && PL.dialogs.syncToolOptionsUI) PL.dialogs.syncToolOptionsUI();
        return;
      }

      // 数字键：设置当前图层不透明度（1-9 = 10%-90%，0 = 100%，PS 惯例）
      if (/^[0-9]$/.test(e.key)) {
        const lay = S.stack.getById(S.activeId);
        if (lay) {
          lay.opacity = e.key === '0' ? 1 : Number(e.key) / 10;
          PL.history.commit('图层不透明度');
          PL.refreshAll();
        }
        return;
      }

      // Tab：隐藏/显示面板（PS 惯例）
      if (e.key === 'Tab') {
        e.preventDefault();
        document.getElementById('sidepanel').classList.toggle('hidden');
        document.getElementById('optionsbar').classList.toggle('hidden');
        return;
      }

      if (e.key === '[' || e.key === ']') {
        const el = document.getElementById('brushSize');
        el.value = Math.max(1, Math.min(300, +el.value + (e.key === ']' ? 4 : -4)));
        el.dispatchEvent(new Event('input'));
        return;
      }

      // \ 在图层像素 / 蒙版之间切换编辑目标（当前图层有蒙版时）
      if (e.key === '\\') {
        const l = S.stack.getById(S.activeId);
        if (l && l.mask) {
          S.maskEditId = S.maskEditId === l.id ? null : l.id;
          PL.layerpanel.render();
          PL.updateMaskNotice();
        }
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        const l = S.stack.getById(S.activeId);
        if (!l) return;
        e.preventDefault();
        if (e.altKey) {
          // Alt+Delete = 用前景色填充选区/图层（PS 惯例）
          PL.tools.fillWithColor(S.toolOptions.color);
          return;
        }
        if (l.mask && S.maskEditId === l.id) {
          // 蒙版编辑态：清空蒙版 = 全部显示（填白）
          l.maskCtx.fillStyle = '#ffffff';
          l.maskCtx.fillRect(0, 0, l.width, l.height);
          l.markMaskDirty();
          PL.history.commit('清空蒙版');
        } else if (PL.selection.isActive()) {
          // 有选区：只清除选区内的内容
          PL.bakeIfText(l);
          l.ctx.save();
          l.ctx.globalCompositeOperation = 'destination-out';
          l.ctx.drawImage(PL.selection.canvas(), 0, 0);
          l.ctx.restore();
          l.markDirty();
          PL.history.commit('清除选区内容');
        } else {
          PL.bakeIfText(l); // 清空像素后文字数据与像素不再对应，需固化
          l.ctx.clearRect(0, 0, l.width, l.height);
          l.markDirty();
          PL.history.commit('清空图层');
        }
        PL.refreshAll();
      }
    });

    // 空格 + 拖动 = 临时平移画布（任意工具下）
    const toolCursor = () => PL.cursorFor(S.tool);
    const setSpacePan = (on) => {
      S.spacePan = on;
      if (!PL.tools.drawing) PL.compositor.stage().style.cursor = on ? 'grab' : toolCursor();
    };
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (isTyping(e)) return;
      if ((PL.modal && PL.modal.isOpen()) || (PL.adjCur && PL.adjCur.isOpen())) return;
      if (PL.tools.drawing) return; // 正在绘制 / 变换时不平移
      if (!S.spacePan) setSpacePan(true);
      e.preventDefault(); // 阻止空格滚动页面 / 触发聚焦的按钮
    });
    window.addEventListener('keyup', (e) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (S.spacePan) setSpacePan(false);
    });
    window.addEventListener('blur', () => { if (S.spacePan) setSpacePan(false); });
  }

  /* ================= 各模块初始化 ================= */

  function initTopbar() {
    document.getElementById('btnOpen').addEventListener('click', () =>
      document.getElementById('fileInput').click());
    document.getElementById('fileInput').addEventListener('change', (e) => {
      importFiles(e.target.files);
      e.target.value = '';
    });
    document.getElementById('btnSaveProject').addEventListener('click', () =>
      PL.project.saveFile());
    document.getElementById('btnUndo').addEventListener('click', () => PL.history.undo());
    document.getElementById('btnRedo').addEventListener('click', () => PL.history.redo());
    document.getElementById('btnExportPng').addEventListener('click', () =>
      PL.dialogs.openExport('png'));
    document.getElementById('btnExportJpg').addEventListener('click', () =>
      PL.dialogs.openExport('jpeg'));
    document.querySelectorAll('#toolrail .tool').forEach(b =>
      b.addEventListener('click', () => setTool(b.dataset.tool)));
  }

  function initModal() {
    // 调整 / 曲线 弹框：开关、标签切换，并在打开时屏蔽全局快捷键
    const modal = document.getElementById('adjCurModal');
    const tabAdjust = document.getElementById('tabAdjust');
    const tabCurve = document.getElementById('tabCurve');
    const adjustSection = document.getElementById('adjustpanel');
    const curveSection = document.getElementById('curvepanel');

    const setTab = (which) => {
      const isAdj = which === 'adjust';
      tabAdjust.classList.toggle('active', isAdj);
      tabCurve.classList.toggle('active', !isAdj);
      adjustSection.classList.toggle('hidden', !isAdj);
      curveSection.classList.toggle('hidden', isAdj);
      // 直方图只在曲线页签可见时统计，避免每次提交都读回整幅像素
      if (PL.curves && PL.curves.setVisible) PL.curves.setVisible(!isAdj && !modal.classList.contains('hidden'));
    };
    const open = (tab) => {
      modal.classList.remove('hidden');
      setTab(tab);
      if (tab === 'curve') PL.curves.refresh(); // 曲线画布需可见后再绘（尺寸取 clientWidth）
    };
    const close = () => {
      modal.classList.add('hidden');
      if (PL.curves && PL.curves.setVisible) PL.curves.setVisible(false);
    };

    document.getElementById('btnOpenAdjust').addEventListener('click', () => open('adjust'));
    document.getElementById('btnOpenCurve').addEventListener('click', () => open('curve'));
    tabAdjust.addEventListener('click', () => setTab('adjust'));
    tabCurve.addEventListener('click', () => setTab('curve'));
    document.getElementById('btnCloseAdjCur').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    modal.addEventListener('keydown', (e) => {
      e.stopPropagation(); // 弹框内按键不回传给全局快捷键
      if (e.key === 'Escape') close();
    });
    // 对外暴露统一接口（避免在 window 上散落全局函数）
    PL.adjCur = {
      isOpen: () => !modal.classList.contains('hidden'),
      open,
      close,
    };
  }

  function initOptions() {
    const o = S.toolOptions;
    const bind = (id, key, valId, fmt) => {
      const el = document.getElementById(id);
      const val = document.getElementById(valId);
      el.addEventListener('input', () => {
        const div = (key === 'hardness' || key === 'opacity') ? 100 : 1;
        o[key] = +el.value / div;
        val.textContent = fmt ? fmt(el.value) : el.value;
      });
    };
    bind('brushSize', 'size', 'brushSizeVal');
    bind('brushHardness', 'hardness', 'brushHardnessVal', v => v + '%');
    bind('toolOpacity', 'opacity', 'toolOpacityVal', v => v + '%');
    bind('fillTolerance', 'tolerance', 'fillToleranceVal');
    document.getElementById('brushColor').addEventListener('input', (e) => { o.color = e.target.value; });
    document.getElementById('bgColor').addEventListener('input', (e) => { o.bgColor = e.target.value; });
    document.getElementById('btnSwapColors').addEventListener('click', () => {
      const t = o.color;
      o.color = o.bgColor;
      o.bgColor = t;
      if (PL.dialogs && PL.dialogs.syncToolOptionsUI) PL.dialogs.syncToolOptionsUI();
    });
    document.getElementById('btnResetColors').addEventListener('click', () => {
      o.color = '#000000';
      o.bgColor = '#ffffff';
      if (PL.dialogs && PL.dialogs.syncToolOptionsUI) PL.dialogs.syncToolOptionsUI();
    });
    document.getElementById('wandContiguous').addEventListener('change', (e) => {
      S.wandContiguous = e.target.checked;
    });
    document.getElementById('shapeMode').addEventListener('change', (e) => { o.shapeMode = e.target.value; });
    document.getElementById('strokeWidth').addEventListener('input', (e) => { o.strokeWidth = +e.target.value; });
    document.getElementById('fontSize').addEventListener('input', (e) => { o.fontSize = Math.max(8, +e.target.value || 48); });
    // 缩放工具：数值缩放 / 适应画布
    [['xf50', 0.5], ['xf75', 0.75], ['xf125', 1.25], ['xf200', 2]].forEach(([id, f]) =>
      document.getElementById(id).addEventListener('click', () => PL.tools.scaleContent(f)));
    document.getElementById('xfFit').addEventListener('click', () => PL.tools.fitContent());

    // 文字编辑中：改字号/颜色/不透明度实时同步到画布编辑框
    ['fontSize', 'brushColor', 'toolOpacity'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', () => {
        if (PL.tools && PL.tools.onTextStyleChanged) PL.tools.onTextStyleChanged();
      });
    });
  }

  function initZoom() {
    document.getElementById('zoomIn').addEventListener('click', () => PL.compositor.zoomIn());
    document.getElementById('zoomOut').addEventListener('click', () => PL.compositor.zoomOut());
    document.getElementById('zoomFit').addEventListener('click', () => PL.compositor.fit());
    document.getElementById('zoom100').addEventListener('click', () => PL.compositor.setZoom(1));
    // 滚轮缩放：仅 Ctrl/⌘ + 滚轮触发；目标值累加 + rAF 指数缓动在 compositor 内部完成
    //（直接缩放会自动停掉进行中的动画，避免旧动画把缩放拽回去）
    const area = PL.compositor.area();
    area.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;         // 直接滚轮不缩放，仅 Ctrl/⌘ + 滚轮
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY; // 行→像素
      // 每事件按滚动量连续缩放，系数小于固定步进，滚得慢一点更丝滑
      PL.compositor.wheelZoom(Math.exp(-delta * 0.0008), e.clientX, e.clientY);
    }, { passive: false });
  }

  function initDnD() {
    // 拖拽图片文件到画布 → 作为图层导入
    const area = PL.compositor.area();
    area.addEventListener('dragover', (e) => { e.preventDefault(); area.classList.add('dragging'); });
    area.addEventListener('dragleave', () => area.classList.remove('dragging'));
    area.addEventListener('drop', (e) => {
      e.preventDefault();
      area.classList.remove('dragging');
      if (e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
    });
    // 防止误拖拽时浏览器直接打开图片
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => e.preventDefault());
  }

  function init() {
    PL.compositor.init();
    PL.tools.init();
    PL.layerpanel.init();
    PL.historypanel.init();
    PL.adjust.init();
    PL.curves.init();
    PL.selection.init();
    PL.dialogs.init();

    initTopbar();
    initModal();
    initOptions();
    initZoom();
    initDnD();
    initKeyboard();

    // 初始文档：1000×660 白底
    newDocument(1000, 660, '#ffffff', '新建文档');
    // 检测未保存的自动草稿（IndexedDB），询问是否恢复
    PL.project.checkDraftOnStartup();
    setTool('brush');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
