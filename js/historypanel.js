/**
 * historypanel.js —— 历史记录面板（PS 风格）
 *
 * 列出 history.entries 的步骤标签；点击任意条目跳转到该状态
 * （restoreAt 支持前跳 = 多步重做）。当前步骤高亮，未来步骤半透明。
 *
 * 滚动策略：新增步骤 → 滚到最新；撤销/跳转 → 当前条目滚入视口（nearest）；
 * 其余刷新保持用户当前的滚动位置（否则每次操作都会被拽回底部，无法翻看旧步骤）。
 */
(function () {
  'use strict';

  let listEl = null;
  let lastLen = -1;   // 上次渲染的条目数
  let lastIndex = -1; // 上次渲染的当前步骤索引
  let newStepPending = false; // commit/reset 标记：本轮渲染源自新步骤（滚到最新）

  PL.historypanel = {
    init() {
      listEl = document.getElementById('historylist');
    },

    /** 由 history.commit/reset 调用：本轮渲染源自新步骤 */
    noteNewStep() { newStepPending = true; },

    render() {
      if (!listEl) return;
      const H = PL.history;
      const indexChanged = H.index !== lastIndex;
      const keepTop = listEl.scrollTop; // innerHTML 重建会把 scrollTop 归零，先记下

      listEl.innerHTML = '';
      H.entries.forEach((en, i) => {
        const row = document.createElement('div');
        row.className = 'hrow' + (i === H.index ? ' active' : '') + (i > H.index ? ' future' : '');
        row.textContent = en.label || ('步骤 ' + (i + 1));
        row.title = '点击跳转到此步骤';
        row.addEventListener('click', () => {
          if (i !== PL.history.index) PL.history.restoreAt(i);
        });
        listEl.appendChild(row);
      });

      // 注意：历史满 20 条后新提交不增加条数（最旧被逐出），不能只用条数变化判断
      if (newStepPending || lastLen === -1) {
        listEl.scrollTop = listEl.scrollHeight;          // 新步骤 / 首次渲染：看最新
        newStepPending = false;
      } else if (indexChanged) {
        const cur = listEl.children[H.index];            // 跳转 / 撤销重做：当前条目进入视口
        if (cur) {
          if (cur.offsetTop < listEl.scrollTop) {
            listEl.scrollTop = cur.offsetTop;
          } else if (cur.offsetTop + cur.offsetHeight > listEl.scrollTop + listEl.clientHeight) {
            listEl.scrollTop = cur.offsetTop + cur.offsetHeight - listEl.clientHeight;
          }
        }
      } else {
        listEl.scrollTop = Math.min(keepTop, Math.max(0, listEl.scrollHeight - listEl.clientHeight));
      }
      lastLen = H.entries.length;
      lastIndex = H.index;
    },
  };
})();
