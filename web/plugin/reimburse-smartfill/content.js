/*
 * 报销智填 v1.0 · 本地 OCR + 透明规则 + 报销系统自动填表
 * 不连接外部 AI，不上传图片；只有用户点“填入/提交”时，材料才进入站点原有提交流程。
 */
(function () {
  'use strict';
  if (window.__cySmartFillLoaded) return;
  window.__cySmartFillLoaded = true;
  var Core = window.CySmartFillCore;
  var Ingest = window.CySmartFillIngest;
  if (!Core || !Ingest) return;

  var IMG_EXT = /^(png|jpe?g|webp|bmp|gif|avif)$/i;
  var TEXT_EXT = /^(txt|md|markdown|csv|json|html?|xml|log)$/i;
  var delay = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var nextFrame = function () { return new Promise(function (r) { requestAnimationFrame(function () { r(); }); }); };
  var runtime = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome.runtime : null;
  var asset = function (p) { return runtime ? runtime.getURL(p) : p; };
  var fmtMoney = function (n) { return '¥' + Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };

  var state = {
    open: false, busy: false, filling: false, submitted: false,
    results: [], seq: 0, worker: null, workerPromise: null, workerVariant: '',
    onLog: null, ocrFailed: false, lastBatchNotice: null, reviewConfirmed: false, autoOptIn: true
  };
  var host, shadow;
  var POSITION_KEY = 'cySmartFill:position:v1';
  var POSITION_MARGIN = 8;
  var DRAG_THRESHOLD = 5;
  var position = { anchor: null };
  var drag = null;
  var suppressFabClickUntil = 0;
  var positionFrame = 0;
  var positionObserver = null;

  function init() {
    if (!document.getElementById('page-submit')) return;
    host = document.createElement('div');
    host.id = 'cy-smartfill-host';
    shadow = host.attachShadow({ mode: 'open' });
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = asset('panel.css');
    shadow.appendChild(link);
    var root = document.createElement('div');
    root.className = 'sf-root';
    root.innerHTML = [
      '<button class="sf-fab" id="sfFab" type="button" aria-label="打开报销智填助手" aria-expanded="false" aria-controls="sfPanel" title="点击打开；按住拖动可移动位置">',
      '  <span class="sf-fab-ico">智</span><span>智填<small>SMART FILL</small></span>',
      '</button>',
      '<section class="sf-panel" id="sfPanel" role="dialog" aria-label="报销智填助手" hidden>',
      '  <header class="sf-head" title="按住可拖动面板位置">',
      '    <div class="sf-mark" aria-hidden="true">智</div>',
      '    <div class="sf-heading"><h2>报销智填助手</h2><p>LOCAL OCR · SMART FILL</p></div>',
      '    <span class="sf-local-pill">本机识别</span>',
      '    <button class="sf-icon-btn" id="sfClose" type="button" aria-label="收起智填助手" title="收起">×</button>',
      '  </header>',
      '  <div class="sf-scroll" id="sfScroll">',
      '    <p class="sf-privacy">',
      '      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3 5 6v5c0 4.6 2.9 8 7 10 4.1-2 7-5.4 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/></svg>',
      '      <span><b>图片只在本机浏览器里识别</b>，不接外部 AI、不发送给任何第三方。点“填入/提交”时，材料才按系统原有流程保存。</span>',
      '    </p>',
      '    <div class="sf-pick" id="sfPick" role="button" tabindex="0" aria-label="选择票据、文件夹或 ZIP 压缩包，也可拖到这里">',
      '      <span class="sf-pick-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg></span>',
      '      <span style="min-width:0"><strong>选择票据 / 文件夹，或拖入 ZIP</strong><small>逐份识别包内文件；RAR / 7Z 请先解压</small></span>',
      '      <span class="sf-pick-go">选材料</span>',
      '      <input id="sfFiles" type="file" multiple hidden accept="image/*,.txt,.md,.markdown,.csv,.json,.html,.htm,.xml,.log,.pdf,.ofd,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip">',
      '    </div>',
      '    <div class="sf-ingest-tools">',
      '      <button class="sf-dir-btn" id="sfPickDir" type="button">选择整个文件夹</button>',
      '      <span>文件夹 / ZIP 会拆开，<b>每一份文件单独识别归类</b></span>',
      '      <input id="sfDir" type="file" webkitdirectory multiple hidden>',
      '    </div>',
      '    <div class="sf-progress" id="sfProgress" role="status" aria-live="polite" hidden>',
      '      <div class="sf-progress-line"><span id="sfProgressText">准备识别…</span><b id="sfProgressPct">0%</b></div>',
      '      <div class="sf-track"><i id="sfProgressBar"></i></div>',
      '    </div>',
      '    <div class="sf-notice" id="sfNotice" role="status" aria-live="polite" hidden></div>',
      '    <div class="sf-results" id="sfResults" hidden></div>',
      '  </div>',
      '  <footer class="sf-foot">',
      '    <label class="sf-auto" id="sfAutoLabel"><input type="checkbox" id="sfAutoSubmit" checked><span><strong>填入后自动提交</strong><small id="sfAutoHint">取消勾选 = 只填入表单，由你核对后手动点“提交报销单”。提交前请先完成身份登记。</small></span></label>',
      '    <div class="sf-actions">',
      '      <button class="sf-btn ghost" id="sfClear" type="button">清空</button>',
      '      <button class="sf-btn primary" id="sfFill" type="button" disabled>填入并提交</button>',
      '    </div>',
      '    <small class="sf-small">识别是辅助，不会绕过系统校验；金额、分类与事由请提交前核对。</small>',
      '  </footer>',
      '</section>'
    ].join('');
    shadow.appendChild(root);
    document.documentElement.appendChild(host);
    position.anchor = loadSavedPosition();
    bindEvents();
    applyPosition();
    if (typeof ResizeObserver !== 'undefined') {
      positionObserver = new ResizeObserver(scheduleApplyPosition);
      positionObserver.observe(root);
    }
    window.addEventListener('resize', scheduleApplyPosition);
  }

  function $(sel) { return shadow ? shadow.querySelector(sel) : null; }
  function $$(sel) { return shadow ? Array.prototype.slice.call(shadow.querySelectorAll(sel)) : []; }

  function loadSavedPosition() {
    try {
      var raw = window.localStorage.getItem(POSITION_KEY);
      if (!raw) return null;
      var p = JSON.parse(raw);
      var x = Number(p && p.x), y = Number(p && p.y);
      if (!isFinite(x) || !isFinite(y)) return null;
      return { x: x, y: y };
    } catch (e) {
      return null;
    }
  }

  function savePosition() {
    if (!position.anchor) return;
    try {
      window.localStorage.setItem(POSITION_KEY, JSON.stringify({
        x: Math.round(position.anchor.x), y: Math.round(position.anchor.y)
      }));
    } catch (e) { /* 隐私模式或站点禁用存储时，仅在当前页面保持位置 */ }
  }

  function clampPosition(x, y, w, h) {
    var vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    var maxX = Math.max(POSITION_MARGIN, vw - w - POSITION_MARGIN);
    var maxY = Math.max(POSITION_MARGIN, vh - h - POSITION_MARGIN);
    return {
      x: Math.min(Math.max(x, POSITION_MARGIN), maxX),
      y: Math.min(Math.max(y, POSITION_MARGIN), maxY)
    };
  }

  function placeRoot(x, y) {
    var root = $('.sf-root');
    if (!root) return;
    root.style.left = Math.round(x) + 'px';
    root.style.top = Math.round(y) + 'px';
    root.style.right = 'auto';
    root.style.bottom = 'auto';
    root.classList.add('sf-positioned');
  }

  function applyPosition() {
    var root = $('.sf-root');
    if (!root) return;
    var rect = root.getBoundingClientRect();
    var x, y;
    if (position.anchor) {
      x = position.anchor.x;
      y = position.anchor.y;
    } else {
      var vw = window.innerWidth, insetX = vw <= 520 ? 10 : 22, insetY = vw <= 520 ? 12 : 22;
      x = vw - rect.width - insetX;
      y = window.innerHeight - rect.height - insetY;
    }
    var p = clampPosition(x, y, rect.width, rect.height);
    placeRoot(p.x, p.y);
  }

  function scheduleApplyPosition() {
    if (positionFrame || drag) return;
    positionFrame = requestAnimationFrame(function () {
      positionFrame = 0;
      if (!drag) applyPosition();
    });
  }

  function beginDrag(e, source, handle) {
    if (drag || e.button !== 0 || e.isPrimary === false) return;
    if (source === 'panel' && e.target && e.target.closest && e.target.closest('button')) return;
    var root = $('.sf-root');
    if (!root) return;
    var rect = root.getBoundingClientRect();
    var left = parseFloat(root.style.left), top = parseFloat(root.style.top);
    drag = {
      pointerId: e.pointerId, el: handle, source: source,
      startX: e.clientX, startY: e.clientY,
      originX: isFinite(left) ? left : rect.left,
      originY: isFinite(top) ? top : rect.top,
      width: rect.width, height: rect.height, moved: false
    };
    try { if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId); } catch (err) { /* 旧内核回退 */ }
  }

  function onDragMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    var dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD) return;
      drag.moved = true;
      var root = $('.sf-root');
      if (root) root.classList.add('sf-dragging');
    }
    if (e.cancelable) e.preventDefault();
    var p = clampPosition(drag.originX + dx, drag.originY + dy, drag.width, drag.height);
    position.anchor = { x: p.x, y: p.y };
    placeRoot(p.x, p.y);
  }

  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    var d = drag;
    drag = null;
    var root = $('.sf-root');
    if (root) root.classList.remove('sf-dragging');
    try {
      if (d.el.hasPointerCapture && d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
    } catch (err) { /* 忽略已释放的指针 */ }
    if (d.moved) {
      savePosition();
      if (d.source === 'fab') {
        suppressFabClickUntil = Date.now() + 350;
        setTimeout(function () { suppressFabClickUntil = 0; }, 400);
      }
    }
  }

  function setOpen(open) {
    state.open = !!open;
    var root = $('.sf-root');
    root.classList.toggle('open', state.open);
    $('#sfPanel').hidden = !state.open;
    $('#sfFab').setAttribute('aria-expanded', state.open ? 'true' : 'false');
    applyPosition();
    if (state.open) setTimeout(function () { var c = $('#sfClose'); if (c) c.focus({ preventScroll: true }); }, 30);
    else setTimeout(function () { var f = $('#sfFab'); if (f) f.focus({ preventScroll: true }); }, 10);
  }

  function bindEvents() {
    var fab = $('#sfFab'), head = $('#sfPanel .sf-head');
    fab.addEventListener('click', function (e) {
      if (Date.now() < suppressFabClickUntil) {
        e.preventDefault(); e.stopPropagation();
        return;
      }
      setOpen(true);
    });
    fab.addEventListener('pointerdown', function (e) { beginDrag(e, 'fab', fab); });
    head.addEventListener('pointerdown', function (e) { beginDrag(e, 'panel', head); });
    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    $('#sfClose').addEventListener('click', function () { if (!state.busy && !state.filling) setOpen(false); });
    $('#sfPick').addEventListener('click', function () { if (!state.busy && !state.filling) $('#sfFiles').click(); });
    $('#sfPick').addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && !state.busy && !state.filling) { e.preventDefault(); $('#sfFiles').click(); } });
    $('#sfPickDir').addEventListener('click', function () { if (!state.busy && !state.filling) $('#sfDir').click(); });
    $('#sfFiles').addEventListener('change', function (e) {
      var files = Array.prototype.slice.call(e.target.files || []);
      e.target.value = '';
      if (files.length) handleFiles(files);
    });
    $('#sfDir').addEventListener('change', function (e) {
      var files = Array.prototype.slice.call(e.target.files || []);
      e.target.value = '';
      if (files.length) handleFiles(files);
    });
    var pick = $('#sfPick');
    ['dragenter', 'dragover'].forEach(function (name) {
      pick.addEventListener(name, function (e) { e.preventDefault(); e.stopPropagation(); if (!state.busy && !state.filling) pick.classList.add('sf-drag'); });
    });
    ['dragleave', 'dragend'].forEach(function (name) {
      pick.addEventListener(name, function (e) { e.preventDefault(); e.stopPropagation(); pick.classList.remove('sf-drag'); });
    });
    pick.addEventListener('drop', async function (e) {
      e.preventDefault(); e.stopPropagation(); pick.classList.remove('sf-drag');
      if (state.busy || state.filling) return;
      try {
        var dropped = await collectDroppedSources(e.dataTransfer);
        if (dropped.items.length || dropped.warnings.length) handleFiles(dropped.items, { preWarnings: dropped.warnings });
        else showNotice('warn', '没有检测到文件', '请拖入具体文件、文件夹或标准 ZIP 压缩包，并在提示出现后松手。');
      } catch (dropErr) {
        showNotice('error', '读取拖入内容失败', ((dropErr && dropErr.message) || String(dropErr || '未知错误')) + '。可改用“选材料”或“选择整个文件夹”。');
      }
    });
    $('#sfAutoSubmit').addEventListener('change', function (e) { state.autoOptIn = !!e.target.checked; updateButtons(); });
    $('#sfClear').addEventListener('click', clearAll);
    $('#sfFill').addEventListener('click', fillSystemForm);
    $('#sfResults').addEventListener('change', function (e) {
      if (e.target && e.target.id === 'sfReviewConfirm') {
        state.reviewConfirmed = !!e.target.checked;
        syncReviewUi(true);
        return;
      }
      var sel = e.target.closest ? e.target.closest('select[data-sf-cat]') : null;
      if (!sel) {
        if (state.reviewConfirmed && e.target.closest && e.target.closest('.sf-summary')) {
          state.reviewConfirmed = false;
          syncReviewUi(false);
        }
        return;
      }
      var id = Number(sel.getAttribute('data-sf-id')), key = sel.value;
      var r = state.results.find(function (x) { return x.id === id; });
      if (!r || !Core.MAT_LABELS[key]) return;
      r.category = { key: key, label: Core.MAT_LABELS[key], confidence: 'high', evidence: ['手动指定'], score: 0 };
      var card = sel.closest('.sf-file');
      var chip = card && card.querySelector('.sf-chip.cat');
      if (chip) { chip.textContent = Core.MAT_LABELS[key]; chip.classList.remove('low'); }
      r.manualCategory = true;
      if (state.reviewConfirmed) state.reviewConfirmed = false;
      syncReviewUi(false);
    });
    $('#sfResults').addEventListener('input', function (e) {
      if (!state.reviewConfirmed) return;
      if (e.target && e.target.closest && e.target.closest('.sf-summary')) {
        state.reviewConfirmed = false;
        syncReviewUi(false);
      }
    });
    $('#sfNotice').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-sf-action]') : null;
      if (!btn) return;
      if (btn.getAttribute('data-sf-action') === 'login') {
        var login = document.querySelector('[data-act="loginOpen"]');
        if (login) login.click();
      }
    });
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.open && !state.busy && !state.filling) setOpen(false);
    });
    updateButtons();
  }

  function updateButtons() {
    if (!shadow) return;
    var fill = $('#sfFill'), clear = $('#sfClear'), pick = $('#sfPick'), files = $('#sfFiles'), auto = $('#sfAutoSubmit');
    var pickDir = $('#sfPickDir'), dir = $('#sfDir');
    if (!fill) return;
    var has = state.results.length > 0;
    fill.disabled = state.busy || state.filling || !has || state.submitted;
    clear.disabled = state.busy || state.filling || (!has && !state.submitted);
    pick.classList.toggle('sf-disabled', state.busy || state.filling);
    files.disabled = state.busy || state.filling;
    if (pickDir) pickDir.disabled = state.busy || state.filling;
    if (dir) dir.disabled = state.busy || state.filling;
    var reviewPending = collectReviewItems().length > 0 && !state.reviewConfirmed;
    auto.disabled = state.busy || state.filling || state.submitted || reviewPending;
    var autoLabel = $('#sfAutoLabel');
    if (autoLabel) autoLabel.classList.toggle('sf-auto-locked', reviewPending);
    if (state.busy) fill.textContent = '正在识别…';
    else if (state.filling) fill.textContent = '正在处理…';
    else if (state.submitted) fill.textContent = '已提交 ✓';
    else fill.textContent = auto.checked ? '填入并提交' : '填入表单';
  }

  function setProgress(pct, text) {
    var box = $('#sfProgress');
    if (!box) return;
    box.hidden = false;
    pct = Math.max(0, Math.min(100, Number(pct) || 0));
    $('#sfProgressBar').style.width = pct.toFixed(1) + '%';
    $('#sfProgressPct').textContent = Math.round(pct) + '%';
    if (text) $('#sfProgressText').textContent = text;
  }

  function showNotice(kind, title, body, actions) {
    var el = $('#sfNotice');
    if (!el) return;
    el.hidden = false;
    el.className = 'sf-notice ' + (kind || 'info');
    el.innerHTML = '<b></b><div class="sf-notice-body"></div><div class="sf-notice-actions" hidden></div>';
    el.querySelector('b').textContent = title || '';
    el.querySelector('.sf-notice-body').textContent = body || '';
    if (actions && actions.length) {
      var box = el.querySelector('.sf-notice-actions');
      box.hidden = false;
      actions.forEach(function (a) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'sf-link-btn'; b.textContent = a.label;
        b.setAttribute('data-sf-action', a.action);
        box.appendChild(b);
      });
    }
  }
  function hideNotice() { var el = $('#sfNotice'); if (el) el.hidden = true; }

  function extOf(name) {
    var m = /\.([a-zA-Z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }
  function isImageFile(file) {
    var ext = extOf(file.name);
    return IMG_EXT.test(ext) || /^image\/(png|jpeg|webp|bmp|gif|avif)$/i.test(file.type || '');
  }
  function isTextFile(file) {
    return TEXT_EXT.test(extOf(file.name)) || /^text\/(plain|markdown|csv)$/i.test(file.type || '');
  }

  function readEntryFile(entry) {
    return new Promise(function (resolve, reject) { entry.file(resolve, reject); });
  }
  function readDirectoryBatch(reader) {
    return new Promise(function (resolve, reject) { reader.readEntries(resolve, reject); });
  }
  async function collectDroppedEntry(entry, prefix, out, warnings) {
    var path = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isFile) {
      try {
        var file = await readEntryFile(entry);
        if (file) out.push({ file: file, path: path });
      } catch (e) {
        warnings.push('「' + path + '」无法读取：' + ((e && e.message) || e || '权限不足'));
      }
    } else if (entry.isDirectory) {
      try {
        var reader = entry.createReader(), children = [], batch;
        do {
          batch = await readDirectoryBatch(reader);
          if (batch && batch.length) children = children.concat(Array.prototype.slice.call(batch));
        } while (batch && batch.length);
        children.sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-CN'); });
        for (var i = 0; i < children.length; i++) await collectDroppedEntry(children[i], path, out, warnings);
      } catch (e2) {
        warnings.push('文件夹「' + path + '」无法读取：' + ((e2 && e2.message) || e2 || '权限不足'));
      }
    }
  }
  async function collectDroppedSources(dt) {
    var files = Array.prototype.slice.call((dt && dt.files) || []);
    var rawItems = Array.prototype.slice.call((dt && dt.items) || []);
    var roots = [], warnings = [], items = [];
    // 必须在 drop 事件同步阶段取得 entry，之后 DataTransfer 会失效。
    for (var i = 0; i < rawItems.length; i++) {
      var item = rawItems[i];
      if (!item || item.kind !== 'file' || typeof item.webkitGetAsEntry !== 'function') continue;
      try {
        var root = item.webkitGetAsEntry();
        if (root) roots.push(root);
      } catch (e) {
        warnings.push('拖入项目无法读取：' + ((e && e.message) || e || '浏览器未授权'));
      }
    }
    if (roots.length) {
      for (var j = 0; j < roots.length; j++) await collectDroppedEntry(roots[j], '', items, warnings);
      return { items: items, warnings: warnings };
    }
    return { items: files.map(function (file) { return { file: file, path: file.webkitRelativePath || file.name }; }), warnings: warnings };
  }
  function warningSummary(list, max) {
    var uniq = [];
    (list || []).forEach(function (x) { var s = String(x || '').trim(); if (s && uniq.indexOf(s) < 0) uniq.push(s); });
    var text = uniq.slice(0, max || 4).join('；');
    if (uniq.length > (max || 4)) text += '；另有 ' + (uniq.length - (max || 4)) + ' 条提示';
    return text;
  }

  function collectReviewItems() {
    var items = [];
    (state.results || []).forEach(function (r) {
      var issues = Core.reviewIssues ? Core.reviewIssues(r) : [];
      (issues || []).forEach(function (it) {
        items.push({ id: r.id, name: r.name, key: it.key, label: it.label });
      });
    });
    return items;
  }

  function reviewHtml(items, confirmed) {
    if (!items.length) {
      return [
        '<section class="sf-review ok" id="sfReview" aria-live="polite">',
        '  <div class="sf-review-head"><strong>材料内容已读取</strong><span>无需强制复核</span></div>',
        '  <p class="sf-review-lead">本机已读到可用内容，分类有明确依据；仍请在提交前核对原件与表单。</p>',
        '</section>'
      ].join('');
    }
    var groups = [];
    items.forEach(function (it) {
      var g = groups.find(function (x) { return x.id === it.id; });
      if (!g) { g = { id: it.id, name: it.name, labels: [] }; groups.push(g); }
      if (g.labels.indexOf(it.label) < 0) g.labels.push(it.label);
    });
    var rows = groups.map(function (g) {
      return '<li><b>' + esc(g.name) + '</b><span>' + esc(g.labels.join('；')) + '</span></li>';
    }).join('');
    return [
      '<section class="sf-review ' + (confirmed ? 'done' : 'warn') + '" id="sfReview" aria-live="polite">',
      '  <div class="sf-review-head"><strong>' + (confirmed ? '人工复核已确认' : '需要人工复核') + '</strong><span>' + groups.length + ' 份材料 · ' + items.length + (confirmed ? ' 项已核对' : ' 项待核对') + '</span></div>',
      '  <p class="sf-review-lead">' + (confirmed
        ? '你已确认已对照原件核对。若要自动提交，还需在下方主动勾选“填入后自动提交”；修改表单或材料分类后需要重新确认。'
        : '以下内容无法在本机可靠识别或提取。未完成复核前不会填入或提交，自动提交选项也会锁定。请对照原件核对，必要时调整分类或直接填写表单。') + '</p>',
      '  <ul class="sf-review-list">' + rows + '</ul>',
      '  <label class="sf-review-confirm"><input type="checkbox" id="sfReviewConfirm"' + (confirmed ? ' checked' : '') + '>',
      '    <span><strong>我已人工复核以上内容</strong><small>已核对原件与识别结果，并确认表单信息无误</small></span>',
      '  </label>',
      '</section>'
    ].join('');
  }

  function syncReviewUi(refocus) {
    var items = collectReviewItems();
    var box = $('#sfReview');
    if (box) box.outerHTML = reviewHtml(items, state.reviewConfirmed);
    var pending = items.length > 0 && !state.reviewConfirmed;
    if (!pending) {
      var notice = $('#sfNotice'), noticeTitle = notice && notice.querySelector('b');
      if (notice && !notice.hidden && noticeTitle && noticeTitle.textContent === '请先完成人工复核') hideNotice();
    }
    var auto = $('#sfAutoSubmit'), hint = $('#sfAutoHint');
    if (pending) {
      if (auto) auto.checked = false;
      if (hint) hint.textContent = '存在待复核内容：请先勾选上方“我已人工复核”，确认后才能选择自动提交。';
    } else if (hint) {
      hint.textContent = '取消勾选 = 只填入表单，由你核对后手动点“提交报销单”。提交前请先完成身份登记。';
    }
    if (refocus) {
      var cb = $('#sfReviewConfirm');
      if (cb) cb.focus({ preventScroll: true });
    }
    updateButtons();
  }

  async function prepareImage(file) {
    var bmp;
    try { bmp = await createImageBitmap(file); } catch (e) { return file; }
    try {
      var w = bmp.width, h = bmp.height;
      if (!w || !h) return file;
      var longest = Math.max(w, h);
      var scale = Math.min(1, 2000 / longest);
      if (longest < 900) scale = Math.min(3, 1200 / longest);
      var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
      var canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch;
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, 0, 0, cw, ch);
      // 深色模式的支付截图常常是“黑底白字”；反相后更利于本机 OCR。
      try {
        var img = ctx.getImageData(0, 0, cw, ch), d = img.data;
        var total = 0, samples = 0;
        var step = Math.max(4, Math.floor(d.length / 24000) * 4);
        for (var i = 0; i < d.length; i += step) {
          total += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; samples++;
        }
        var avg = samples ? total / samples : 255;
        if (avg < 106) {
          for (var j = 0; j < d.length; j += 4) { d[j] = 255 - d[j]; d[j + 1] = 255 - d[j + 1]; d[j + 2] = 255 - d[j + 2]; }
          ctx.putImageData(img, 0, 0);
        }
      } catch (e1) { /* 极端情况下保留原图 */ }
      var blob = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/png'); });
      canvas.width = 0; canvas.height = 0;
      return blob || file;
    } finally {
      try { bmp.close(); } catch (e2) { }
    }
  }

  function phaseText(m) {
    var s = String((m && m.status) || '').toLowerCase();
    if (/loading tesseract core/.test(s)) return '加载本地 OCR 内核';
    if (/loading language traineddata/.test(s)) return '加载中英文字库';
    if (/initializing api/.test(s)) return '初始化识别引擎';
    if (/initialized api/.test(s)) return '识别引擎已就绪';
    if (/recognizing text/.test(s)) return '正在读取票面文字';
    if (/loading language/.test(s)) return '加载语言数据';
    return '准备本地 OCR';
  }

  async function makeWorker(coreFile) {
    if (!window.Tesseract || typeof window.Tesseract.createWorker !== 'function') throw new Error('本地 OCR 引擎脚本未加载');
    return await window.Tesseract.createWorker('chi_sim+eng', 1, {
      workerPath: asset('vendor/tesseract/worker.min.js'),
      corePath: asset('vendor/tesseract/' + coreFile),
      langPath: asset('vendor/tesseract/lang'),
      workerBlobURL: true,
      cacheMethod: 'none',
      logger: function (m) { if (state.onLog) { try { state.onLog(m); } catch (e) { } } },
      errorHandler: function (e) { try { console.warn('[报销智填 OCR]', e); } catch (x) { } }
    });
  }

  async function ensureWorker() {
    if (state.worker) return state.worker;
    if (state.workerPromise) return state.workerPromise;
    state.workerPromise = (async function () {
      var lastErr = null;
      // 多数现代浏览器支持 SIMD；旧内核自动退到通用 LSTM 版本。
      var variants = ['tesseract-core-simd-lstm.wasm.js', 'tesseract-core-lstm.wasm.js'];
      for (var i = 0; i < variants.length; i++) {
        try {
          var w = await makeWorker(variants[i]);
          state.worker = w; state.workerVariant = variants[i];
          return w;
        } catch (e) { lastErr = e; }
      }
      throw new Error('本地 OCR 启动失败：' + ((lastErr && lastErr.message) || '未知原因'));
    })();
    try { return await state.workerPromise; }
    finally { state.workerPromise = null; }
  }

  async function recognizeImage(file, index, total, fileName) {
    var input = await prepareImage(file);
    var worker = await ensureWorker();
    state.onLog = function (m) {
      var p = Math.max(0, Math.min(1, Number(m && m.progress) || 0));
      var st = String((m && m.status) || '');
      var base = (index / total) * 100, span = 100 / total;
      var inside = /recognizing text/i.test(st) ? p : Math.min(0.1, p * 0.1);
      setProgress(base + inside * span, phaseText(m) + ' · ' + String(fileName).slice(0, 22));
    };
    try {
      var out = await worker.recognize(input);
      return { text: String((out && out.data && out.data.text) || ''), confidence: Number(out && out.data && out.data.confidence) || 0 };
    } finally { state.onLog = null; }
  }

  async function readTextFile(file) {
    var raw = await file.slice(0, 260000).text();
    if (/^(html?|xml)$/i.test(extOf(file.name))) {
      try { raw = new DOMParser().parseFromString(raw, 'text/html').body.textContent || ''; } catch (e) { raw = raw.replace(/<[^>]+>/g, ' '); }
    }
    return raw.slice(0, 80000);
  }

  function clearResultsOnly() {
    state.results.forEach(function (r) { if (r.previewUrl) { try { URL.revokeObjectURL(r.previewUrl); } catch (e) { } } });
    state.results = []; state.submitted = false; state.reviewConfirmed = false;
    var auto = $('#sfAutoSubmit'); if (auto) auto.checked = state.autoOptIn;
    var box = $('#sfResults'); if (box) { box.hidden = true; box.innerHTML = ''; }
  }
  function clearAll() {
    if (state.busy || state.filling) return;
    clearResultsOnly();
    hideNotice(); $('#sfProgress').hidden = true;
    syncReviewUi(false);
  }

  async function handleFiles(incoming, options) {
    if (state.busy || state.filling) return;
    if (!incoming || !incoming.length) return;
    if (state.submitted) clearResultsOnly();
    hideNotice();
    var capacity = Math.max(0, 30 - state.results.length);
    if (!capacity) { showNotice('warn', '已达到 30 份材料上限', '系统单张报销单最多 30 份材料，请先提交或移除部分材料。'); return; }
    state.busy = true; state.ocrFailed = false; state.lastBatchNotice = null;
    updateButtons();
    setProgress(1, '正在拆解文件夹与压缩包…');
    await nextFrame();
    var batch;
    try {
      batch = await Ingest.expandSources(incoming, {
        maxFiles: capacity,
        existingKeys: state.results.map(function (r) { return r.sourceKey; }).filter(Boolean)
      });
    } catch (err0) {
      state.busy = false; updateButtons(); $('#sfProgress').hidden = true;
      showNotice('error', '读取所选材料失败', ((err0 && err0.message) || String(err0 || '未知错误')) + '。请检查文件后重试。');
      return;
    }
    var fresh = batch.items;
    var warnings = [].concat((options && options.preWarnings) || [], batch.warnings || []);
    if (batch.overflowWarnings) warnings.push('另有 ' + batch.overflowWarnings + ' 条提示未展开');
    if (!fresh.length) {
      state.busy = false; updateButtons(); $('#sfProgress').hidden = true;
      if (warnings.length) showNotice('warn', '没有可分析的材料', warningSummary(warnings, 5));
      else if (batch.duplicates) showNotice('info', '这些文件已经识别过', '可以直接核对下方结果；若要重新识别，请先点“清空”。');
      else showNotice('warn', '没有找到可分析的文件', '请选择具体文件，或包含文件的标准 ZIP / 文件夹。');
      return;
    }
    var totalAll = state.results.length + fresh.length;
    var baseDone = state.results.length;
    // 新增材料会改变复核范围：之前对旧材料的确认不能沿用到这一批。
    state.reviewConfirmed = false;
    for (var i = 0; i < fresh.length; i++) {
      var material = fresh[i], file = material.file, idx = baseDone + i;
      setProgress((idx / totalAll) * 100, '读取材料 ' + (idx + 1) + '/' + totalAll + '：' + file.name.slice(0, 24));
      var text = '', ocrUsed = false, note = '', errMsg = '', ocrConfidence = 0;
      try {
        if (isImageFile(file)) {
          if (state.ocrFailed) {
            note = 'OCR 引擎此前未能启动；本份只按文件名判断。';
          } else {
            try {
              var rec = await recognizeImage(file, idx, totalAll, file.name);
              text = rec.text; ocrUsed = true; ocrConfidence = rec.confidence;
              note = text.trim() ? '已在本机识别图片文字。' : '图片中未读到清晰文字，分类主要依据文件名。';
            } catch (err) {
              state.ocrFailed = true; errMsg = (err && err.message) ? err.message : String(err || '识别失败');
              note = 'OCR 未成功，本份仅按文件名判断；仍可填入并在下方手动改分类。';
            }
          }
        } else if (isTextFile(file)) {
          text = await readTextFile(file); note = '已读取文本内容辅助判断。';
        } else {
          note = '该格式不在本机 OCR 支持范围，本份只按文件名判断；系统仍可接收并导入该材料。';
        }
      } catch (err2) {
        errMsg = (err2 && err2.message) ? err2.message : String(err2 || '读取失败');
        note = '读取内容失败，仅按文件名判断。';
      }
      var result = Core.analyzeText({ name: file.name, text: text, ocrUsed: ocrUsed });
      result.id = ++state.seq; result.file = file; result.note = note; result.error = errMsg;
      result.sourceKey = material.sourceKey || ''; result.sourcePath = material.displayPath || material.path || file.name;
      result.textRead = !ocrUsed && isTextFile(file) && text.trim().length > 0;
      result.ocrConfidence = ocrConfidence; result.previewUrl = isImageFile(file) ? URL.createObjectURL(file) : '';
      state.results.push(result);
      setProgress(((idx + 1) / totalAll) * 100, '已分析：' + file.name.slice(0, 26));
      await nextFrame();
    }
    state.busy = false;
    setProgress(100, '识别完成，请核对下方结果');
    renderResults();
    updateButtons();
    var kind = (state.ocrFailed || warnings.length) ? 'warn' : 'success';
    var title = state.ocrFailed ? '识别完成（部分仅按文件名）' : (warnings.length ? '识别完成，请核对提示' : '识别完成，请核对后填入');
    var parts = ['共逐份分析 ' + fresh.length + ' 份新材料'];
    if (batch.archives) parts.push('已拆解 ' + batch.archives + ' 个压缩包');
    if (batch.duplicates) parts.push('跳过 ' + batch.duplicates + ' 份已导入或重复的材料');
    if (batch.truncated) parts.push('另有 ' + batch.truncated + ' 份超过 30 份上限未加入');
    var body = parts.join('；') + '。';
    if (warnings.length) body += ' 注意：' + warningSummary(warnings, 4) + '。';
    if (state.ocrFailed) body += ' OCR 引擎未能启动，可改用 TXT 文字清单，或手动修改分类与金额。';
    state.lastBatchNotice = { kind: kind, title: title, body: body };
    setTimeout(function () { $('#sfProgress').hidden = true; if (!state.filling && state.lastBatchNotice) showNotice(kind, title, body); }, 280);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
  }
  function confLabel(c) { return c === 'high' ? '较明确' : (c === 'medium' ? '一般' : '待确认'); }

  function renderResults() {
    var box = $('#sfResults');
    if (!state.results.length) { box.hidden = true; box.innerHTML = ''; updateButtons(); return; }
    var agg = Core.aggregate(state.results);
    var n = state.results.length;
    var labels = {};
    state.results.forEach(function (r) { var l = Core.MAT_LABELS[r.category.key] || r.category.key; labels[l] = (labels[l] || 0) + 1; });
    var materialSummary = Object.keys(labels).map(function (k) { return k + ' ' + labels[k] + ' 份'; }).join('、');
    var curCloth = document.getElementById('fClothing') ? document.getElementById('fClothing').checked : false;
    // 页面下拉框本身有默认首项，不等于用户的选择；证据不足时一律留空由用户明确选择。
    var pickType = agg.type || '';
    var pickPay = agg.payMethod || '';
    var pickReason = agg.reason || (pickType ? pickType + '费用' : '');
    var pickTotal = agg.total != null ? String(agg.total) : '';
    var pickCloth = agg.clothing || curCloth;
    var noteDefault = '报销材料共 ' + n + ' 份：' + materialSummary + '。' + (pickCloth ? '含服装采购，已附领用清单。' : '');

    var fileHtml = state.results.map(function (r) {
      var c = r.category, ev = c.evidence && c.evidence.length ? '关键词：' + c.evidence.join('、') : '无明确关键词，建议手动确认';
      var thumb = r.previewUrl ? '<img src="' + esc(r.previewUrl) + '" alt="">' : '<span>' + esc((extOf(r.name) || 'FILE').toUpperCase().slice(0, 4)) + '</span>';
      var opts = Object.keys(Core.MAT_LABELS).map(function (k) { return '<option value="' + k + '"' + (k === c.key ? ' selected' : '') + '>' + esc(Core.MAT_LABELS[k]) + '</option>'; }).join('');
      var preview = r.text ? '<details class="sf-details"><summary>查看识别原文（' + r.text.length + ' 字）</summary><pre class="sf-ocr-text">' + esc(r.text.slice(0, 6000)) + '</pre></details>' : '';
      return [
        '<article class="sf-file" data-sf-id="' + r.id + '">',
        '  <div class="sf-file-top">',
        '    <div class="sf-thumb">' + thumb + '</div>',
        '    <div class="sf-file-main">',
        '      <div class="sf-file-name" title="' + esc(r.name) + '">' + esc(r.name) + '</div>',
        (r.sourcePath && r.sourcePath !== r.name ? '      <div class="sf-file-origin" title="' + esc(r.sourcePath) + '">来源：' + esc(r.sourcePath) + '</div>' : ''),
        '      <div class="sf-file-meta">',
        '        <span class="sf-chip cat' + (c.confidence === 'low' ? ' low' : '') + '">' + esc(c.label) + '</span>',
        '        <span class="sf-chip ' + (r.ocrUsed ? 'ocr' : (r.textRead ? 'text' : 'noocr')) + '">' + (r.ocrUsed ? (r.ocrConfidence ? 'OCR ' + Math.round(r.ocrConfidence) + '%' : '本机 OCR') : (r.textRead ? '文本内容' : '仅文件名')) + '</span>',
        '        <span class="sf-chip">' + (r.ocrUsed ? '判断 ' + confLabel(c.confidence) : '判断 ' + confLabel(c.confidence)) + '</span>',
        '      </div>',
        '    </div>',
        '  </div>',
        '  <div class="sf-file-bottom"><label class="sf-mini-label">归入<select data-sf-cat data-sf-id="' + r.id + '" aria-label="调整 ' + esc(r.name) + ' 的材料分类">' + opts + '</select></label>',
        '    <span class="sf-amount-read' + (r.amount ? '' : ' none') + '">' + (r.amount ? fmtMoney(r.amount.value) : '未识别金额') + '</span></div>',
        '  <div class="sf-evidence"><b>依据</b> · ' + esc(ev) + '</div>',
        (r.error ? '<div class="sf-file-error">OCR 提示：' + esc(r.error) + '</div>' : ''),
        preview,
        '</article>'
      ].join('');
    }).join('');

    var typeEvidence = [];
    state.results.forEach(function (r) { if (r.type && r.type.value === pickType) (r.type.evidence || []).forEach(function (x) { if (typeEvidence.indexOf(x) < 0) typeEvidence.push(x); }); });
    var payEvidence = [];
    state.results.forEach(function (r) { if (r.pay && r.pay.value === pickPay) (r.pay.evidence || []).forEach(function (x) { if (payEvidence.indexOf(x) < 0) payEvidence.push(x); }); });
    var reasonSources = state.results.filter(function (r) { return r.reason && r.reason.value === agg.reason; }).map(function (r) { return r.reason.source; });
    var reasonHint = agg.reason ? (reasonSources.indexOf('票面字段') >= 0 ? '提取自票面字段，可编辑' : '根据文件名整理，可编辑') : '未识别到明确事由，已生成默认值，可修改';
    var typeHint = agg.type ? '识别依据：' + (typeEvidence.length ? typeEvidence.join('、') : '文字含义') + '；可手动改' : '未识别到类型关键词，请按实际用途选择';
    var payHint = agg.payMethod ? '识别依据：' + (payEvidence.length ? payEvidence.join('、') : '文字含义') + '；请核对' : '未识别到明确付款方式，请按实际付款人选择';

    box.innerHTML = [
      '<div class="sf-result-head"><h3>识别材料与提取结果</h3><span class="sf-result-count">' + n + ' FILES</span></div>',
      reviewHtml(collectReviewItems(), state.reviewConfirmed),
      '<div class="sf-files">' + fileHtml + '</div>',
      '<div class="sf-summary">',
      '  <div class="sf-summary-head"><h3>整理为报销表单</h3><span>先核对，再填入</span></div>',
      '  <div class="sf-field-grid">',
      '    <div class="sf-field wide"><label for="sfReason">报销事由 <em>可修改</em></label><input class="sf-input" id="sfReason" maxlength="120" autocomplete="off" value="' + esc(pickReason) + '"><p class="sf-field-hint">' + esc(reasonHint) + '</p></div>',
      '    <div class="sf-field"><label for="sfTotal">报销总额（元） <em>必填</em></label><input class="sf-input money" id="sfTotal" type="text" inputmode="decimal" autocomplete="off" placeholder="未识别，请填写" value="' + esc(pickTotal) + '"><p class="sf-field-hint' + (agg.total == null ? ' warn' : '') + '">' + (agg.total == null ? '没有读到金额，请按票据补填。' : '票面/支付金额，可能与多份材料互相印证。') + '</p></div>',
      '    <div class="sf-field"><label for="sfType">报销类型 <em>请核对</em></label><select class="sf-select" id="sfType"><option value=""' + (pickType ? '' : ' selected') + ' disabled>请选择报销类型</option>' + Core.TYPE_LABELS.map(function (x) { return '<option value="' + esc(x) + '"' + (x === pickType ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select><p class="sf-field-hint' + (agg.type ? '' : ' warn') + '">' + esc(typeHint) + '</p></div>',
      '    <div class="sf-field"><label for="sfPay">付款方式 <em>必填 · 请核对</em></label><select class="sf-select" id="sfPay"><option value=""' + (pickPay ? '' : ' selected') + ' disabled>请选择付款人 / 付款方式</option>' + Core.PAY_LABELS.map(function (x) { return '<option value="' + esc(x) + '"' + (x === pickPay ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select><p class="sf-field-hint' + (agg.payMethod ? '' : ' warn') + '">' + esc(payHint) + '</p></div>',
      '    <div class="sf-field"><span class="sf-label">服装采购</span><label class="sf-clothing"><input type="checkbox" id="sfClothing"' + (pickCloth ? ' checked' : '') + '> 含服装采购（需附领用清单）</label><p class="sf-field-hint">' + (agg.clothing ? '材料中出现领用/服装类关键词。' : '仅在确有服装采购时勾选。') + '</p></div>',
      '    <div class="sf-field wide"><label for="sfNote">备注 <em>可修改</em></label><textarea class="sf-note" id="sfNote" maxlength="500">' + esc(noteDefault) + '</textarea></div>',
      '  </div>',
      '</div>'
    ].join('');
    box.hidden = false;
    syncReviewUi(false);
  }

  // 通过原生 setter 填值，确保页面自己的 input/change 监听能够收到。
  function setInput(el, value) {
    if (!el) return;
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var d = Object.getOwnPropertyDescriptor(proto, 'value');
    if (d && d.set) d.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function setSelect(el, value) {
    if (!el) return;
    var options = Array.prototype.map.call(el.options || [], function (o) { return o.value; });
    if (options.indexOf(value) < 0) value = options[0] || '';
    var d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (d && d.set) d.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function setCheck(el, checked) {
    if (!el) return;
    el.checked = !!checked;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function waitImportFinished(timeout) {
    var summary = document.getElementById('fImportSummary');
    var start = Date.now();
    return new Promise(function (resolve, reject) {
      (function tick() {
        if (!summary) { reject(new Error('找不到系统导入状态')); return; }
        if (!summary.hidden && summary.textContent) { resolve(summary.textContent); return; }
        if (Date.now() - start > timeout) { reject(new Error('系统导入超时，请检查页面提示')); return; }
        setTimeout(tick, 40);
      })();
    });
  }

  function submitWatch() {
    var toastEl = document.getElementById('toast');
    var btn = document.querySelector('[data-act="submitForm"]');
    if (!btn || !toastEl) return Promise.resolve('找不到系统提交按钮');
    return new Promise(function (resolve) {
      var timer = null, last = '', done = false, observer = null;
      function finish(text) {
        if (done) return; done = true;
        clearTimeout(timer); if (observer) observer.disconnect();
        resolve(text || '');
      }
      observer = new MutationObserver(function () {
        last = (toastEl.textContent || '').trim();
        if (!toastEl.hidden && last && !/^提醒[：:]/.test(last) && !/^正在提交[，,]/.test(last)) finish(last);
      });
      observer.observe(toastEl, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
      timer = setTimeout(function () { finish(last); }, 20000);
      try { btn.click(); } catch (e) { finish('点击提交按钮失败：' + e.message); }
    });
  }

  async function fillSystemForm() {
    if (state.filling || state.busy || state.submitted || !state.results.length) return;
    var pendingReview = collectReviewItems();
    if (pendingReview.length && !state.reviewConfirmed) {
      showNotice('warn', '请先完成人工复核', '有 ' + pendingReview.length + ' 项内容无法可靠识别或需要确认。请对照原件核对，并在识别结果中勾选“我已人工复核以上内容”，再填入表单。');
      var reviewBox = $('#sfReview');
      if (reviewBox && reviewBox.scrollIntoView) { try { reviewBox.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e0) { } }
      var reviewCb = $('#sfReviewConfirm');
      if (reviewCb) reviewCb.focus({ preventScroll: true });
      return;
    }
    var reasonEl = $('#sfReason'), totalEl = $('#sfTotal'), typeEl = $('#sfType'), payEl = $('#sfPay'), clothEl = $('#sfClothing'), noteEl = $('#sfNote');
    var reason = (reasonEl.value || '').trim();
    var rawTotal = (totalEl.value || '').trim().replace(/[,，\s]/g, '').replace(/^¥/, '');
    var total = Number(rawTotal);
    var type = typeEl.value, pay = payEl.value, clothing = clothEl.checked;
    var note = (noteEl.value || '').trim();
    if (!reason) { showNotice('error', '还缺报销事由', '请在“报销事由”里写一句话用途，再点填入。'); reasonEl.focus(); return; }
    if (!rawTotal || !isFinite(total) || total <= 0) { showNotice('error', '还缺有效金额', '没有识别到金额，请在“报销总额”里按票据填入大于 0 的数字。'); totalEl.focus(); return; }
    if (total > 1e9) { showNotice('error', '金额超出合理范围', '报销总额不能超过 10 亿元，请核对后再填入。'); totalEl.focus(); return; }
    if (Core.TYPE_LABELS.indexOf(type) < 0) { showNotice('error', '请选择报销类型', '尚未识别到可用的报销类型，请在面板中按实际用途选择后再填入。'); typeEl.focus(); return; }
    if (Core.PAY_LABELS.indexOf(pay) < 0) { showNotice('error', '请核对付款方式', '微信、支付宝只是收款渠道，不能据此判断是谁付款。请在面板中选择实际付款方式后再填入。'); payEl.focus(); return; }
    state.filling = true; updateButtons();
    showNotice('info', '正在填入系统表单…', '正在设置事由、金额、类型与付款方式，并导入材料，请稍候。');
    var warnings = [];
    try {
      var submitTab = document.querySelector('.tab[data-tab="submit"]');
      if (submitTab) submitTab.click();
      await nextFrame();
      setSelect(document.getElementById('fType'), type);
      setSelect(document.getElementById('fPay'), pay);
      setCheck(document.getElementById('fClothing'), clothing);
      await nextFrame();
      setInput(document.getElementById('fReason'), reason);
      setInput(document.getElementById('fTotal'), rawTotal);
      setInput(document.getElementById('fNote'), note);
      await nextFrame();
      var summaryEl = document.getElementById('fImportSummary');
      var beforeCount = document.querySelectorAll('#fMats .mat-file').length;
      for (var i = 0; i < state.results.length; i++) {
        var r = state.results[i];
        if (summaryEl) { summaryEl.hidden = true; summaryEl.textContent = ''; }
        var wantKey = r.category.key;
        var input = document.querySelector('#fMats .mat-block[data-mat-key="' + wantKey + '"] input[type="file"][data-mat="' + wantKey + '"]');
        if (!input) {
          warnings.push('「' + r.name + '」在当前报销类型下没有“' + (Core.MAT_LABELS[wantKey] || wantKey) + '”分类，已放入“其他（备用）”');
          wantKey = 'other';
          input = document.querySelector('#fMats .mat-block[data-mat-key="other"] input[type="file"][data-mat="other"]');
        }
        if (!input) throw new Error('系统表单里找不到可导入材料的分类控件');
        var dt = new DataTransfer();
        dt.items.add(r.file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        try {
          var msg = await waitImportFinished(25000);
          if (/读取或保存失败|格式不支持|超过 15 MB|超出 30 份|空文件|导入中断/.test(msg)) warnings.push('「' + r.name + '」' + msg);
        } catch (importErr) { warnings.push('「' + r.name + '」' + importErr.message); }
      }
      var afterCount = document.querySelectorAll('#fMats .mat-file').length;
      var added = Math.max(0, afterCount - beforeCount);
      if (added < state.results.length) warnings.push('系统表单本次新增 ' + added + ' / ' + state.results.length + ' 份材料；可能已存在相同内容、达到数量上限或格式不被接收，请核对页面材料列表。');
      await nextFrame();
      var auto = $('#sfAutoSubmit').checked;
      if (!auto) {
        showNotice(warnings.length ? 'warn' : 'success', warnings.length ? '已填入，但有需要核对的地方' : '已填入表单，等你确认', warnings.length ? warnings.join('；') : '事由、金额、类型、付款方式和材料已填好。核对无误后，请点击页面上的“提交报销单”。');
        return;
      }
      // 内容脚本运行在隔离世界，读不到页面脚本挂在 window 上的 CyAppUser。
      // 以页面真实渲染的身份入口为准，避免已登记用户也被误判成“未登记”。
      var userBtn = document.getElementById('userBtn');
      var userLabel = userBtn ? (userBtn.textContent || '').trim() : '';
      var user = (userLabel && userLabel !== '身份登记') ? userLabel.replace(/\s*·\s*切换$/, '') : '';
      if (!user) {
        showNotice('warn', '已填入并保留，尚未提交', '系统还没有登记身份，所以没有触发提交。请先打开“身份登记”完成登记，再回到这里点击“填入并提交”。' + (warnings.length ? ' 另：' + warnings.join('；') : ''), [{ action: 'login', label: '打开身份登记' }]);
        return;
      }
      showNotice('info', '材料已填入，正在提交…', '系统正在校验必交材料、去重并保存，请不要关闭页面。');
      var resultMsg = await submitWatch();
      if (/^提交成功/.test(resultMsg)) {
        state.submitted = true; state.lastBatchNotice = null;
        var extra = warnings.length ? ' 填入提醒：' + warnings.join('；') : '';
        showNotice('success', '已自动提交成功', resultMsg + '。材料和草稿已由系统归档；凭证号可在“我的进度”查看。' + extra);
      } else {
        showNotice('error', '系统没有通过提交', (resultMsg || '没有收到系统提示，请核对表单后手动提交。') + (warnings.length ? ' 另：' + warnings.join('；') : ''));
      }
      updateButtons();
    } catch (err) {
      showNotice('error', '填入时遇到问题', ((err && err.message) || String(err)) + '。没有丢失你的识别结果，请检查页面后重试。');
    } finally {
      state.filling = false;
      updateButtons();
    }
  }

  if (runtime && runtime.onMessage && typeof runtime.onMessage.addListener === 'function') {
    runtime.onMessage.addListener(function (message, sender, sendResponse) {
      if (!message || message.type !== 'CY_SMARTFILL_TOGGLE') return;
      if (!shadow) { sendResponse({ ok: false, reason: 'not-ready' }); return; }
      if (!state.busy && !state.filling) setOpen(!state.open);
      sendResponse({ ok: true, open: state.open });
    });
  }

  function boot() { init(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
