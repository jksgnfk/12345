/*
 * 报销智填 v1.0 · 本地 OCR + 透明规则 + 报销系统自动填表
 * 不连接外部 AI，不上传图片；只有用户点“填入/提交”时，材料才进入站点原有提交流程。
 */
(function () {
  'use strict';
  if (window.__cySmartFillLoaded) return;
  window.__cySmartFillLoaded = true;
  var Core = window.CySmartFillCore;
  if (!Core) return;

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
    onLog: null, ocrFailed: false, lastBatchNotice: null
  };
  var host, shadow;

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
      '<button class="sf-fab" id="sfFab" type="button" aria-label="打开报销智填助手" aria-expanded="false" aria-controls="sfPanel">',
      '  <span class="sf-fab-ico">智</span><span>智填<small>SMART FILL</small></span>',
      '</button>',
      '<section class="sf-panel" id="sfPanel" role="dialog" aria-label="报销智填助手" hidden>',
      '  <header class="sf-head">',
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
      '    <div class="sf-pick" id="sfPick" role="button" tabindex="0" aria-label="选择或拖入票据、支付截图等材料">',
      '      <span class="sf-pick-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg></span>',
      '      <span style="min-width:0"><strong>选择票据 / 支付截图，或拖到这里</strong><small>支持 PNG、JPG、WebP；TXT / MD 可读文字</small></span>',
      '      <span class="sf-pick-go">选材料</span>',
      '      <input id="sfFiles" type="file" multiple hidden accept="image/*,.txt,.md,.markdown,.csv,.json,.html,.htm,.xml,.log,.pdf,.ofd,.doc,.docx,.xls,.xlsx,.ppt,.pptx">',
      '    </div>',
      '    <div class="sf-progress" id="sfProgress" role="status" aria-live="polite" hidden>',
      '      <div class="sf-progress-line"><span id="sfProgressText">准备识别…</span><b id="sfProgressPct">0%</b></div>',
      '      <div class="sf-track"><i id="sfProgressBar"></i></div>',
      '    </div>',
      '    <div class="sf-notice" id="sfNotice" role="status" aria-live="polite" hidden></div>',
      '    <div class="sf-results" id="sfResults" hidden></div>',
      '  </div>',
      '  <footer class="sf-foot">',
      '    <label class="sf-auto"><input type="checkbox" id="sfAutoSubmit" checked><span><strong>填入后自动提交</strong><small>取消勾选 = 只填入表单，由你核对后手动点“提交报销单”。提交前请先完成身份登记。</small></span></label>',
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
    bindEvents();
  }

  function $(sel) { return shadow ? shadow.querySelector(sel) : null; }
  function $$(sel) { return shadow ? Array.prototype.slice.call(shadow.querySelectorAll(sel)) : []; }
  function setOpen(open) {
    state.open = !!open;
    var root = $('.sf-root');
    root.classList.toggle('open', state.open);
    $('#sfPanel').hidden = !state.open;
    $('#sfFab').setAttribute('aria-expanded', state.open ? 'true' : 'false');
    if (state.open) setTimeout(function () { var c = $('#sfClose'); if (c) c.focus({ preventScroll: true }); }, 30);
    else setTimeout(function () { var f = $('#sfFab'); if (f) f.focus({ preventScroll: true }); }, 10);
  }

  function bindEvents() {
    $('#sfFab').addEventListener('click', function () { setOpen(true); });
    $('#sfClose').addEventListener('click', function () { if (!state.busy && !state.filling) setOpen(false); });
    $('#sfPick').addEventListener('click', function () { if (!state.busy && !state.filling) $('#sfFiles').click(); });
    $('#sfPick').addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && !state.busy && !state.filling) { e.preventDefault(); $('#sfFiles').click(); } });
    $('#sfFiles').addEventListener('change', function (e) {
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
    pick.addEventListener('drop', function (e) {
      e.preventDefault(); e.stopPropagation(); pick.classList.remove('sf-drag');
      if (state.busy || state.filling) return;
      var files = Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) handleFiles(files);
    });
    $('#sfAutoSubmit').addEventListener('change', updateButtons);
    $('#sfClear').addEventListener('click', clearAll);
    $('#sfFill').addEventListener('click', fillSystemForm);
    $('#sfResults').addEventListener('change', function (e) {
      var sel = e.target.closest ? e.target.closest('select[data-sf-cat]') : null;
      if (!sel) return;
      var id = Number(sel.getAttribute('data-sf-id')), key = sel.value;
      var r = state.results.find(function (x) { return x.id === id; });
      if (!r || !Core.MAT_LABELS[key]) return;
      r.category = { key: key, label: Core.MAT_LABELS[key], confidence: 'high', evidence: ['手动指定'], score: 0 };
      var card = sel.closest('.sf-file');
      var chip = card && card.querySelector('.sf-chip.cat');
      if (chip) { chip.textContent = Core.MAT_LABELS[key]; chip.classList.remove('low'); }
      r.manualCategory = true;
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
    if (!fill) return;
    var has = state.results.length > 0;
    fill.disabled = state.busy || state.filling || !has || state.submitted;
    clear.disabled = state.busy || state.filling || (!has && !state.submitted);
    pick.classList.toggle('sf-disabled', state.busy || state.filling);
    files.disabled = state.busy || state.filling;
    auto.disabled = state.busy || state.filling || state.submitted;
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
    state.results = []; state.submitted = false;
    var box = $('#sfResults'); if (box) { box.hidden = true; box.innerHTML = ''; }
  }
  function clearAll() {
    if (state.busy || state.filling) return;
    clearResultsOnly();
    hideNotice(); $('#sfProgress').hidden = true;
    updateButtons();
  }

  async function handleFiles(incoming) {
    if (state.busy || state.filling) return;
    if (!incoming || !incoming.length) return;
    if (state.submitted) clearResultsOnly();
    hideNotice();
    var fresh = [];
    incoming.forEach(function (f) {
      var same = state.results.some(function (r) { return r.file && r.file.name === f.name && r.file.size === f.size && r.file.lastModified === f.lastModified; });
      if (!same) fresh.push(f);
    });
    if (!fresh.length) { showNotice('info', '这些文件已经识别过', '可以直接核对下方结果；若要重新识别，请先点“清空”。'); return; }
    var capacity = Math.max(0, 30 - state.results.length);
    var truncated = Math.max(0, fresh.length - capacity);
    fresh = fresh.slice(0, capacity);
    if (!fresh.length) { showNotice('warn', '已达到 30 份材料上限', '系统单张报销单最多 30 份材料，请先提交或移除部分材料。'); return; }
    state.busy = true; state.ocrFailed = false; state.lastBatchNotice = null;
    updateButtons();
    setProgress(1, '准备本地识别…');
    var totalAll = state.results.length + fresh.length;
    var baseDone = state.results.length;
    for (var i = 0; i < fresh.length; i++) {
      var file = fresh[i], idx = baseDone + i;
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
          note = '该格式不在本机 OCR 支持范围，只按文件名判断；系统仍可接收并导入该材料。';
        }
      } catch (err2) {
        errMsg = (err2 && err2.message) ? err2.message : String(err2 || '读取失败');
        note = '读取内容失败，仅按文件名判断。';
      }
      var result = Core.analyzeText({ name: file.name, text: text, ocrUsed: ocrUsed });
      result.id = ++state.seq; result.file = file; result.note = note; result.error = errMsg;
      result.ocrConfidence = ocrConfidence; result.previewUrl = isImageFile(file) ? URL.createObjectURL(file) : '';
      state.results.push(result);
      setProgress(((idx + 1) / totalAll) * 100, '已分析：' + file.name.slice(0, 26));
      await nextFrame();
    }
    state.busy = false;
    setProgress(100, '识别完成，请核对下方结果');
    renderResults();
    updateButtons();
    var kind = state.ocrFailed ? 'warn' : 'success';
    var title = state.ocrFailed ? '识别完成（部分仅按文件名）' : '识别完成，请核对后填入';
    var body = '共分析 ' + fresh.length + ' 份新材料' + (truncated ? '；另有 ' + truncated + ' 份超过 30 份上限未加入' : '') + '。';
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
        '      <div class="sf-file-meta">',
        '        <span class="sf-chip cat' + (c.confidence === 'low' ? ' low' : '') + '">' + esc(c.label) + '</span>',
        '        <span class="sf-chip ' + (r.ocrUsed ? 'ocr' : 'noocr') + '">' + (r.ocrUsed ? (r.ocrConfidence ? 'OCR ' + Math.round(r.ocrConfidence) + '%' : '本机 OCR') : '仅文件名') + '</span>',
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
    updateButtons();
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
