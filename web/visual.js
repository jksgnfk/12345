/* ============================================================
 * 界面外观 · HEAVY INDUSTRY ARCHIVE
 * 内置 3 张重工科幻原画 + 22 张旧版原档壁纸 + 空白背景 + 用户自行导入的本地壁纸。
 * 隐私边界：偏好与自定义图片只存本机（localStorage / IndexedDB），
 * 本模块不发起任何网络请求，不接触业务数据，不参与多端同步与导出。
 * ============================================================ */
(function () {
  'use strict';

  var BUILTIN = [
    { file: './art/ef-01.webp', name: '熔炉总成', tag: 'TALOS // 01' },
    { file: './art/ef-02.webp', name: '霜原物流线', tag: 'TALOS // 02' },
    { file: './art/ef-03.webp', name: '液压舵机', tag: 'TALOS // 03' },
    /* v43 · 旧版 22 张原档壁纸原样并入；追加在现有索引之后，不改变已有 3 张的编号与默认选择 */
    { file: './art/ak-01.jpg',  name: '作战记录 · 01', tag: 'EXUSIAI' },
    { file: './art/ak-02.jpg',  name: '田间档案 · 02', tag: 'SHU' },
    { file: './art/ak-03.jpg',  name: '干员档案 · 03', tag: 'LAPPLAND' },
    { file: './art/ak-04.webp', name: '炎国记事 · 04', tag: 'SUI' },
    { file: './art/ak-05.jpg',  name: '午后合同 · 05', tag: 'LEMUEN' },
    { file: './art/ak-06.webp', name: '静默回廊 · 06', tag: 'EXECUTOR' },
    { file: './art/ak-07.webp', name: '企鹅物流 · 07', tag: 'PENGUIN' },
    { file: './art/ak-08.jpg',  name: '基点档案 · 08', tag: 'BASEPOINT' },
    { file: './art/ak-09.jpg',  name: '追加档案 · 09', tag: 'ARCHIVE' },
    { file: './art/ak-10.jpg',  name: '追加档案 · 10', tag: 'ARCHIVE' },
    { file: './art/ak-11.jpg',  name: '追加档案 · 11', tag: 'ARCHIVE' },
    { file: './art/ak-12.jpg',  name: '追加档案 · 12', tag: 'ARCHIVE' },
    { file: './art/ak-13.jpg',  name: '追加档案 · 13', tag: 'ARCHIVE' },
    { file: './art/ak-14.jpg',  name: '追加档案 · 14', tag: 'ARCHIVE' },
    { file: './art/ak-15.jpg',  name: '追加档案 · 15', tag: 'ARCHIVE' },
    { file: './art/ak-16.jpg',  name: '追加档案 · 16', tag: 'ARCHIVE' },
    { file: './art/ak-17.jpg',  name: '追加档案 · 17', tag: 'ARCHIVE' },
    { file: './art/ak-18.jpg',  name: '追加档案 · 18', tag: 'ARCHIVE' },
    { file: './art/ak-19.jpg',  name: '追加档案 · 19', tag: 'ARCHIVE' },
    { file: './art/ak-20.jpg',  name: '追加档案 · 20', tag: 'ARCHIVE' },
    { file: './art/ak-21.jpg',  name: '追加档案 · 21', tag: 'ARCHIVE' },
    { file: './art/ak-22.jpg',  name: '追加档案 · 22', tag: 'ARCHIVE' }
  ];
  /* 索引 0 恒为空白背景；默认展示 01 熔炉总成。 */
  var BLANK = { file: null, name: '空白背景', tag: 'BLANK' };
  var ARTS = [BLANK].concat(BUILTIN);
  var DEFAULT_ART = 1;

  var K = 'cy_endfield_visual_v1';          // 全新键：不使用旧版罗德岛壁纸偏好
  var K_CUSTOM = 'cy_web_custom_arts_v1';
  var DB_NAME = 'cy_web_visual_db', STORE = 'images';
  var MAX_CUSTOM = 20, MAX_SIZE = 8 * 1024 * 1024;

  var cur = 0;                 // 数字 = 内置索引（0 空白）；'c:<id>' = 自定义
  var customs = [];            // [{ id, name, size }]
  var objUrls = {};            // 自定义 id -> blob URL
  var dbp = null;

  function $(id) { return document.getElementById(id); }
  function toast(m) { if (window.CyToast) window.CyToast(m); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }

  /* ---------- 本机偏好 ---------- */
  function load() {
    try {
      var v = localStorage.getItem(K);
      if (v === null || v === '') { cur = DEFAULT_ART; return; }
      if (v.indexOf('c:') === 0) { cur = v; return; }
      var n = parseInt(v, 10);
      cur = (n >= 0 && n < ARTS.length) ? n : DEFAULT_ART;
    } catch (e) { cur = 0; }
  }
  function save() { try { localStorage.setItem(K, String(cur)); } catch (e) { } }
  function loadCustoms() {
    try {
      var v = JSON.parse(localStorage.getItem(K_CUSTOM) || '[]');
      customs = Array.isArray(v) ? v.filter(function (c) { return c && c.id; }) : [];
    } catch (e) { customs = []; }
  }
  function saveCustoms() { try { localStorage.setItem(K_CUSTOM, JSON.stringify(customs)); } catch (e) { } }

  /* ---------- 本机图片仓库：优先 IndexedDB，降级 dataURL ---------- */
  function hasIDB() { return !!(window.indexedDB || globalThis.indexedDB); }
  function openDB() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      var req = globalThis.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error || new Error('本机图片仓库打开失败')); };
    });
    return dbp;
  }
  function idb(mode, id, val) {
    return openDB().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(STORE, mode), st = tx.objectStore(STORE);
        var r;
        if (mode === 'readwrite' && val === undefined) r = st.delete(id);
        else if (mode === 'readwrite') r = st.put(val, id);
        else r = st.get(id);
        var out;
        if (r && r.onsuccess !== undefined) r.onsuccess = function () { out = r.result; };
        tx.oncomplete = function () { res(out); };
        tx.onerror = function () { rej(tx.error || new Error('本机图片仓库写入失败')); };
        tx.onabort = function () { rej(tx.error || new Error('本机图片仓库写入中断')); };
      });
    });
  }
  function toDataURL(file) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(fr.result); };
      fr.onerror = function () { rej(new Error('读取图片失败')); };
      fr.readAsDataURL(file);
    });
  }
  function saveImg(id, file) {
    if (hasIDB()) return idb('readwrite', id, file);
    return toDataURL(file).then(function (u) { localStorage.setItem('cy_web_visual_img_' + id, u); });
  }
  function loadImg(id) {
    if (!hasIDB()) return Promise.resolve(localStorage.getItem('cy_web_visual_img_' + id) || null);
    return idb('readonly', id).then(function (blob) { return blob ? URL.createObjectURL(blob) : null; });
  }
  function delImg(id) {
    if (!hasIDB()) { try { localStorage.removeItem('cy_web_visual_img_' + id); } catch (e) { } return Promise.resolve(); }
    return idb('readwrite', id);
  }
  function getImgUrl(id) {
    if (objUrls[id]) return Promise.resolve(objUrls[id]);
    return loadImg(id).then(function (u) { if (u) objUrls[id] = u; return u || null; })
      .catch(function () { return null; });
  }
  function release(id) {
    if (objUrls[id] && objUrls[id].indexOf('blob:') === 0) {
      try { URL.revokeObjectURL(objUrls[id]); } catch (e) { }
    }
    delete objUrls[id];
  }

  /* ---------- 当前壁纸解析 ---------- */
  function resolveArt(sel) {
    if (typeof sel !== 'string') {
      var a = ARTS[sel];
      if (!a || !a.file) return Promise.resolve(null);
      return Promise.resolve({ url: a.file, name: a.name, tag: a.tag, idx: sel, sel: String(sel) });
    }
    var id = sel.slice(2);
    var meta = customs.find(function (c) { return c.id === id; });
    if (!meta) return Promise.resolve(null);
    return getImgUrl(id).then(function (u) {
      return u ? { url: u, name: meta.name, tag: 'CUSTOM', ckey: sel, sel: sel } : null;
    });
  }

  function apply() {
    return resolveArt(cur).then(function (a) {
      /* 无效选择（如自定义图被清除）自动回落到空白 */
      if (!a && cur !== 0) { cur = DEFAULT_ART; save(); }
      var blank = !a;
      document.documentElement.dataset.wallpaper = blank ? 'blank' : 'art';
      var css = blank ? 'none' : 'url("' + a.url + '")';
      var layer = document.querySelector('#artLayer .art-img');
      if (layer) layer.style.backgroundImage = css;
      var hero = $('heroArt');
      if (hero) hero.style.backgroundImage = css;
      var cap = $('heroArtTag');
      if (cap) cap.textContent = blank ? 'BLANK / 空白背景' : a.tag + ' / ' + a.name;
      var info = $('artCurrent');
      if (info) info.textContent = blank ? '当前：空白背景（默认 · 不加载任何图片）' : '当前：' + a.name;
      document.querySelectorAll('#artPicker .art-cell').forEach(function (el) {
        el.classList.toggle('on', el.dataset.sel === String(cur));
      });
    });
  }

  /* ---------- 图鉴 ---------- */
  function renderPicker() {
    var box = $('artPicker');
    if (!box) return;
    var html = ARTS.map(function (a, i) {
      var blank = !a.file;
      return '<button type="button" class="art-cell' + (blank ? ' art-cell-blank' : '') +
        (i === cur ? ' on' : '') + '" data-visual="pick" data-idx="' + i + '" data-sel="' + i + '" title="' + esc(a.name) + '">' +
        '<span class="art-cell-img"' + (blank ? '' : ' style="background-image:url(\'' + a.file + '\')"') + '></span>' +
        '<span class="art-cell-no">' + pad(i) + '</span>' +
        '<span class="art-cell-name">' + esc(a.name) + '</span></button>';
    }).join('');
    html += customs.map(function (c) {
      var sel = 'c:' + c.id;
      return '<button type="button" class="art-cell art-cell-custom' + (sel === cur ? ' on' : '') +
        '" data-visual="pickCustom" data-cid="' + esc(c.id) + '" data-sel="' + esc(sel) + '" title="' + esc(c.name) + '">' +
        '<span class="art-cell-img"></span>' +
        '<b class="art-cell-del" data-visual="delCustom" data-cid="' + esc(c.id) + '" title="删除这张本地壁纸">×</b>' +
        '<span class="art-cell-no">C</span>' +
        '<span class="art-cell-name">' + esc(c.name) + '</span></button>';
    }).join('');
    box.innerHTML = html;
    /* 自定义缩略图异步填充，不阻塞界面 */
    customs.forEach(function (c) {
      getImgUrl(c.id).then(function (u) {
        if (!u) return;
        var el = box.querySelector('[data-sel="c:' + c.id + '"] .art-cell-img');
        if (el) el.style.backgroundImage = 'url("' + u + '")';
      });
    });
  }

  function lightbox() {
    resolveArt(cur).then(function (a) {
      if (!a) { toast('当前为空白背景，无大图可查看'); return; }
      var label = a.ckey
        ? '[CUSTOM] &nbsp;' + esc(a.name)
        : '[' + pad(a.idx) + ' / ' + BUILTIN.length + '] &nbsp;' + esc(a.tag) + ' · ' + esc(a.name);
      var box = document.createElement('div');
      box.className = 'art-lightbox';
      box.innerHTML = '<div class="art-lb-inner">' +
        '<img src="' + a.url + '" alt="' + esc(a.name) + '">' +
        '<div class="art-lb-bar"><span>' + label + '</span>' +
        '<button type="button" class="btn ghost sm" data-visual="closeLb">关闭 ×</button></div></div>';
      box.addEventListener('click', function (e) {
        if (e.target === box || (e.target.closest && e.target.closest('[data-visual="closeLb"]'))) box.remove();
      });
      document.body.appendChild(box);
    });
  }

  /* ---------- 自定义壁纸导入（支持一次多张） ---------- */
  function isImage(f) {
    return /^image\//i.test(f.type || '') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(f.name || '');
  }
  function importFiles(fileList) {
    var files = Array.from(fileList || []);
    if (!files.length) return;
    var room = MAX_CUSTOM - customs.length;
    if (room <= 0) { toast('自定义壁纸最多 ' + MAX_CUSTOM + ' 张，请先删除部分'); return; }
    var bad = files.filter(function (f) { return !isImage(f); });
    var use = files.filter(isImage).slice(0, room);
    var skipped = files.length - use.length;
    if (!use.length) { toast('请选择图片文件'); return; }
    Promise.all(use.map(function (f) {
      if (f.size > MAX_SIZE) { toast('已跳过超大图片：' + f.name + '（单张上限 8 MB）'); return Promise.resolve(false); }
      var id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
      return saveImg(id, f).then(function () {
        customs.push({ id: id, name: f.name, size: f.size });
        return true;
      }).catch(function (e) { toast('导入失败：' + f.name + ' · ' + (e && e.message ? e.message : '本机存储不可用')); return false; });
    })).then(function (rs) {
      saveCustoms(); renderPicker();
      var n = rs.filter(Boolean).length;
      toast('已导入 ' + n + ' 张自定义壁纸' +
        (skipped ? '（超出 ' + MAX_CUSTOM + ' 张上限，忽略 ' + (skipped - bad.length) + ' 张）' : '') +
        '，仅保存在本机');
      if (bad.length) toast('已忽略 ' + bad.length + ' 个非图片文件');
    });
  }
  function delCustom(id) {
    var i = customs.findIndex(function (c) { return c.id === id; });
    if (i < 0) return;
    if (cur === 'c:' + id) { cur = 0; save(); }
    customs.splice(i, 1); saveCustoms();
    delImg(id).catch(function () { });
    release(id);
    renderPicker(); apply();
    toast('已删除该本地壁纸');
  }

  /* ---------- 事件 ---------- */
  document.addEventListener('click', function (e) {
    var del = e.target.closest && e.target.closest('[data-visual="delCustom"]');
    if (del) { e.stopPropagation(); delCustom(del.dataset.cid); return; }
    var el = e.target.closest && e.target.closest('[data-visual]');
    if (!el) return;
    var act = el.dataset.visual;
    if (act === 'pick') { cur = Number(el.dataset.idx) || 0; save(); apply(); }
    else if (act === 'pickCustom') { cur = 'c:' + el.dataset.cid; save(); apply(); }
    else if (act === 'preview') lightbox();
    else if (act === 'reset') { cur = DEFAULT_ART; save(); apply(); toast('已恢复默认：重工原画 01'); }
    else if (act === 'import') { var fi = $('customArtFile'); if (fi) fi.click(); }
  });

  function clock() {
    var el = $('heroClock');
    if (!el) return;
    var d = new Date(), p = function (x) { return String(x).padStart(2, '0'); };
    var w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    el.textContent = d.getFullYear() + '.' + p(d.getMonth() + 1) + '.' + p(d.getDate()) +
      '  星期' + w + '  ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function init() {
    load(); loadCustoms();
    renderPicker(); apply(); clock();
    var fi = $('customArtFile');
    if (fi) fi.addEventListener('change', function () { importFiles(fi.files); fi.value = ''; });
    setInterval(clock, 30000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.CyVisual = {
    apply: apply,
    current: function () { return typeof cur === 'number' ? ARTS[cur] : { name: '自定义壁纸' }; },
    isBlank: function () { return cur === 0; },
    count: BUILTIN.length,
    customCount: function () { return customs.length; },
    importFiles: importFiles
  };
})();
