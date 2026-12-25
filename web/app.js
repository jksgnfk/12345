/* ============================================================
 * 宸阳书院报销系统 · 网页版主逻辑
 * 功能对齐小程序 8 个页面：登录 / 首页工作台 / 提交 / 进度 /
 * 历史 / 审核 / 详情 / 公告，另加数据管理与一键导出。
 * 数据：localStorage（元数据）+ IndexedDB（材料文件本体）。
 *      线上部署且 /api/ping 可用时自动进入「多端共享」：单据与公告走 /api/state，
 *      所有打开同一链接的设备共用一份数据；file:// 或纯静态托管自动降级为纯本地。
 *      身份 / 角色 / 密钥 / 未读时间戳始终只留在本机；材料文件本体在共享模式下
 *      会按需上传到本站 /api/file，供其它设备预览与导出真实图片。
 * 依赖：zip.js（window.CyZip）
 * ============================================================ */
(function () {
  'use strict';

  var Z = (typeof window !== 'undefined' && window.CyZip) || {};
  var buildZip = Z.buildZip, unzipStore = Z.unzipStore, toUint8 = Z.toUint8,
      textBuffer = Z.textBuffer, utf8Decode = Z.utf8Decode;

  /* ---------- 口径常量：逐项对齐 utils/store.js ---------- */
  var STAGES = [
    { k: 0, name: '已提交' }, { k: 1, name: '审核中' }, { k: 2, name: '老师已签字' },
    { k: 3, name: '提交至计财处' }, { k: 4, name: '项目已完成' }
  ];
  var MATNAME = {
    invoice: '发票', plan: '策划案（附预算表）', pay: '支付截图', purchase: '商品购买截图',
    proof: '材料证明截图', claim: '领用清单', other: '其他（备用）'
  };
  function mk(key, required, multiple) { return { key: key, required: required, multiple: multiple }; }
  /* 所有材料板块均允许一次选取多份文件（单笔总量仍受 MAX_FILES 约束） */
  var TYPE_MATERIALS = {
    '活动': [mk('invoice', true, true), mk('plan', true, true), mk('pay', true, true), mk('purchase', true, true)],
    '采购': [mk('invoice', true, true), mk('pay', true, true), mk('purchase', true, true)],
    '差旅': [mk('invoice', true, true), mk('pay', true, true), mk('proof', false, true)],
    '培训': [mk('invoice', true, true), mk('plan', false, true), mk('pay', true, true)],
    '其他': [mk('invoice', true, true), mk('pay', false, true)]
  };
  var CLOTHING_MAT = mk('claim', true, true);
  var OTHER_MAT = mk('other', false, true);
  var PAY_METHODS = ['学生付款', '老师工资卡付款', '老师公务卡', '老师对公卡付款', '学校对公账户付款'];
  var TYPES = ['活动', '采购', '差旅', '培训', '其他'];
  var MAX_FILES = 30;   /* 报销端单笔可导入的文件上限 */
  var EXPIRE_MS = 30 * 24 * 3600 * 1000;
  /* 权限密钥只以 SHA-256 摘要形式存在（见下方 KEY_HASH），不保留明文 */
  var K_STATE = 'cy_web_v2_state', K_THEME = 'cy_web_v2_theme';

  function getMaterials(type, clothing) {
    var list = (TYPE_MATERIALS[type] || TYPE_MATERIALS['其他']).slice();
    if (clothing) list.push(CLOTHING_MAT);
    list.push(OTHER_MAT);
    return list;
  }

  /* ---------- 通用工具 ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }
  function sanitize(n) { return String(n || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function fmtMoney(n) { return '¥' + (Number(n) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function fmtDate(ts) {
    if (!ts) return '—';
    var d = new Date(Number(ts)); if (isNaN(d)) return '—';
    var p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(Number(ts)); if (isNaN(d)) return '';
    var p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function dateStr() {
    var d = new Date(), p = function (x) { return String(x).padStart(2, '0'); };
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }
  function guessExt(p) {
    var m = String(p || '').split('?')[0].match(/\.([a-zA-Z0-9]+)$/);
    return m ? m[1].toLowerCase() : 'bin';
  }
  /* OOXML 文档（docx/xlsx/pptx）本质都是 ZIP 容器，文件头同为 PK\x03\x04。
   * 仅凭魔数会把它误判成 .zip，导出时扩展名被改掉导致 Word/WPS 打不开。
   * ZIP 的 local file header 中文件名恒为明文 ASCII，直接扫描特征部件路径即可区分。 */
  function sniffOoxml(buf) {
    var b = toUint8(buf), s = '', step = 0x8000;
    for (var i = 0; i < b.length; i += step) {
      s += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + step, b.length)));
    }
    if (s.indexOf('word/document.xml') >= 0) return { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx', image: false };
    if (s.indexOf('xl/workbook.xml') >= 0 || s.indexOf('xl/worksheets/') >= 0) return { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', image: false };
    if (s.indexOf('ppt/presentation.xml') >= 0) return { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx', image: false };
    return null;
  }
  /* 按文件头判定真实类型：避免声明扩展名与内容不符时，图片被写成 .txt/.bin 而打不开 */
  function sniff(buf) {
    var b = toUint8(buf), n = b.length;
    if (n >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 &&
        b[4] === 0x0D && b[5] === 0x0A && b[6] === 0x1A && b[7] === 0x0A)
      return { mime: 'image/png', ext: 'png', image: true };
    if (n >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF)
      return { mime: 'image/jpeg', ext: 'jpg', image: true };
    if (n >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38)
      return { mime: 'image/gif', ext: 'gif', image: true };
    if (n >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
      return { mime: 'image/webp', ext: 'webp', image: true };
    if (n >= 2 && b[0] === 0x42 && b[1] === 0x4D)
      return { mime: 'image/bmp', ext: 'bmp', image: true };
    if (n >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46)
      return { mime: 'application/pdf', ext: 'pdf', image: false };
    if (n >= 4 && b[0] === 0x50 && b[1] === 0x4B && b[2] === 0x03 && b[3] === 0x04) {
      var oo = sniffOoxml(buf);
      if (oo) return oo;
      return { mime: 'application/octet-stream', ext: 'zip', image: false };
    }
    return null;
  }
  var EXT_MIME = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', pdf: 'application/pdf',
    txt: 'text/plain', csv: 'text/csv', json: 'application/json',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    zip: 'application/zip', bin: 'application/octet-stream'
  };
  function fileType(f, buf) {
    var s = sniff(buf);
    if (s) return s;
    var e = String((f && f.ext) || guessExt((f && (f.path || f.name)) || '')).toLowerCase();
    if (e === 'jpeg') e = 'jpg';
    if (e === 'img' || !e) e = guessExt((f && (f.path || f.name)) || '');
    return {
      mime: EXT_MIME[e] || 'application/octet-stream',
      ext: e || 'bin',
      image: /^(png|jpg|jpeg|gif|webp|bmp|avif)$/.test(e)
    };
  }
  function bytesToBase64(buf) {
    var b = toUint8(buf), s = '';
    for (var i = 0; i < b.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function countMats(r) {
    var n = 0; Object.keys(r.materials || {}).forEach(function (k) { n += (r.materials[k] || []).length; });
    return n;
  }
  /* ---------- 材料补充批次 / 撤回（向后兼容：旧记录无字段时按默认值处理）----------
   * 每份材料带 round：1=首次提交，2=第2次补充…；addedAt/addedBy 记录来源。
   * 单据带 withdrawn（是否已撤回）、withdrawLog（撤回历史）、supplementLog（补充历史）。 */
  function matRound(f) { return Math.max(1, Number(f && f.round) || 1); }
  function nextRound(r) {
    var mx = 1;
    Object.keys(r.materials || {}).forEach(function (k) {
      (r.materials[k] || []).forEach(function (f) { mx = Math.max(mx, matRound(f)); });
    });
    return mx + 1;
  }
  function roundLabel(n) { return n <= 1 ? '首次提交' : ('第' + n + '次补充'); }
  function isWithdrawn(r) { return !!(r && r.withdrawn); }
  /* ---------- 学年归档：9 月 1 日至次年 8 月 31 日为一学年，以起始年命名 ---------- */
  function academicYear(ts) {
    var d = new Date(Number(ts) || Date.now());
    var y = d.getFullYear(), m = d.getMonth() + 1;
    return m >= 9 ? y : y - 1;
  }
  function currentAcademicYear() { return academicYear(Date.now()); }
  /* 已完成的往年单据自动归档只读（当年不归档，便于随时修正） */
  function isArchived(r) {
    if (!r || r.rejected || isWithdrawn(r) || Number(r.stage) < 4) return false;
    return academicYear(r.createdAt) < currentAcademicYear();
  }
  function whoAmI() { return state.user ? state.user.username : (adminOn ? adminName : (state.role ? '审核员' : '登记用户')); }
  function stageLabel(r) {
    if (isWithdrawn(r)) return '已撤回';
    return r.rejected ? '已退回' : (STAGES[r.stage] || STAGES[0]).name;
  }
  function stageTag(r) {
    if (isWithdrawn(r)) return '<span class="tag wd">已撤回</span>';
    return r.rejected ? '<span class="tag rj">已退回</span>'
      : '<span class="tag s' + Math.min(4, Math.max(0, Number(r.stage) || 0)) + '">' + esc(stageLabel(r)) + '</span>';
  }
  /* ---------- 流程时效：单据在当前阶段已滞留天数（只读派生，不落盘） ----------
   * 以 stageLog 中当前阶段的时间戳为准；已完成 / 退回 / 撤回的单据不计滞留。
   * 超过 OVERDUE_DAYS 视为超期，列表标红并显示催办标记。 */
  var OVERDUE_DAYS = 7;
  function staleDays(r) {
    if (!r || isWithdrawn(r) || r.rejected || Number(r.stage) >= 4) return 0;
    var stageAt = 0;
    if (r.stageLog) stageAt = Number(r.stageLog[r.stage] || r.stageLog[0]) || 0;
    if (!stageAt) stageAt = Number(r.createdAt) || 0;
    if (!stageAt) return 0;
    return Math.max(0, Math.floor((Date.now() - stageAt) / 86400000));
  }
  function staleTag(r) {
    var d = staleDays(r);
    if (!d) return '';
    var over = d >= OVERDUE_DAYS;
    return '<span class="stale' + (over ? ' over' : '') + '" title="当前阶段已滞留 ' + d + ' 天">' +
      (over ? '⚠ 滞留 ' + d + ' 天' : '滞留 ' + d + ' 天') + '</span>';
  }
  function genId(p) { return (p || 'R') + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
  function uid(p) { return (p || 'f') + Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
  function sleep0() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function roleLabel(r) { return r === 'admin' ? '最高管理' : (r === 'audit' ? '审核员' : '审核员'); }
  function isAdmin() { return state.role === 'admin' || adminOn; }
  function isAuditor() { return state.role === 'admin' || state.role === 'audit' || adminOn; }

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }
  function copyText(text, okMsg) {
    var fallback = function () {
      var ta = document.createElement('textarea');
      try {
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        ta.remove();
        toast(ok ? okMsg : '复制失败，请手动选中推荐语复制');
      } catch (e) {
        if (ta.parentNode) ta.remove();
        toast('复制失败，请手动选中推荐语复制');
      }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, fallback);
    } else fallback();
  }
  /* ---------- 下载位置：默认桌面（File System Access API） ----------
   * 浏览器不允许网页静默改写系统默认下载目录，因此首次导出时在用户点击的手势内
   * 弹出目录选择（startIn:'desktop' 默认定位桌面），授权后把句柄存入 IndexedDB，
   * 之后所有导出 / 下载直接写入该文件夹；不支持或拒绝授权时降级为浏览器默认下载。 */
  var DIR_PREF_DB = 'cy_web_prefs', DIR_PREF_KEY = 'downloadDir';
  var dirHandle = null, dirPromise = null, dirDeclinedAt = 0, _prefDB = null;
  function fsDirSupported() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'
      && (window.isSecureContext || /^https:$/.test(location.protocol));
  }
  function openPrefDB() {
    return new Promise(function (resolve) {
      if (_prefDB) return resolve(_prefDB);
      if (!('indexedDB' in window)) return resolve(null);
      var req;
      try { req = indexedDB.open(DIR_PREF_DB, 1); } catch (e) { return resolve(null); }
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains('prefs')) d.createObjectStore('prefs');
      };
      req.onsuccess = function () { _prefDB = req.result; resolve(_prefDB); };
      req.onerror = function () { resolve(null); };
      setTimeout(function () { if (!_prefDB) resolve(null); }, 1500);
    });
  }
  function getPref(key) {
    return openPrefDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var r = db.transaction('prefs', 'readonly').objectStore('prefs').get(key);
          r.onsuccess = function () { resolve(r.result || null); };
          r.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    });
  }
  function setPref(key, val) {
    return openPrefDB().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction('prefs', 'readwrite');
          tx.objectStore('prefs').put(val, key);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
        } catch (e) { resolve(); }
      });
    });
  }
  function dirPermission(h, request) {
    if (!h || typeof h.queryPermission !== 'function') return Promise.resolve(true);
    var opt = { mode: 'readwrite' };
    return Promise.resolve(h.queryPermission(opt)).then(function (p) {
      if (p === 'granted') return true;
      if (!request || typeof h.requestPermission !== 'function') return false;
      return Promise.resolve(h.requestPermission(opt)).then(function (q) { return q === 'granted'; });
    }).catch(function () { return false; });
  }
  function renderDownloadStatus() {
    var box = $('dlDirStatus'), quick = $('dlQuickStatus'), btn = $('dlQuickBtn');
    var ok = !!dirHandle;
    var msg = !fsDirSupported()
      ? '当前浏览器不支持指定目录：请在浏览器「设置 → 下载内容 → 位置」把下载目录改成桌面。'
      : (ok ? '已设为「' + (dirHandle.name || '自定义目录') + '」：所有导出与下载直接保存到该文件夹。'
            : '尚未设为桌面：首次导出时会弹出文件夹选择（默认定位桌面），授权一次后长期生效。');
    if (box) { box.textContent = msg; box.classList.toggle('dl-warn', !ok); }
    if (quick) quick.textContent = ok ? '下载位置：' + (dirHandle.name || '自定义目录') : '下载位置：浏览器默认';
    if (btn) btn.textContent = ok ? '更改下载目录' : '设为桌面';
  }
  function loadDownloadDir() {
    if (!fsDirSupported()) { renderDownloadStatus(); return Promise.resolve(); }
    return getPref(DIR_PREF_KEY).then(function (h) {
      if (!h) { renderDownloadStatus(); return; }
      return dirPermission(h, false).then(function (ok) {
        dirHandle = ok ? h : null;
        renderDownloadStatus();
      });
    }).catch(function () { renderDownloadStatus(); });
  }
  function pickDesktopDir(silent) {
    if (!fsDirSupported()) {
      if (!silent) toast('当前浏览器不支持自定义下载目录');
      renderDownloadStatus(); return Promise.resolve(null);
    }
    var p;
    try { p = window.showDirectoryPicker({ id: 'cyDesktop', mode: 'readwrite', startIn: 'desktop' }); }
    catch (e) {
      try { p = window.showDirectoryPicker({ id: 'cyDesktop', mode: 'readwrite' }); }
      catch (e2) { p = Promise.reject(e2); }
    }
    return Promise.resolve(p).then(function (h) {
      return dirPermission(h, true).then(function (ok) {
        if (!ok) { if (!silent) toast('未获得目录写入权限'); return null; }
        dirHandle = h; dirDeclinedAt = 0;
        return setPref(DIR_PREF_KEY, h).then(function () {
          renderDownloadStatus();
          if (!silent) toast('已设为「' + (h.name || '自定义目录') + '」，之后下载直接保存到该文件夹');
          return h;
        });
      });
    }).catch(function () {
      dirDeclinedAt = Date.now();   // 60 秒内不重复弹窗，超时后仍会自动再试
      if (!silent) toast('已取消，仍使用浏览器默认下载位置');
      return null;
    });
  }
  /* 必须在用户点击「导出 / 下载」的手势内调用；download() 会等这个 Promise 完成再写文件 */
  function prepareDownloadDir() {
    if (!fsDirSupported()) return;
    if (dirDeclinedAt) {
      if (Date.now() - dirDeclinedAt < 60000) return;
      dirDeclinedAt = 0;
    }
    if (dirPromise) return;
    if (dirHandle) {
      dirPromise = dirPermission(dirHandle, true).then(function (ok) {
        if (!ok) { dirHandle = null; renderDownloadStatus(); return null; }
        return dirHandle;
      });
      return;
    }
    dirPromise = pickDesktopDir(true).then(function (h) {
      return h;
    });
  }
  function writeToDesktop(h, bytes, name, mime) {
    return h.getFileHandle(name, { create: true }).then(function (fh) {
      return fh.createWritable();
    }).then(function (w) {
      return w.write(new Blob([bytes], { type: mime || 'application/zip' })).then(function () { return w.close(); });
    }).then(function () { return true; });
  }
  function fallbackDownload(bytes, name, mime) {
    var blob = new Blob([bytes], { type: mime || 'application/zip' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  }
  function download(bytes, filename, mime) {
    var name = sanitize(filename || 'download.zip');
    Promise.resolve(dirPromise || Promise.resolve(dirHandle)).then(function (h) {
      if (!h) return null;
      return dirPermission(h, false).then(function (ok) {
        if (!ok) return null;
        return writeToDesktop(h, bytes, name, mime);
      }).catch(function () { return null; });
    }).then(function (done) {
      if (done) { toast('已保存到' + (dirHandle && dirHandle.name ? '「' + dirHandle.name + '」' : '桌面') + '：' + name); return; }
      fallbackDownload(bytes, name, mime);
      toast('本次保存到浏览器默认位置；点「设置 → 下载位置」可固定为桌面');
    }).catch(function () { fallbackDownload(bytes, name, mime); });
  }
  function resetDownloadDir() {
    dirHandle = null; dirPromise = null; dirDeclinedAt = Date.now();
    setPref(DIR_PREF_KEY, null);
    renderDownloadStatus(); toast('已恢复为浏览器默认下载位置');
  }

  /* ---------- 文件仓库：IndexedDB（不可用则降级内存） ---------- */
  var _db = null, _dbReady = false;
  var memFiles = new Map();
  function openDB() {
    return new Promise(function (resolve) {
      if (_dbReady) return resolve(_db);
      if (!('indexedDB' in window)) { _dbReady = true; return resolve(null); }
      var req;
      try { req = indexedDB.open('cy_web_files', 1); }
      catch (e) { _dbReady = true; return resolve(null); }
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
      };
      req.onsuccess = function () { _db = req.result; _dbReady = true; resolve(_db); };
      req.onerror = function () { _dbReady = true; resolve(null); };
      setTimeout(function () { if (!_dbReady) { _dbReady = true; resolve(null); } }, 1500);
    });
  }
  function putFile(key, buf) {
    var b = toUint8(buf);
    return openDB().then(function (db) {
      if (!db) { memFiles.set(key, b); return; }
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction('files', 'readwrite');
          tx.objectStore('files').put(b, key);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { memFiles.set(key, b); resolve(); };
        } catch (e) { memFiles.set(key, b); resolve(); }
      });
    }).then(function () {
      // 共享模式下把文件本体一并送到服务端，其它设备才能预览与导出真实图片
      if (online && online.enabled) shareUpload(key, b).catch(function () { });
    });
  }
  function getFile(key) {
    if (!key) return Promise.resolve(null);
    if (memFiles.has(key)) return Promise.resolve(memFiles.get(key));
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction('files', 'readonly');
          var r = tx.objectStore('files').get(key);
          r.onsuccess = function () { resolve(r.result ? toUint8(r.result) : null); };
          r.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    }).then(function (b) {
      if (b || !online || !online.enabled || !/^[A-Za-z0-9_-]{1,80}$/.test(key)) return b;
      // 本机没有（记录来自其它设备）→ 按 key 向共享服务按需取回真实二进制
      return fetch('./api/file?key=' + encodeURIComponent(key), { cache: 'no-store' })
        .then(function (res) { return res.ok ? res.arrayBuffer() : null; })
        .then(function (ab) {
          if (!ab || !ab.byteLength) return null;
          var u = toUint8(ab);
          memFiles.set(key, u);
          return u;
        }).catch(function () { return null; });
    });
  }
  /* 首次连上共享服务时，把本机已有材料补传一次（覆盖演示数据先于连接生成的情况） */
  function shareUpload(key, b) {
    if (!online || !online.enabled || !/^[A-Za-z0-9_-]{1,80}$/.test(key || '')) return Promise.resolve();
    if (!b || b.length > 8 * 1024 * 1024) return Promise.resolve();
    try {
      return apiFetch('./api/file', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key, data: bytesToBase64(b) }),
        timeoutMs: 120000
      }).catch(function () { });
    } catch (e) { return Promise.resolve(); }
  }
  function shareExistingFiles() {
    if (!online || !online.enabled) return Promise.resolve();
    var jobs = [];
    state.records.forEach(function (r) {
      Object.keys(r.materials || {}).forEach(function (k) {
        (r.materials[k] || []).forEach(function (f) {
          if (!f.key || !/^[A-Za-z0-9_-]{1,80}$/.test(f.key)) return;
          jobs.push(getFile(f.key).then(function (b) {
            return b ? shareUpload(f.key, b) : null;
          }).catch(function () { }));
        });
      });
    });
    return Promise.all(jobs);
  }
  function delFile(key) {
    memFiles.delete(key);
    return openDB().then(function (db) {
      if (!db) return;
      try { db.transaction('files', 'readwrite').objectStore('files').delete(key); } catch (e) { }
    });
  }
  function fileBuffer(f) {
    if (!f) return Promise.resolve(null);
    if (f._buf) return Promise.resolve(f._buf);
    return getFile(f.key).then(function (b) { if (b) f._buf = b; return b || null; });
  }
  function releaseRecordFiles(r) {
    var jobs = [];
    Object.keys(r.materials || {}).forEach(function (k) {
      (r.materials[k] || []).forEach(function (f) { if (f.key) jobs.push(delFile(f.key)); });
    });
    return Promise.all(jobs);
  }

  /* ---------- 状态与持久化 ---------- */
  var state = { records: [], announcements: [], tombs: {}, user: null, role: null, lastRead: 0 };
  var adminOn = false, adminName = '';   // 管理员登录态：由服务端 HttpOnly 会话凭证确认，本机只缓存显示状态
  var adminResetBusy = false;
  var roleUnlockBusy = false;
  var selected = new Set(), auditSelected = new Set(), currentId = null, currentTab = 'work', formFiles = {};
  var pgDone = 0, pgTotal = 1, _modalYes = null;
  var _lastIds = { records: null, announcements: null };
  var workAutoFallback = false;   /* 初始化时因非最高管理落到「我的进度」，管理员态恢复后自动回工作台 */

  function cleanRec(r) {
    return JSON.parse(JSON.stringify(r, function (k, v) { return k === '_buf' ? undefined : v; }));
  }
  /* 自动墓碑：与上次保存的 id 集合比对，捕捉所有删除入口
   * （删除单据 / 清理过期 / 清空 / 重置 / 导入覆盖），让删除也能跨设备传播。 */
  function noteDeletions() {
    var now = Date.now(), recIds = {}, annIds = {};
    state.records.forEach(function (r) { if (r && r.id != null) recIds[String(r.id)] = 1; });
    state.announcements.forEach(function (a) { if (a && a._id != null) annIds[String(a._id)] = 1; });
    if (!online.applying) {
      ['records', 'announcements'].forEach(function (kind) {
        var prev = _lastIds[kind], cur = kind === 'records' ? recIds : annIds;
        if (!prev) return;
        Object.keys(prev).forEach(function (id) {
          if (!cur[id] && !state.tombs[id]) state.tombs[id] = now;
        });
      });
    }
    _lastIds.records = recIds; _lastIds.announcements = annIds;
  }
  function saveState() {
    noteDeletions();
    try {
      localStorage.setItem(K_STATE, JSON.stringify({
        version: 3,
        records: state.records.map(cleanRec),
        announcements: state.announcements,
        tombs: state.tombs,
        user: state.user, role: state.role, lastRead: state.lastRead
      }));
    } catch (e) { toast('本地存储写入失败：' + (e && e.message ? e.message : '容量不足')); }
    if (!online.applying) online.localVersion = (online.localVersion || 0) + 1;
    scheduleOnlinePush();
  }
  function loadState() {
    var raw = null;
    try { raw = localStorage.getItem(K_STATE); } catch (e) { }
    if (!raw) return false;
    try {
      var s = JSON.parse(raw);
      state.records = Array.isArray(s.records) ? s.records : [];
      state.announcements = Array.isArray(s.announcements) ? s.announcements : [];
      state.tombs = (s.tombs && typeof s.tombs === 'object') ? s.tombs : {};
      state.user = s.user || null;
      state.role = s.role || null;
      state.lastRead = Number(s.lastRead) || 0;
      return true;
    } catch (e) { return false; }
  }

  /* ---------- 权限密钥：前端仅保存摘要，界面与源码均不出现明文 ----------
   * 报销端权限已统一：审核 / 全部历史 / 删除项目 / 管理员登录均用同一把密钥，
   * 摘要一致，keyRole 优先判为 admin，一次解锁即最高管理并换票放行全部功能。 */
  var KEY_HASH = {
    admin: 'e2cc1194785e6353b454b81a6c5fe21957fe080c7c9048703831c3201137cf77',
    audit: 'e2cc1194785e6353b454b81a6c5fe21957fe080c7c9048703831c3201137cf77'
  };
  /* 同步 SHA-256（纯 JS，file:// 下也可用）：把输入与本地摘要比对，避免明文落盘 */
  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function rotr32(x, n) { return (x >>> n) | (x << (32 - n)); }
  function sha256(msg) {
    var bytes = [], i, t;
    /* 直接接受二进制缓冲区（用于文件内容比对）；字符串仍按 UTF-8 处理 */
    if (msg && typeof msg === 'object' && typeof msg.length === 'number' &&
        (msg instanceof Uint8Array || Object.prototype.toString.call(msg) === '[object Uint8Array]')) {
      for (i = 0; i < msg.length; i++) bytes.push(msg[i]);
    } else {
      var raw = unescape(encodeURIComponent(String(msg || '')));
      for (i = 0; i < raw.length; i++) bytes.push(raw.charCodeAt(i) & 255);
    }
    var bits = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    bytes.push(0, 0, 0, 0);
    bytes.push((bits >>> 24) & 255, (bits >>> 16) & 255, (bits >>> 8) & 255, bits & 255);
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
             0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    for (var off = 0; off < bytes.length; off += 64) {
      var w = new Array(64);
      for (t = 0; t < 16; t++) {
        w[t] = ((bytes[off + 4 * t] << 24) | (bytes[off + 4 * t + 1] << 16) |
                (bytes[off + 4 * t + 2] << 8) | bytes[off + 4 * t + 3]) >>> 0;
      }
      for (t = 16; t < 64; t++) {
        var s0 = rotr32(w[t - 15], 7) ^ rotr32(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        var s1 = rotr32(w[t - 2], 17) ^ rotr32(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (t = 0; t < 64; t++) {
        var S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        var ch = (e & f) ^ ((~e) & g);
        var t1 = (h + S1 + ch + K256[t] + w[t]) >>> 0;
        var S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(function (x) { return ('00000000' + x.toString(16)).slice(-8); }).join('');
  }
  function keyRole(input) {
    var h = sha256(String(input || '').trim());
    if (h === KEY_HASH.admin) return 'admin';
    if (h === KEY_HASH.audit) return 'audit';
    return null;
  }

  /* ---------- 演示数据清理：一次性移除历史遗留的演示单据 / 公告 ---------- */
  var DEMO_REC_IDS = {
    R20261028001: 1, R20261101002: 1, R20261102003: 1,
    R20261103004: 1, R20261104005: 1, R20261105006: 1
  };
  function isDemoRec(r) {
    if (!r) return false;
    if (DEMO_REC_IDS[String(r.id)]) return true;
    var mats = r.materials || {};
    return Object.keys(mats).some(function (k) {
      return (mats[k] || []).some(function (f) {
        return f && String(f.fileID || '').indexOf('demo://') === 0;
      });
    });
  }
  function isDemoAnn(a) { return !!a && /^A_DEMO_/.test(String(a._id || '')); }
  /* 返回是否清理了内容；调用方负责 saveState()，墓碑会把删除同步到其它设备 */
  function stripDemoData() {
    var removed = [], now = Date.now();
    state.records = state.records.filter(function (r) {
      if (isDemoRec(r)) { removed.push(String(r.id)); return false; }
      return true;
    });
    state.announcements = state.announcements.filter(function (a) {
      if (isDemoAnn(a)) { removed.push(String(a._id)); return false; }
      return true;
    });
    if (!removed.length) return false;
    removed.forEach(function (id) { state.tombs[id] = now; });
    selected.clear();
    return true;
  }

  /* ---------- 筛选 ----------
   * 统一按提交时间倒序的快照，避免多处重复 slice+sort。 */
  function sortedRecords() {
    return state.records.slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }
  /* ---------- 筛选条件记忆（本机 localStorage，按模块独立） ----------
   * 只记忆筛选控件的取值，不记忆数据；动态下拉（部门/阶段/类型）的选项由渲染函数填充，
   * 恢复时若选项尚不存在则保留待下次填充后再套用。 */
  var K_FILTER = 'cy_web_v2_filters';
  var FILTER_IDS = ['wSearch', 'wStage', 'wType', 'hSearch', 'hFilter', 'hYear', 'aFilter'];
  function filterState() {
    try { var s = JSON.parse(localStorage.getItem(K_FILTER) || 'null'); if (s && typeof s === 'object') return s; } catch (e) { }
    return {};
  }
  function filterSaveOne(id) {
    var el = $(id); if (!el) return;
    var s = filterState(); s[id] = el.value;
    try { localStorage.setItem(K_FILTER, JSON.stringify(s)); } catch (e) { }
  }
  function filterRestore() {
    var s = filterState();
    FILTER_IDS.forEach(function (id) {
      var el = $(id);
      if (el && Object.prototype.hasOwnProperty.call(s, id)) {
        /* 静态下拉（hFilter/aFilter）选项恒定，可直接套用；动态下拉若当前无该选项则跳过，
         * 由 initFormSelects 填充后再次调用本函数补齐。 */
        if (el.tagName === 'SELECT' && s[id] !== '' && !el.querySelector('option[value="' + String(s[id]).replace(/"/g, '') + '"]')) return;
        el.value = s[id];
      }
    });
  }
  function filterClear() {
    try { localStorage.removeItem(K_FILTER); } catch (e) { }
    FILTER_IDS.forEach(function (id) { var el = $(id); if (el && el.tagName === 'INPUT') el.value = ''; });
    filterRestore();
    if (window.CyCalendar && window.CyCalendar.clearFilters) window.CyCalendar.clearFilters();
    renderAll();
    toast('各页筛选条件已重置');
  }
  function workFiltered() {
    var q = ($('wSearch').value || '').trim().toLowerCase();
    var st = $('wStage').value, ty = $('wType').value;
    return state.records.filter(function (r) {
      if (isWithdrawn(r)) return false;
      if (st !== '' && String(r.stage) !== st) return false;
      if (ty !== '' && r.type !== ty) return false;
      if (!q) return true;
      return [r.reason, r.name, r.id, r.dept, r.academy].join(' ').toLowerCase().includes(q);
    });
  }
  function histFiltered() {
    var q = ($('hSearch').value || '').trim().toLowerCase(), f = $('hFilter').value;
    var yr = $('hYear') ? $('hYear').value : 'all';
    return sortedRecords().filter(function (r) {
      if (yr !== 'all' && String(academicYear(r.createdAt)) !== yr) return false;
      if (f === 'wd') return isWithdrawn(r);
      if (f === 'ing' && (isWithdrawn(r) || r.rejected || r.stage >= 4)) return false;
      if (f === 'done' && (isWithdrawn(r) || r.rejected || r.stage < 4)) return false;
      if (f === 'rej' && !r.rejected) return false;
      if (q) {
        var hay = [r.id, r.name, r.reason, r.type, r.academy, r.dept, r.payMethod].filter(Boolean).join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }
  function auditFiltered() {
    var f = $('aFilter').value;
    return sortedRecords().filter(function (r) {
      if (isWithdrawn(r)) return false;
      if (f === 'ing') return !r.rejected && r.stage < 4;
      if (f === 'done') return !r.rejected && r.stage >= 4;
      if (f === 'rej') return !!r.rejected;
      return true;
    });
  }
  function currentExportList() {
    if (currentTab === 'work') return workFiltered();
    if (currentTab === 'history') return histFiltered();
    if (currentTab === 'audit') return auditFiltered();
    return state.records.slice();
  }
  function trackList() {
    var u = state.user ? state.user.username : '';
    return sortedRecords().filter(function (r) { return (r.userId || r.name || '') === u; });
  }

  /* ---------- 渲染 ---------- */
  function statHtml(k, v, c) {
    return '<div class="stat"><div class="k">' + esc(k) + '</div><div class="v ' + (c || '') + '">' + esc(v) + '</div></div>';
  }
  function workStatsHtml(list) {
    var total = list.reduce(function (n, r) { return n + (Number(r.total) || 0); }, 0);
    return statHtml('单据总数', String(list.length)) +
      statHtml('报销总额', fmtMoney(total), 'c') +
      statHtml('流转中', String(list.filter(function (r) { return !r.rejected && r.stage < 4; }).length)) +
      statHtml('已完成', String(list.filter(function (r) { return !r.rejected && r.stage >= 4; }).length));
  }
  function histStatsHtml(list) {
    var total = list.reduce(function (n, r) { return n + (Number(r.total) || 0); }, 0);
    return statHtml('全部单据', String(list.length)) +
      statHtml('报销总额', fmtMoney(total), 'c') +
      statHtml('已完成', String(list.filter(function (r) { return !r.rejected && r.stage >= 4; }).length)) +
      statHtml('已退回', String(list.filter(function (r) { return !!r.rejected; }).length));
  }
  function auditStatsHtml(list) {
    var act = list.filter(function (r) { return !isWithdrawn(r); });
    return statHtml('审核中', String(act.filter(function (r) { return !r.rejected && r.stage >= 1; }).length)) +
      statHtml('已签字', String(act.filter(function (r) { return !r.rejected && r.stage >= 2; }).length)) +
      statHtml('计财处', String(act.filter(function (r) { return !r.rejected && r.stage >= 3; }).length)) +
      statHtml('已完成', String(act.filter(function (r) { return !r.rejected && r.stage >= 4; }).length), 'c');
  }
  function rowHtml(r, opts) {
    var o = opts || {}, h = '<tr data-id="' + esc(r.id) + '">';
    if (o.checkbox) {
      var sel = o.selSet || selected;
      h += '<td class="c-check" data-label="选择"><input type="checkbox" class="rowchk' + (o.selSet ? ' achk' : '') + '" data-id="' + esc(r.id) + '" ' + (sel.has(r.id) ? 'checked' : '') + '></td>';
    }
    h += '<td data-label="报销事由"><div>' + esc(r.reason) + '</div><div class="t-sub">' + esc(r.id) + '</div></td>' +
      '<td data-label="提交人"><div>' + esc(r.name) + '</div><div class="t-sub">' + esc(r.dept || '—') + '</div></td>' +
      '<td data-label="类型">' + esc(r.type || '—') + '</td>' +
      '<td data-label="金额"><span class="money">' + fmtMoney(r.total) + '</span></td>' +
      '<td data-label="阶段">' + stageTag(r) + (o.showStale ? '<div>' + staleTag(r) + '</div>' : '') + '</td>' +
      '<td data-label="材料">' + countMats(r) + ' 份</td>';
    if (o.showTime) h += '<td data-label="提交时间">' + fmtDate(r.createdAt) + '</td>';
    h += '<td class="c-act" data-label="操作">' +
      '<button class="btn primary sm" data-act="open" data-id="' + esc(r.id) + '">详情</button> ' +
      (o.copy ? '<button class="btn ghost sm" data-act="copyRec" data-id="' + esc(r.id) + '">复制新建</button> ' : '') +
      '<button class="btn ghost sm" data-act="exp1" data-id="' + esc(r.id) + '">导出</button></td></tr>';
    return h;
  }
  function recCardHtml(r) {
    var filled = r.rejected ? 0 : (Number(r.stage) || 0);
    var segs = STAGES.slice(0, 4).map(function (s, i) {
      return '<div class="seg ' + (i < filled ? (r.rejected ? 'rj' : 'on') : '') + '"></div>';
    }).join('');
    return '<div class="rec-card" data-act="open" data-id="' + esc(r.id) + '">' +
      '<div class="rc-hd"><div><div class="rc-t">' + esc(r.reason) + '</div>' +
      '<div class="rc-m">' + esc(r.id) + ' · ' + esc(r.type) + ' · ' + fmtMoney(r.total) + ' · ' + fmtDate(r.createdAt) + '</div></div>' + stageTag(r) + '</div>' +
      (r.rejected ? '<div class="rej" style="margin-top:10px">退回原因：' + esc(r.rejectReason || '未填写') + '</div>' : '') +
      '<div class="segs">' + segs + '</div></div>';
  }
  function renderHeader() {
    var b = $('roleBadge');
    if (adminOn) { b.textContent = '管理员 · ' + adminName; b.className = 'badge ok'; }
    else if (isAdmin()) { b.textContent = '最高管理'; b.className = 'badge ok'; }
    else if (state.role === 'audit') { b.textContent = '审核员'; b.className = 'badge info'; }
    else { b.textContent = state.user ? '已登记' : '游客'; b.className = 'badge'; }
    $('userBtn').textContent = state.user ? (state.user.username + ' · 切换') : '身份登记';
    var ab = $('adminBtn');
    if (ab) ab.textContent = adminOn ? (adminName + ' · 退出管理') : '管理员登录';
  }
  function unreadCount() {
    var lr = state.lastRead || 0;
    return state.announcements.filter(function (a) { return (a.updatedAt || a.createdAt || 0) > lr; }).length;
  }
  function renderBadges() {
    $('annDot').hidden = unreadCount() === 0;
    var nd = $('noticeDot'); if (nd) nd.hidden = noticeUnreadCount() === 0;
    var td = $('todoDot'); if (td) td.hidden = todoItems().length === 0;
  }

  /* ---------- 站内通知中心 ----------
   * 通知完全从单据事件日志派生（退回 / 阶段推进 / 重新提交 / 材料补充），
   * 事件本身已随 state 跨设备同步，因此无需新增落盘字段、无需服务端改动。
   * 已读水位只存本机 localStorage，按"当前身份 + 全局"两个维度记录。 */
  var K_NOTICE = 'cy_web_v2_notice';
  function noticeState() {
    try { var s = JSON.parse(localStorage.getItem(K_NOTICE) || 'null'); if (s && typeof s === 'object') return s; } catch (e) { }
    return {};
  }
  function noticeWatermark() {
    var s = noticeState();
    return Number(s[whoAmI()] || s.__all__ || 0) || 0;
  }
  function noticeMarkRead() {
    var s = noticeState(); s[whoAmI()] = Date.now();
    try { localStorage.setItem(K_NOTICE, JSON.stringify(s)); } catch (e) { }
    renderBadges();
  }
  function noticeEvents() {
    var me = state.user ? state.user.username : '';
    var out = [];
    state.records.forEach(function (r) {
      var mine = me && ((r.userId || r.name || '') === me);
      (auditEventsOf(r) || []).forEach(function (x) {
        /* 只保留与提交人相关的"结果类"事件：退回、阶段推进、重新提交、材料补充；
         * 提交/撤回/删除材料由本人操作，不产生通知。审核员与最高管理看到全部单据的结果事件。 */
        if (x.kind !== 'reject' && x.kind !== 'stage' && x.kind !== 'resubmit' && x.kind !== 'supplement') return;
        if (!isAuditor() && !mine) return;
        out.push({ id: r.id, reason: r.reason || '单据', at: x.at, kind: x.kind, text: x.text, by: x.by });
      });
      /* @ 提及：被提及者收到协作提醒 */
      if (me) {
        (r.comments || []).forEach(function (c) {
          if (c.atWho === me && c.by !== me) {
            out.push({ id: r.id, reason: r.reason || '单据', at: c.at, kind: 'mention', text: c.by + ' 在评论中 @ 了你：' + (c.text || ''), by: c.by });
          }
        });
      }
    });
    out.sort(function (a, b) { return b.at - a.at; });
    return out;
  }
  function noticeUnreadCount() {
    var wm = noticeWatermark();
    return noticeEvents().filter(function (n) { return Number(n.at) > wm; }).length;
  }
  var NOTICE_KIND = { reject: '退回', stage: '进展', resubmit: '重提', supplement: '补充', mention: '提及' };
  function openNoticeCenter() {
    var list = noticeEvents().slice(0, 80), wm = noticeWatermark();
    var body = list.length ? '<div class="notice-list">' + list.map(function (n) {
      var unread = Number(n.at) > wm;
      return '<div class="notice-item ' + (unread ? 'unread' : '') + '" data-act="noticeJump" data-id="' + esc(n.id) + '">' +
        '<div class="nt-t">' + esc(n.text) + '<span class="nt-tag">' + esc(NOTICE_KIND[n.kind] || '消息') + '</span></div>' +
        '<div class="nt-m">' + esc(n.reason) + ' · ' + esc(fmtTime(n.at)) + (n.by ? ' · ' + esc(n.by) : '') + '</div></div>';
    }).join('') + '</div>' : '<div class="empty">暂无消息。单据被退回、流程推进或材料补充后，会在这里出现。</div>';
    $('modalTitle').textContent = '站内消息（' + noticeUnreadCount() + ' 条未读）';
    $('modalBody').innerHTML = body;
    $('modalFoot').innerHTML = '<button class="btn ghost sm" data-act="modalClose">关闭</button>' +
      '<button class="btn primary sm" data-act="noticeRead">全部标为已读</button>';
    openModal();
  }
  function noticeJump(id) { closeModal(); switchTab(isAuditor() ? 'audit' : 'track'); openDrawer(id, isAuditor() ? 'audit' : 'track'); }

  /* ---------- 待办聚合入口 ----------
   * 待我审核（审核员/最高管理）+ 我的退回待改 + 我的已撤回待重提。
   * 数量从单据状态实时派生，不落盘。 */
  function todoItems() {
    var me = state.user ? state.user.username : '', out = [];
    if (isAuditor()) {
      var audit = sortedRecords().filter(function (r) { return !isWithdrawn(r) && !r.rejected && Number(r.stage) < 4; });
      if (audit.length) out.push({ label: '待我审核', kind: 'audit', list: audit });
    }
    if (me) {
      var mine = sortedRecords().filter(function (r) { return (r.userId || r.name || '') === me; });
      var rej = mine.filter(function (r) { return r.rejected && !isWithdrawn(r); });
      if (rej.length) out.push({ label: '退回待改', kind: 'reject', list: rej });
      var wd = mine.filter(function (r) { return isWithdrawn(r); });
      if (wd.length) out.push({ label: '已撤回待重提', kind: 'withdraw', list: wd });
    }
    return out;
  }
  function todoTotal() { return todoItems().reduce(function (n, g) { return n + g.list.length; }, 0); }
  function openTodoCenter() {
    var groups = todoItems();
    var body = groups.length ? groups.map(function (g) {
      return '<div class="nt-t" style="margin:6px 0">' + esc(g.label) + ' · ' + g.list.length + ' 条</div>' +
        '<div class="notice-list">' + g.list.slice(0, 40).map(function (r) {
          return '<div class="notice-item" data-act="noticeJump" data-id="' + esc(r.id) + '">' +
            '<div class="nt-t">' + esc(r.reason) + '</div>' +
            '<div class="nt-m">' + esc(r.id) + ' · ' + esc(fmtMoney(r.total)) + ' · ' + esc(stageLabel(r)) + '</div></div>';
        }).join('') + '</div>';
    }).join('') : '<div class="empty">当前没有待办事项。</div>';
    $('modalTitle').textContent = '待我处理（' + todoTotal() + ' 条）';
    $('modalBody').innerHTML = body;
    $('modalFoot').innerHTML = '<button class="btn ghost sm" data-act="modalClose">关闭</button>';
    openModal();
  }
  /* ---------- 全局跨模块搜索：报销单据 / 行事历项目 / 配套材料 / 公告 ----------
   * 只读检索，结果带模块标签；点击跳转到对应模块并打开详情。数据量小，前端即时匹配。 */
  var GLOBAL_SEARCH_KIND = { rec: '报销单', cal: '行事历', mat: '配套材料', ann: '公告' };
  function globalSearch(q) {
    q = String(q || '').trim().toLowerCase();
    if (!q) return [];
    var out = [];
    /* 报销单据 */
    state.records.forEach(function (r) {
      var hay = [r.id, r.reason, r.name, r.dept, r.type, r.payMethod, r.note].filter(Boolean).join(' ').toLowerCase();
      if (hay.indexOf(q) >= 0) out.push({ kind: 'rec', id: r.id, title: r.reason || '报销单', sub: r.id + ' · ' + esc(r.name || '') + ' · ' + fmtMoney(r.total), at: r.createdAt });
    });
    /* 行事历项目与配套材料（只读快照） */
    var snap = null;
    try { snap = window.CyCalendar && window.CyCalendar.snapshot ? window.CyCalendar.snapshot() : null; } catch (e) { snap = null; }
    if (snap) {
      (snap.items || []).forEach(function (x) {
        var hay = [x.id, x.title, x.reason, x.name, x.dept, x.status].filter(Boolean).join(' ').toLowerCase();
        if (hay.indexOf(q) >= 0) out.push({ kind: 'cal', id: x.id, title: x.title || x.reason || '行事历项目', sub: (x.dept || '') + ' · ' + stageTextCal(x.status), at: x.createdAt });
      });
      (snap.materials || []).forEach(function (x) {
        var hay = [x.id, x.name, x.filename, x.dept, x.category, x.title].filter(Boolean).join(' ').toLowerCase();
        if (hay.indexOf(q) >= 0) out.push({ kind: 'mat', id: x.id, title: x.name || x.filename || '配套材料', sub: (x.dept || '') + ' · ' + (x.category || ''), at: x.createdAt });
      });
    }
    /* 公告 */
    (state.announcements || []).forEach(function (a) {
      var hay = [a.title, a.content].filter(Boolean).join(' ').toLowerCase();
      if (hay.indexOf(q) >= 0) out.push({ kind: 'ann', id: a._id, title: a.title || '公告', sub: fmtTime(a.updatedAt || a.createdAt), at: a.updatedAt || a.createdAt });
    });
    out.sort(function (a, b) { return (Number(b.at) || 0) - (Number(a.at) || 0); });
    return out.slice(0, 100);
  }
  function stageTextCal(s) { return s === 'approved' ? '已通过' : s === 'rejected' ? '已驳回' : s === 'pending' ? '待受理' : (s || ''); }
  function openSearchCenter() {
    $('modalTitle').textContent = '全站搜索';
    $('modalBody').innerHTML =
      '<div class="frow"><input class="fin" id="gSearchInput" placeholder="输入事由 / 姓名 / 部门 / 编号 / 文件名 / 公告标题" autocomplete="off" value="' + esc(window.__gSearchQ || '') + '"></div>' +
      '<div id="gSearchResult" class="notice-list" style="margin-top:10px"></div>';
    $('modalFoot').innerHTML = '<button class="btn ghost sm" data-act="modalClose">关闭</button>';
    openModal();
    var input = $('gSearchInput');
    if (input) { input.focus(); input.addEventListener('input', renderSearchResults); }
    renderSearchResults();
  }
  function renderSearchResults() {
    var box = $('gSearchResult'); if (!box) return;
    var input = $('gSearchInput'), q = input ? input.value : '';
    window.__gSearchQ = q;
    var list = globalSearch(q);
    if (!q.trim()) { box.innerHTML = '<div class="empty">输入关键词，跨报销单 / 行事历 / 配套材料 / 公告检索。</div>'; return; }
    if (!list.length) { box.innerHTML = '<div class="empty">没有匹配结果。</div>'; return; }
    box.innerHTML = list.map(function (x) {
      return '<div class="notice-item" data-act="searchJump" data-kind="' + x.kind + '" data-id="' + esc(x.id) + '">' +
        '<div class="nt-t">' + esc(x.title) + '<span class="nt-tag">' + esc(GLOBAL_SEARCH_KIND[x.kind] || x.kind) + '</span></div>' +
        '<div class="nt-m">' + esc(x.sub) + '</div></div>';
    }).join('');
  }
  function searchJump(kind, id) {
    closeModal();
    if (kind === 'rec') { switchTab(isAuditor() ? 'audit' : 'track'); openDrawer(id, isAuditor() ? 'audit' : 'track'); }
    else if (kind === 'cal') {
      switchTab('calaudit');
      var q = $('calAuditQ'); if (q) { q.value = id; q.dispatchEvent(new Event('input', { bubbles: true })); }
    }
    else if (kind === 'mat') {
      switchTab('calaudit');
      setTimeout(function () {
        var q = $('matAuditQ') || $('calAuditQ');
        if (q) { q.value = id; q.dispatchEvent(new Event('input', { bubbles: true })); }
      }, 50);
    }
    else if (kind === 'ann') { switchTab('announce'); }
  }
  /* 工作台仅最高管理可见：入口与页面同步收起；若非管理员仍停留在该页则转回「我的进度」 */
  function applyWorkVisibility() {
    var ok = isAdmin();
    var btn = document.querySelector('.tab[data-tab="work"]');
    var page = $('page-work');
    if (btn) btn.hidden = !ok;
    if (page && !ok) page.hidden = true;
    if (!ok && currentTab === 'work') switchTab('track');
  }
  function renderWork() {
    var rows = workFiltered();
    $('workStats').innerHTML = workStatsHtml(state.records);
    $('workTbody').innerHTML = rows.map(function (r) { return rowHtml(r, { checkbox: true, showTime: true }); }).join('');
    $('workEmpty').hidden = rows.length > 0;
    $('wSelCount').textContent = '已选 ' + selected.size + ' 条';
    var vis = rows.filter(function (r) { return selected.has(r.id); }).length;
    $('wSelectAll').checked = rows.length > 0 && vis === rows.length;
    $('wSelectAll').indeterminate = vis > 0 && vis < rows.length;
  }
  function renderSubmit() {
    var list = trackList();
    $('mySubmitList').innerHTML = list.length ? list.slice(0, 8).map(function (r) {
      return '<div class="rec-card" data-act="open" data-id="' + esc(r.id) + '">' +
        '<div class="rc-hd"><div class="rc-t">' + esc(r.reason) + '</div>' + stageTag(r) + '</div>' +
        '<div class="rc-m">' + fmtMoney(r.total) + ' · ' + fmtDate(r.createdAt) + '</div></div>';
    }).join('') : '<div class="hint">暂无提交记录，填写左侧表单后即可创建。</div>';
  }
  function renderTrack() {
    var list = trackList();
    $('trackSub').textContent = state.user
      ? ('当前身份：' + state.user.username + ' · 共 ' + list.length + ' 条单据')
      : '尚未登记身份，请先点击右上角「身份登记」。';
    $('trackList').innerHTML = list.map(recCardHtml).join('');
    $('trackEmpty').textContent = state.user ? '暂无单据，请先到「提交报销」创建。' : '请先点击右上角「身份登记」后再查看进度。';
    $('trackEmpty').hidden = list.length > 0;
  }
  function renderHistory() {
    var ok = isAdmin();
    $('historyLock').hidden = ok;
    $('historyBody').hidden = !ok;
    if (!ok) return;
    var all = sortedRecords();
    var ys = $('hYear');
    if (ys) {
      var years = {}, cur = 'all';
      if (ys.value) cur = ys.value;
      all.forEach(function (r) { years[academicYear(r.createdAt)] = 1; });
      var ykeys = Object.keys(years).sort().reverse();
      ys.innerHTML = '<option value="all">全部学年</option>' + ykeys.map(function (y) {
        return '<option value="' + y + '">' + y + ' 学年' + (Number(y) === currentAcademicYear() ? '（当前）' : '（归档）') + '</option>';
      }).join('');
      ys.value = ykeys.indexOf(cur) >= 0 || cur === 'all' ? cur : 'all';
    }
    var rows = histFiltered();
    $('histStats').innerHTML = histStatsHtml(all);
    $('histTbody').innerHTML = rows.map(function (r) { return rowHtml(r, { checkbox: false, showTime: true, copy: true }); }).join('');
    $('histEmpty').hidden = rows.length > 0;
  }
  function renderAudit() {
    var ok = isAuditor();
    $('auditLock').hidden = ok;
    $('auditBody').hidden = !ok;
    if (!ok) return;
    $('aRoleTag').textContent = isAdmin() ? '最高管理' : '审核员';
    $('aStats').innerHTML = auditStatsHtml(state.records);
    var rows = auditFiltered();
    $('auditTbody').innerHTML = rows.map(function (r) { return rowHtml(r, { checkbox: true, selSet: auditSelected, showTime: false, showStale: true }); }).join('');
    $('auditEmpty').hidden = rows.length > 0;
    var sc = $('aSelCount'); if (sc) sc.textContent = '已选 ' + auditSelected.size + ' 条';
    var sa = $('aSelectAll'); if (sa) sa.checked = rows.length > 0 && rows.every(function (r) { return auditSelected.has(r.id); });
  }
  function renderAnnounce() {
    var lr = state.lastRead || 0, admin = isAdmin();
    var me = state.user ? state.user.username : '';
    var list = state.announcements.slice().sort(function (a, b) {
      if (!!b.pinned !== !!a.pinned) return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    $('announceList').innerHTML = list.map(function (a) {
      var unread = (a.updatedAt || a.createdAt || 0) > lr;
      var readBy = a.readBy || [];
      var mineRead = me && readBy.indexOf(me) >= 0;
      return '<div class="ann-item ' + (unread ? 'unread' : '') + '">' +
        '<div class="ann-hd"><div class="ann-title">' + (a.pinned ? '<span class="pin">📌 置顶</span>' : '') +
        esc(a.title) + (unread ? '<span class="new">未读</span>' : '') + '</div>' +
        '<div class="ann-meta">' + esc(fmtTime(a.updatedAt || a.createdAt)) + '</div></div>' +
        (a.content ? '<div class="ann-body">' + esc(a.content) + '</div>' : '') +
        (a.images && a.images.length ? annImagesHtml(a.images, true) : '') +
        '<div class="ann-ops">' +
          (me ? '<button class="btn ghost sm" data-act="annMarkRead" data-id="' + esc(a._id) + '">' + (mineRead ? '✓ 已读' : '标记已读') + '</button>' : '') +
          (admin ? '<span class="hint" style="align-self:center">' + readBy.length + ' 人已读' + (readBy.length ? '：' + esc(readBy.slice(0, 8).join('、')) : '') + '</span>' +
            '<button class="btn ghost sm" data-act="annEdit" data-id="' + esc(a._id) + '">编辑</button>' +
            '<button class="btn danger sm" data-act="annDel" data-id="' + esc(a._id) + '">删除</button>' : '') +
        '</div></div>';
    }).join('');
    $('annEmpty').hidden = list.length > 0;
    list.forEach(function (a) { if (a.images && a.images.length) loadAnnThumbs(a.images); });
    var btn = document.querySelector('[data-act="annAdd"]');
    if (btn) btn.textContent = admin ? '发布公告' : '发布公告（需最高管理）';
  }
  function annMarkRead(id) {
    if (!state.user) { toast('请先登记身份'); return; }
    var a = state.announcements.find(function (x) { return x._id === id; });
    if (!a) return;
    a.readBy = a.readBy || [];
    if (a.readBy.indexOf(state.user.username) < 0) a.readBy.push(state.user.username);
    state.lastRead = Date.now();
    saveState(); renderAll(); toast('已标记为已读');
  }
  function annPreview(key, name) {
    var box = document.createElement('div');
    box.className = 'art-lightbox';
    box.innerHTML = '<div class="art-lb-inner"><img src="" alt="' + esc(name || '附件') + '">' +
      '<div class="art-lb-bar"><span>' + esc(name || '公告图片') + '</span><button class="btn ghost sm" data-act="annPvClose">关闭</button></div></div>';
    box.addEventListener('click', function (e) { if (e.target === box || e.target.closest('[data-act="annPvClose"]')) { if (box.parentNode) box.parentNode.removeChild(box); } });
    document.body.appendChild(box);
    getFile(key).then(function (buf) {
      if (!buf) { toast('图片本体不可用'); return; }
      var img = box.querySelector('img');
      img.src = URL.createObjectURL(new Blob([buf], { type: 'image/png' }));
    }).catch(function () { toast('图片读取失败'); });
  }
  function renderData() {
    var files = 0, size = 0;
    state.records.forEach(function (r) {
      Object.keys(r.materials || {}).forEach(function (k) {
        (r.materials[k] || []).forEach(function (f) { files++; size += Number(f.size) || 0; });
      });
    });
    var storeLine = online.enabled
      ? '在线共享：单据、公告与材料原始文件存于本站服务端，多端自动同步；身份 / 角色 / 密钥 / 未读状态仍只存本机。'
      : '存储：localStorage（元数据）+ IndexedDB（文件本体）· 数据不会自动上传任何服务器。';
    var capLine = storageCapacityLine();
    var syncLine = '<span class="sync-chip ' + (online.enabled ? 'ok' : 'local') + '" id="syncChipInline">' +
      (online.enabled ? '● 多端同步已启用' : '○ 本机模式') + '</span>';
    $('storeInfo').innerHTML = '单据 ' + state.records.length + ' 条 · 公告 ' + state.announcements.length +
      ' 条 · 材料 ' + files + ' 份（约 ' + (size / 1024 / 1024).toFixed(2) + ' MB）<br>' + syncLine + ' ' + capLine + '<br>' + storeLine;
    renderAdminRecords();
  }

  /* ---------- 最高管理：删除项目（单据 + 材料 + 跨设备墓碑） ---------- */
  var adminSelected = new Set();
  function unlockDataAdmin() {
    var input = $('dataAdminKey'), key = ((input && input.value) || '').trim();
    if (!key) { toast('密钥错误，仅最高管理可删除项目'); return; }
    if (!online.enabled) {
      if (keyRole(key) !== 'admin') { toast('密钥错误，仅最高管理可删除项目'); return; }
      input.value = ''; state.role = 'admin'; saveState(); renderAll(); toast('已解锁最高管理：可删除项目');
      return;
    }
    if (roleUnlockBusy) return;
    roleUnlockBusy = true;
    /* v46：在线时不再凭前端静态摘要放行，必须由服务端校验当前角色密钥并换票。 */
    adminApi({ action: 'loginWithRoleKey', key: key }).then(function (j) {
      roleUnlockBusy = false;
      if (input) input.value = '';
      state.role = 'admin'; adminOn = true; adminName = (j && j.name) || '最高管理';
      saveState(); applyAdminUI(); toast('已解锁最高管理：可删除项目，全部功能已接通');
    }).catch(function (e) {
      roleUnlockBusy = false;
      if (input) input.value = '';
      toast('密钥错误，仅最高管理可解锁：' + (e && e.message ? e.message : '校验失败'));
    });
  }
  function dataRoleLogout() {
    state.role = null; saveState(); dropFullAdmin(true); renderAll(); toast('已退出最高管理');
  }
  function renderAdminRecords() {
    var box = $('adminRecList'), st = $('dataAdminStatus'), ops = $('adminRecOps'), row = $('adminUnlockRow');
    if (!box) return;
    if (!isAdmin()) {
      st.textContent = '当前角色：' + (state.role === 'audit' ? '审核员' : '普通用户') + ' · 删除项目需最高管理密钥。';
      box.innerHTML = '<div class="empty" style="padding:18px">解锁后可在下方查看并删除项目</div>';
      ops.hidden = true; row.hidden = false; return;
    }
    row.hidden = true;
    var ids = {}; state.records.forEach(function (r) { ids[r.id] = 1; });
    Array.from(adminSelected).forEach(function (id) { if (!ids[id]) adminSelected.delete(id); });
    st.textContent = '当前角色：最高管理 · 共 ' + state.records.length + ' 个项目，可单条或批量删除（不可恢复，会同步删除其它设备上的这些项目）。';
    ops.hidden = !state.records.length || !adminSelected.size;
    if (!state.records.length) { box.innerHTML = '<div class="empty" style="padding:18px">暂无项目</div>'; return; }
    box.innerHTML = sortedRecords().map(function (r) {
      return '<div class="admin-rec"><label class="ar-chk"><input type="checkbox" class="adchck" data-id="' +
        esc(r.id) + '"' + (adminSelected.has(r.id) ? ' checked' : '') + '> 选择</label>' +
        '<div class="ar-main">' + esc(r.reason || '（未填写事由）') +
        '<div class="ar-sub">' + esc(r.id) + ' · ' + esc(r.name || '—') + ' · ' + esc(fmtMoney(r.total)) +
        ' · ' + esc(stageLabel(r)) + ' · ' + esc(fmtDate(r.createdAt)) + '</div></div>' +
        '<button class="btn danger sm" data-act="deleteAdminRec" data-id="' + esc(r.id) + '">删除项目</button></div>';
    }).join('');
  }
  function doDeleteRecords(list, label) {
    if (!isAdmin()) { toast('仅最高管理可删除项目'); return; }
    if (!list.length) { toast('请先选择要删除的项目'); return; }
    confirmDialog('删除项目（最高管理）',
      '确认永久删除 ' + list.length + ' 个项目及其全部材料？' + label +
      ' 此操作不可恢复，且会同步删除其它设备上的这些项目。', function () {
        Promise.all(list.map(releaseRecordFiles)).then(function () {
          var ids = {}; list.forEach(function (r) { ids[r.id] = 1; });
          state.records = state.records.filter(function (r) { return !ids[r.id]; });
          list.forEach(function (r) { selected.delete(r.id); adminSelected.delete(r.id); });
          if (currentId && ids[currentId]) closeDrawer();
          saveState(); renderAll(); toast('已删除 ' + list.length + ' 个项目');
        }).catch(function (e) { toast('删除失败：' + (e && e.message ? e.message : '未知错误')); });
      });
  }
  function deleteAdminRec(id) {
    var r = state.records.find(function (x) { return x.id === id; });
    if (r) doDeleteRecords([r], '《' + (r.reason || r.id) + '》');
  }
  function deleteAdminSelected() {
    doDeleteRecords(state.records.filter(function (r) { return adminSelected.has(r.id); }), '批量选中项目');
  }

  /* ============================================================
   * 客服反馈：用户提交 / 客服凭密钥查看（密钥只在服务端校验，前端零明文）
   * ============================================================ */
  var K_FB_MINE = 'cy_web_my_feedback';
  var service = { on: false, key: '', items: [] };
  function apiPostTo(p, body) {
    return apiFetch(p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }
  function myFeedback() {
    try { return JSON.parse(localStorage.getItem(K_FB_MINE) || '[]') || []; } catch (e) { return []; }
  }
  function svcView(id) {
    ['serviceUserView', 'serviceUnlockView', 'serviceAdminView'].forEach(function (k) {
      if ($(k)) $(k).hidden = k !== id;
    });
  }
  function serviceUnlockOpen() {
    if (adminOn) return serviceUnlock();   // 管理员由服务端会话放行，无需客服密钥
    if ($('svcKey')) $('svcKey').value = ''; svcView('serviceUnlockView');
  }
  function serviceLogout() {
    service.on = false; service.key = ''; service.items = [];
    svcView('serviceUserView'); renderService();
  }
  function feedbackLoad() {
    return apiPostTo('./api/feedback', { action: 'list', key: service.key })
      .then(function (j) { service.items = j.items || []; });
  }
  function serviceUnlock() {
    if (!online.enabled) { toast('客服端需在在线共享链接下使用'); return; }
    var key = (($('svcKey').value || '').trim());
    if (!key && !adminOn) { toast('请输入客服密钥'); return; }
    service.key = key;
    return feedbackLoad().then(function () {
      service.on = true; $('svcKey').value = '';
      svcView('serviceAdminView'); renderService(); toast('已进入客服工作台');
    }).catch(function (e) { service.key = ''; toast('客服校验失败：' + e.message); });
  }
  function fbSubmit() {
    if (!online.enabled) { toast('提交反馈需在在线共享链接下使用'); return; }
    var text = (($('fbText').value || '').trim());
    if (!text) { toast('请填写反馈内容'); return; }
    return apiPostTo('./api/feedback', {
      action: 'submit', text: text,
      contact: (($('fbContact').value || '').trim()),
      from: (state.user && state.user.username) || '匿名'
    }).then(function (j) {
      $('fbText').value = ''; $('fbContact').value = '';
      var a = myFeedback(); a.push(j.item);
      try { localStorage.setItem(K_FB_MINE, JSON.stringify(a.slice(-20))); } catch (e) { }
      renderService(); toast('反馈已提交，感谢你的意见');
    }).catch(function (e) { toast('提交失败：' + e.message); });
  }
  function fbStatus(id, status) {
    apiPostTo('./api/feedback', { action: 'status', key: service.key, id: id, status: status })
      .then(feedbackLoad).then(renderService)
      .catch(function (e) { toast('操作失败：' + e.message); });
  }
  function renderService() {
    var mine = $('fbMine');
    if (mine) {
      var a = myFeedback().slice(-3).reverse();
      mine.innerHTML = a.length ? '<b>我最近提交的反馈</b><br>' + a.map(function (x) {
        return esc(fmtTime(x.at)) + ' · ' + esc(String(x.text || '').slice(0, 60));
      }).join('<br>') : '';
    }
    if (!service.on || !$('fbList')) return;
    $('svcCount').textContent = '共 ' + service.items.length + ' 条 · 待处理 ' +
      service.items.filter(function (x) { return x.status !== 'done'; }).length + ' 条';
    $('fbList').innerHTML = service.items.length ? service.items.slice().reverse().map(function (x) {
      var done = x.status === 'done';
      return '<div class="fb-item ' + (done ? 'done' : '') + '">' +
        '<div class="fb-hd"><span>' + esc(x.from || '匿名') +
        (x.contact ? ' · ' + esc(x.contact) : '') + '</span><span>' + esc(fmtTime(x.at)) + '</span></div>' +
        '<div class="fb-body">' + esc(x.text) + '</div>' +
        '<div class="fb-foot"><span class="tag ' + (done ? 's4' : 's1') + '">' +
        (done ? '已处理' : '待处理') + '</span>' +
        '<button class="btn ghost sm" data-act="fbStatus" data-id="' + esc(x.id) + '" data-status="' +
        (done ? 'open' : 'done') + '">' + (done ? '重新打开' : '标记已处理') + '</button></div></div>';
    }).join('') : '<div class="empty">暂无反馈</div>';
  }

  /* ============================================================
   * 项目组会议：四位房间号、0000 长期保留、关闭后号码回池、文字与文件实时同步
   * ============================================================ */
  var K_ROOM = 'cy_web_room_session', K_CID = 'cy_web_client_id', ROOM_UI_MAX = 120;
  var room = { no: '', owner: '', seq: 0, msgs: [], timer: null, busy: false };
  function clientId() {
    var v = '';
    try { v = localStorage.getItem(K_CID) || ''; } catch (e) { }
    if (!v) {
      v = 'U' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      try { localStorage.setItem(K_CID, v); } catch (e) { }
    }
    return v;
  }
  function roomSave() {
    try {
      localStorage.setItem(K_ROOM, JSON.stringify({
        no: room.no, owner: room.owner, seq: room.seq, msgs: room.msgs.slice(-ROOM_UI_MAX)
      }));
    } catch (e) { }
  }
  function roomRestore() {
    try {
      var j = JSON.parse(localStorage.getItem(K_ROOM) || 'null');
      if (j && /^\d{4}$/.test(j.no)) {
        room.no = j.no; room.owner = j.owner || '';
        room.seq = Number(j.seq) || 0;
        room.msgs = Array.isArray(j.msgs) ? j.msgs.slice(-ROOM_UI_MAX) : [];
      }
    } catch (e) { }
  }
  function roomCall(body) { return apiPostTo('./api/room', body); }
  function roomStopPoll() { if (room.timer) { clearInterval(room.timer); room.timer = null; } }
  function roomStartPoll() {
    roomStopPoll();
    if (!room.no || !online.enabled) return;
    room.timer = setInterval(function () {
      if (currentTab === 'room' && !room.busy) roomPull();
    }, 2000);
  }
  function roomLeave() {
    room.no = ''; room.owner = ''; room.seq = 0; room.msgs = [];
    try { localStorage.removeItem(K_ROOM); } catch (e) { }
    roomStopPoll(); renderRoom();
  }
  function roomPull() {
    if (!room.no || room.busy || !online.enabled) return;
    room.busy = true;
    roomCall({ action: 'pull', no: room.no, since: room.seq }).then(function (j) {
      room.busy = false;
      if (!room.no) return;
      if (j.messages && j.messages.length) {
        room.msgs = room.msgs.concat(j.messages).slice(-ROOM_UI_MAX);
        room.seq = Math.max(room.seq, Number(j.seq) || 0);
        roomSave(); renderRoomMsgs();
      }
    }).catch(function (e) {
      room.busy = false;
      if (/不存在|已结束/.test(e.message || '')) { roomLeave(); toast('会议已结束，房间号已回收'); }
    });
  }
  function roomCreate(mode) {
    if (!online.enabled) { toast('项目组会议需在在线共享链接下使用'); return; }
    var no = mode === 'random' ? '' : (($('roomCreateNo').value || '').trim());
    if (mode !== 'random' && !/^\d{4}$/.test(no)) { toast('请输入 4 位数字房间号'); return; }
    return roomCall({ action: 'create', mode: mode, no: no, owner: clientId() }).then(function (j) {
      $('roomCreateNo').value = '';
      room.no = j.room.no; room.owner = clientId();
      room.seq = Number(j.room.seq) || 0; room.msgs = [];
      roomSave(); renderRoom(); roomStartPoll();
      toast('会议已创建，房间号 ' + j.room.no + '，可复制发给成员');
    }).catch(function (e) { toast('创建失败：' + e.message); });
  }
  function roomJoin(prefill) {
    if (!online.enabled) { toast('项目组会议需在在线共享链接下使用'); return; }
    var no = String(prefill != null ? prefill : (($('roomJoinNo').value || '').trim()));
    if (!/^\d{4}$/.test(no)) { toast('请输入 4 位数字房间号'); return; }
    roomCall({ action: 'join', no: no }).then(function (j) {
      room.no = j.room.no;
      room.owner = (j.room.owner && j.room.owner === clientId()) ? clientId() : '';
      room.seq = Number(j.room.seq) || 0;
      room.msgs = (j.room.messages || []).slice(-ROOM_UI_MAX);
      roomSave(); renderRoom(); roomStartPoll();
      toast('已加入房间 ' + no);
    }).catch(function (e) { toast('加入失败：' + e.message); });
  }
  function roomClose() {
    if (!room.no) return;
    if (room.no === '0000') { toast('0000 为长期房间，不能关闭'); return; }
    if (!room.owner) { toast('仅会议发起人可关闭房间'); return; }
    confirmDialog('关闭会议', '关闭后房间 ' + room.no + ' 会立即释放，号码回到可分配池。', function () {
      roomCall({ action: 'close', no: room.no, owner: clientId() }).then(function () {
        var n = room.no; roomLeave(); toast('会议 ' + n + ' 已关闭，号码已回收');
      }).catch(function (e) { toast('关闭失败：' + e.message); });
    });
  }
  function roomSend() {
    if (!room.no || !online.enabled) return;
    var el = $('roomText'), text = (el.value || '').trim();
    if (!text) return;
    el.value = '';
    return roomCall({
      action: 'send', no: room.no, from: (state.user && state.user.username) || '成员',
      cid: clientId(), type: 'text', text: text
    }).then(function (j) {
      room.msgs.push(j.message);
      room.seq = Math.max(room.seq, Number(j.message.seq) || 0);
      room.msgs = room.msgs.slice(-ROOM_UI_MAX);
      roomSave(); renderRoomMsgs();
    }).catch(function (e) { el.value = text; toast('发送失败：' + e.message); });
  }
  function roomSendFile(file) {
    if (!file || !room.no || !online.enabled) return Promise.resolve(false);
    if (file.size > 8 * 1024 * 1024) { toast('已跳过超大文件：' + file.name + '（单个上限 8 MB）'); return Promise.resolve(false); }
    return file.arrayBuffer().then(function (buf) {
      var key = 'rm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
      return fetch('./api/file', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key, data: bytesToBase64(new Uint8Array(buf)) })
      }).then(function (r) { return r.json(); }).then(function (j) {
        if (!j.ok) throw new Error(j.msg || '文件写入失败');
        return roomCall({
          action: 'send', no: room.no, from: (state.user && state.user.username) || '成员',
          cid: clientId(), type: 'file', key: key, name: file.name, size: file.size
        });
      });
    }).then(function (j) {
      room.msgs.push(j.message);
      room.seq = Math.max(room.seq, Number(j.message.seq) || 0);
      room.msgs = room.msgs.slice(-ROOM_UI_MAX);
      roomSave(); renderRoomMsgs();
      return true;
    }).catch(function (e) { toast('文件发送失败：' + file.name + ' · ' + e.message); return false; });
  }
  /* 一次选中多份文件，串行发送，避免并发写入冲突 */
  function roomSendFiles(fileList) {
    var arr = Array.from(fileList || []);
    if (!arr.length) return;
    if (!room.no || !online.enabled) { toast('请先加入房间并保持在线'); return; }
    var chain = Promise.resolve(), ok = 0;
    arr.forEach(function (f) {
      chain = chain.then(function () { return roomSendFile(f).then(function (r) { if (r) ok++; }); });
    });
    chain.then(function () { if (ok) toast('已发送 ' + ok + ' 份文件到会议'); });
  }
  function roomDownload(key, name) {
    fetch('./api/file?key=' + encodeURIComponent(key), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then(function (buf) { download(new Uint8Array(buf), name || '会议文件', 'application/octet-stream'); })
      .catch(function (e) { toast('下载失败：' + e.message); });
  }
  function roomCopy() {
    var n = room.no;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(n).then(function () { toast('房间号 ' + n + ' 已复制'); })
        .catch(function () { toast('房间号：' + n); });
    } else { toast('房间号：' + n); }
  }
  function renderRoomMsgs() {
    var box = $('roomMsgs'); if (!box) return;
    var cid = clientId();
    box.innerHTML = room.msgs.length ? room.msgs.map(function (m) {
      var me = m.cid && m.cid === cid;
      var body = m.type === 'file'
        ? '<span class="filelink" data-act="roomDownload" data-key="' + esc(m.file.key) +
          '" data-name="' + esc(m.file.name) + '">📎 ' + esc(m.file.name) + '（' +
          Math.round((Number(m.file.size) || 0) / 1024) + ' KB）</span>'
        : esc(m.text);
      return '<div class="rmsg ' + (me ? 'me' : '') + '"><div class="bubble">' + body + '</div>' +
        '<div class="meta">' + esc(m.from || '成员') + ' · ' + esc(fmtTime(m.at)) + '</div></div>';
    }).join('') : '<div class="empty">还没有消息，发一条开始同步进度吧</div>';
    box.scrollTop = box.scrollHeight;
  }
  function renderRoomView() {
    var lobby = $('roomLobby'), meeting = $('roomMeeting');
    if (!lobby || !meeting) return;
    lobby.hidden = !!room.no; meeting.hidden = !room.no;
    if (!room.no) {
      if (!online.enabled && $('roomFreeHint')) {
        $('roomFreeHint').textContent = '当前为离线模式：项目组会议需在在线共享链接下使用。';
      }
      return;
    }
    $('roomMeetingNo').textContent = room.no;
    $('roomMeetingSub').textContent = room.no === '0000'
      ? '长期房间 · 任何人可随时加入 · 消息实时同步'
      : (room.owner ? '我是发起人 · 可关闭会议释放号码' : '成员 · 消息实时同步');
    if ($('roomCloseBtn')) $('roomCloseBtn').hidden = (room.no === '0000' || !room.owner);
    renderRoomMsgs();
  }
  function roomList() {
    if (!online.enabled) return;
    roomCall({ action: 'list' }).then(function (j) {
      if ($('roomFreeHint')) {
        $('roomFreeHint').textContent = '剩余可分配号码 ' + j.free + ' 个 · 0000 为长期保留房间';
      }
      var arr = (j.rooms || []).slice(0, 40);
      if ($('roomActiveList')) {
        $('roomActiveList').innerHTML = arr.length ? arr.map(function (r) {
          return '<button class="room-pill" data-act="roomJoin" data-id="' + esc(r.no) + '">' +
            esc(r.no) + (r.permanent ? ' · 长期' : '') + '</button>';
        }).join('') : '<div class="hint">暂无进行中的会议</div>';
      }
    }).catch(function () { });
  }
  function renderRoom() { renderRoomView(); if (!room.no) roomList(); }

  /* ---------- 数据看板：只读统计，按数据域分块；不跨模块检索 ---------- */
  function ovBars(map, cls) {
    var keys = Object.keys(map).filter(function (k) { return Number(map[k]) > 0; });
    if (!keys.length) return '<div class="ov-none">暂无数据</div>';
    keys.sort(function (a, b) { return map[b] - map[a] || a.localeCompare(b); });
    var top = keys.slice(0, 8), mx = Math.max.apply(null, top.map(function (k) { return Number(map[k]) || 0; })) || 1;
    return top.map(function (k) {
      var pct = Math.max(2, Math.round((Number(map[k]) || 0) * 100 / mx));
      return '<div class="ov-bar ' + (cls || '') + '"><span class="ov-name" title="' + esc(k) + '">' + esc(k) + '</span>' +
        '<span class="ov-track"><span class="ov-fill" style="width:' + pct + '%"></span></span>' +
        '<span class="ov-num">' + (Number(map[k]) || 0) + '</span></div>';
    }).join('');
  }
  /* 金额分布条：复用 ovBars 的样式，但数值列显示 ¥ 与千分位 */
  function ovMoneyBars(map) {
    var keys = Object.keys(map).filter(function (k) { return Number(map[k]) > 0; });
    if (!keys.length) return '<div class="ov-none">暂无数据</div>';
    keys.sort(function (a, b) { return map[b] - map[a] || a.localeCompare(b); });
    var top = keys.slice(0, 8), mx = Math.max.apply(null, top.map(function (k) { return Number(map[k]) || 0; })) || 1;
    return top.map(function (k) {
      var v = Number(map[k]) || 0, pct = Math.max(2, Math.round(v * 100 / mx));
      return '<div class="ov-bar money"><span class="ov-name" title="' + esc(k) + '">' + esc(k) + '</span>' +
        '<span class="ov-track"><span class="ov-fill" style="width:' + pct + '%"></span></span>' +
        '<span class="ov-num">¥' + v.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) + '</span></div>';
    }).join('');
  }
  /* 近 N 个月的键（YYYY-MM），从当前月往前推 */
  function recentMonthKeys(n) {
    var out = [], d = new Date();
    d.setDate(1);
    for (var i = n - 1; i >= 0; i--) {
      var x = new Date(d.getFullYear(), d.getMonth() - i, 1);
      out.push(x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0'));
    }
    return out;
  }
  function monthOf(ts) {
    var d = new Date(Number(ts) || 0);
    if (!Number(ts)) return '';
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  function renderOverview() {
    if (!$('ovReimburseStats')) return;
    var act = state.records.filter(function (r) { return !isWithdrawn(r); });
    var money = act.reduce(function (n, r) { return n + (Number(r.total) || 0); }, 0);
    $('ovReimburseBadge').textContent = act.length + ' 条有效单据';
    $('ovReimburseStats').innerHTML =
      statHtml('有效单据', String(act.length)) +
      statHtml('报销总额', fmtMoney(money), 'c') +
      statHtml('流转中', String(act.filter(function (r) { return !r.rejected && r.stage < 4; }).length)) +
      statHtml('已完成 / 退回', act.filter(function (r) { return !r.rejected && r.stage >= 4; }).length + ' / ' + act.filter(function (r) { return !!r.rejected; }).length);
    var rd = {}, rt = {}, rdm = {}, rtm = {}, trend = {}, pay = {}, deptTotal = {}, deptRej = {};
    recentMonthKeys(6).forEach(function (k) { trend[k] = 0; });
    act.forEach(function (r) {
      var amt = Number(r.total) || 0;
      var d = String(r.dept || '').trim() || '未填写';
      rd[d] = (rd[d] || 0) + 1; rdm[d] = (rdm[d] || 0) + amt;
      deptTotal[d] = (deptTotal[d] || 0) + 1;
      if (r.rejected) deptRej[d] = (deptRej[d] || 0) + 1;
      var t = r.type || '未填写';
      rt[t] = (rt[t] || 0) + 1; rtm[t] = (rtm[t] || 0) + amt;
      var p = String(r.payMethod || '').trim() || '未填写';
      pay[p] = (pay[p] || 0) + 1;
      var mk = monthOf(r.createdAt);
      if (mk in trend) trend[mk] += amt;
    });
    $('ovReimburseDept').innerHTML = ovBars(rd, '');
    $('ovReimburseType').innerHTML = ovBars(rt, 'b2');
    /* 按支付方式分布 */
    if ($('ovPayMethod')) $('ovPayMethod').innerHTML = ovBars(pay, 'b2');
    /* 按部门退回率：退回数 / 该部门总单数，条宽按百分比，≥30% 标红 */
    if ($('ovRejectRate')) {
      var depts = Object.keys(deptTotal).sort(function (a, b) { return deptTotal[b] - deptTotal[a]; }).slice(0, 8);
      $('ovRejectRate').innerHTML = depts.length ? depts.map(function (d) {
        var rate = Math.round((deptRej[d] || 0) * 100 / deptTotal[d]);
        return '<div class="ov-bar"><span class="ov-name" title="' + esc(d) + '">' + esc(d) + '</span>' +
          '<span class="ov-track"><span class="ov-fill' + (rate >= 30 ? ' over' : '') + '" style="width:' + Math.max(2, rate) + '%"></span></span>' +
          '<span class="ov-num"' + (rate >= 30 ? ' style="color:var(--red)"' : '') + '>' + rate + '% (' + (deptRej[d] || 0) + '/' + deptTotal[d] + ')</span></div>';
      }).join('') : '<div class="ov-none">暂无数据</div>';
    }
    if ($('ovReimburseDeptMoney')) $('ovReimburseDeptMoney').innerHTML = ovMoneyBars(rdm);
    if ($('ovReimburseTypeMoney')) $('ovReimburseTypeMoney').innerHTML = ovMoneyBars(rtm);
    if ($('ovReimburseTrend')) $('ovReimburseTrend').innerHTML = ovMoneyBars(trend);
    /* 流程时效：已完成单据从提交到最终阶段耗时、平均流转天数、退回率 */
    if ($('ovReimburseSpeed')) {
      var done = act.filter(function (r) { return !r.rejected && r.stage >= 4; });
      var durations = done.map(function (r) {
        var end = (r.stageLog && r.stageLog[4]) || r.updatedAt || 0;
        return end && r.createdAt && end >= r.createdAt ? (end - r.createdAt) / 86400000 : 0;
      }).filter(function (x) { return x > 0; });
      var avg = durations.length ? durations.reduce(function (a, b) { return a + b; }, 0) / durations.length : 0;
      var rejRate = act.length ? Math.round(act.filter(function (r) { return !!r.rejected; }).length * 100 / act.length) : 0;
      var overdue = act.filter(function (r) { return staleDays(r) >= OVERDUE_DAYS; });
      $('ovReimburseSpeed').innerHTML =
        '<div class="kv"><span>已完成单据平均处理时长</span><b>' + (avg ? avg.toFixed(1) + ' 天' : '暂无') + '</b></div>' +
        '<div class="kv"><span>已退回占比</span><b>' + rejRate + '%</b></div>' +
        '<div class="kv"><span>参与统计的已完成单据</span><b>' + durations.length + ' 条</b></div>' +
        '<div class="kv"><span>超期未处理（≥' + OVERDUE_DAYS + ' 天）</span><b style="color:' + (overdue.length ? 'var(--red)' : 'inherit') + '">' + overdue.length + ' 条</b></div>';
    }

    var snap = null;
    try { snap = window.CyCalendar && window.CyCalendar.snapshot ? window.CyCalendar.snapshot() : null; } catch (e) { snap = null; }
    var ci = snap ? snap.items : [], mi = snap ? snap.materials : [];

    var cp = ci.filter(function (x) { return x.status === 'pending'; }).length;
    var ca = ci.filter(function (x) { return x.status === 'approved'; }).length;
    var cr = ci.filter(function (x) { return x.status === 'rejected'; }).length;
    $('ovCalendarBadge').textContent = ci.length + ' 个项目';
    $('ovCalendarStats').innerHTML =
      statHtml('项目总数', String(ci.length), 'c') +
      statHtml('待受理', String(cp)) +
      statHtml('已通过', String(ca)) +
      statHtml('已驳回', String(cr));
    var cd = {}, ctrend = {};
    recentMonthKeys(6).forEach(function (k) { ctrend[k] = 0; });
    ci.forEach(function (x) {
      var d = String(x.dept || '').trim() || '未填写'; cd[d] = (cd[d] || 0) + 1;
      var mk = monthOf(x.createdAt); if (mk in ctrend) ctrend[mk]++;
    });
    $('ovCalendarDept').innerHTML = ovBars(cd, 'b2');
    if ($('ovCalendarTrend')) $('ovCalendarTrend').innerHTML = ovBars(ctrend, 'b2');

    var cc = {}, md = {}, people = {}, bytes = 0;
    mi.forEach(function (x) {
      var c = String(x.category || '').trim() || 'other';
      cc[c] = (cc[c] || 0) + 1;
      var d = String(x.dept || '').trim() || '未填写';
      md[d] = (md[d] || 0) + 1;
      people[x.from || '未登记'] = 1;
      bytes += Number(x.size) || 0;
    });
    $('ovMatBadge').textContent = mi.length + ' 份材料';
    $('ovMatStats').innerHTML =
      statHtml('材料份数', String(mi.length), 'c') +
      statHtml('提交部门', String(Object.keys(md).length)) +
      statHtml('提交人数', String(Object.keys(people).length)) +
      statHtml('总体积', (bytes / 1048576).toFixed(1) + ' MB');
    $('ovMatCat').innerHTML = ovBars(cc, 'b3');
    $('ovMatDept').innerHTML = ovBars(md, 'b3');
  }
  window.CyAppOverviewRefresh = renderOverview;

  /* 渲染分层：全局元素（头部、未读角标、权限入口）每次都刷新；
   * 页面内容只重绘「当前可见页」，切页时由 switchTab 保证目标页已刷新。
   * 这样同步轮询 / 批量操作触发的 renderAll 不再一次重建 13 个页面的 DOM。 */
  function renderGlobal() {
    renderHeader(); renderBadges();
    applyWorkVisibility(); applyBgmVisibility();
  }
  function renderActivePage() {
    if (currentTab === 'work') renderWork();
    else if (currentTab === 'submit') renderSubmit();
    else if (currentTab === 'track') renderTrack();
    else if (currentTab === 'overview') renderOverview();
    else if (currentTab === 'history') renderHistory();
    else if (currentTab === 'audit') renderAudit();
    else if (currentTab === 'announce') renderAnnounce();
    else if (currentTab === 'room') renderRoomView();
    else if (currentTab === 'service') renderService();
    else if (currentTab === 'data') renderData();
  }
  function renderAll() {
    renderGlobal(); renderActivePage();
  }

  function switchTab(tab) {
    if (tab === 'work' && !isAdmin()) { tab = 'track'; toast('工作台仅最高管理可见'); }
    if (currentTab === 'announce' && tab !== 'announce') {
      state.lastRead = Date.now(); saveState();
    }
    currentTab = tab;
    document.querySelectorAll('.page').forEach(function (p) { p.hidden = true; });
    var p = $('page-' + tab); if (p) p.hidden = false;
    document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === tab); });
    renderAll();
    if (tab === 'schedule' && window.CyPlanner) window.CyPlanner.onShow();
    if (tab === 'room') { roomList(); roomStartPoll(); } else roomStopPoll();
    if (window.CyWorld) window.CyWorld.setActive(tab === 'world');
    if (window.CyCalendar) window.CyCalendar.setActive(tab);
    if (tab === 'service' && service.on) feedbackLoad().then(renderService).catch(function () { });
    try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
  }

  /* ---------- 统一操作时间线 ----------
   * 把分散在 stageLog / rejectLog / withdrawLog / reSubmitLog / supplementLog / deleteLog
   * 中的记录聚合为一条按时间倒序的可读流水；纯展示层，不写回任何字段。 */
  function auditEventsOf(r) {
    var ev = [];
    function push(at, kind, text, by) {
      if (!at || !Number(at)) return;
      ev.push({ at: Number(at), kind: kind, text: String(text || ''), by: String(by || '') });
    }
    push(r.createdAt, 'submit', '提交单据', r.name || r.userId || '提交人');
    var lg = r.stageLog || {};
    Object.keys(lg).forEach(function (k) {
      var n = Number(k);
      if (n > 0) push(lg[k], 'stage', '流程推进至「' + ((STAGES[n] || {}).name || ('阶段' + n)) + '」', '审核员');
    });
    var rj = Array.isArray(r.rejectLog) ? r.rejectLog : [];
    rj.forEach(function (x) { if (x) push(x.at, 'reject', '退回：' + (x.reason || '未填写原因'), x.by || '审核员'); });
    if (r.rejected && r.rejectAt && !rj.some(function (x) {
      return x && Math.abs(Number(x.at) - Number(r.rejectAt)) < 1000;
    })) {
      push(r.rejectAt, 'reject', '退回：' + (r.rejectReason || '未填写原因'), r.rejectBy || '审核员');
    }
    (Array.isArray(r.withdrawLog) ? r.withdrawLog : []).forEach(function (x) {
      if (x) push(x.at, 'withdraw', '撤回单据（退出审核，可修改后重新提交）', x.by || '');
    });
    (Array.isArray(r.reSubmitLog) ? r.reSubmitLog : []).forEach(function (x) {
      if (x) push(x.at, 'resubmit', '重新提交（回到「已提交」阶段）', x.by || '');
    });
    (Array.isArray(r.supplementLog) ? r.supplementLog : []).forEach(function (x) {
      if (x) push(x.at, 'supplement', '补充材料 ' + (x.count || 0) + ' 份（' + roundLabel(x.round) + '）', x.by || '');
    });
    (Array.isArray(r.deleteLog) ? r.deleteLog : []).forEach(function (x) {
      if (x) push(x.at, 'delete', '删除材料：' + (x.name || (MATNAME[x.key] || x.key || '材料')), x.by || '');
    });
    ev.sort(function (a, b) { return b.at - a.at; });
    return ev;
  }
  function auditTimelineHtml(r) {
    var ev = auditEventsOf(r);
    if (!ev.length) return '<div class="t-sub">暂无操作记录</div>';
    return '<ul class="tl tl-audit">' + ev.map(function (x) {
      return '<li class="ev-' + esc(x.kind) + '"><span class="dot"></span><div>' +
        '<div class="ev-tx">' + esc(x.text) + '</div>' +
        (x.by ? '<div class="ev-by">操作人：' + esc(x.by) + '</div>' : '') +
        '</div><div class="tm">' + esc(fmtTime(x.at)) + '</div></li>';
    }).join('') + '</ul>';
  }

  /* ---------- 详情抽屉 ---------- */
  /* ---------- 单据协作评论：评论存于单据 comments 字段，随记录合并持久化 ---------- */
  function knownPeople() {
    var set = {};
    if (state.user && state.user.username) set[state.user.username] = 1;
    state.records.forEach(function (r) { if (r.name) set[r.name] = 1; if (r.userId) set[r.userId] = 1; });
    return Object.keys(set).sort();
  }
  function commentsHtml(r) {
    var list = (r.comments || []).slice().sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    if (!list.length) return '<div class="ov-none">暂无评论。可在此与协作者沟通，用 @ 提及他人。</div>';
    return list.map(function (c) {
      return '<div class="cmt-item"><div class="cmt-h"><b>' + esc(c.by || '匿名') + '</b>' +
        '<span class="cmt-t">' + esc(fmtTime(c.at)) + '</span></div>' +
        '<div class="cmt-b">' + esc(c.text || '') + '</div></div>';
    }).join('');
  }
  function renderComments(r) {
    r = r || state.records.find(function (x) { return x.id === currentId; });
    var box = $('cmtList'); if (!box || !r) return;
    box.innerHTML = commentsHtml(r);
    var sel = $('cmtAt');
    if (sel && sel.options.length <= 1) {
      knownPeople().forEach(function (p) {
        var o = document.createElement('option'); o.value = p; o.textContent = p; sel.appendChild(o);
      });
    }
  }
  function addComment() {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) { toast('请先打开一条单据'); return; }
    if (!state.user) { toast('请先登记身份'); return; }
    var input = $('cmtText'), text = input ? input.value.trim() : '';
    var at = $('cmtAt'), who = at ? at.value : '';
    if (!text) { toast('请填写评论内容'); return; }
    r.comments = r.comments || [];
    r.comments.push({ by: state.user.username, at: Date.now(), text: text, atWho: who || '' });
    r.updatedAt = Date.now();
    saveState(); renderComments(r);
    if (input) input.value = '';
    toast('评论已添加' + (who ? '，已 @ ' + who : ''));
  }
  function openDrawer(id, mode) {
    var r = state.records.find(function (x) { return x.id === id; });
    if (!r) return;
    currentId = id;
    var m = mode || (currentTab === 'audit' ? 'audit' : 'track');
    $('dTitle').textContent = r.reason || '单据详情';
    var kv = [
      ['单据编号', r.id], ['报销事由', r.reason], ['报销类型', r.type], ['报销金额', fmtMoney(r.total)],
      ['提交人', r.name], ['书院', r.academy || '—'], ['部门', r.dept || '—'], ['付款方式', r.payMethod || '—'],
      ['当前阶段', stageLabel(r)], ['提交时间', fmtDate(r.createdAt)], ['备注', r.note || '—']
    ];
    var html = '<div class="sec"><h3>基本信息</h3><div class="kv">' + kv.map(function (x) {
      return '<div class="k">' + esc(x[0]) + '</div><div class="v">' + esc(x[1]) + '</div>';
    }).join('') + '</div>' + staleTag(r) +
      (isArchived(r) ? '<div class="archived-badge">📦 ' + academicYear(r.createdAt) + ' 学年归档 · 只读，不可再编辑</div>' : '') + '</div>';
    if (r.rejected) {
      html += '<div class="sec"><h3>退回原因</h3><div class="rej">' + esc(r.rejectReason || '未填写') +
        '</div><div class="t-sub" style="margin-top:6px">' + esc(fmtTime(r.rejectAt)) + ' · ' + esc(r.rejectBy || '审核员') + '</div></div>';
    }
    html += '<div class="sec"><h3>阶段进度</h3><ul class="tl">' + STAGES.map(function (s) {
      var on = !r.rejected && Number(r.stage) >= s.k, cur = !r.rejected && Number(r.stage) === s.k;
      var t = (r.stageLog && r.stageLog[s.k]) ? fmtTime(r.stageLog[s.k]) : '';
      return '<li class="' + (on ? 'on ' : '') + (cur ? 'cur' : '') + '"><span class="dot"></span><div>' +
        '<div class="tx">' + esc(s.name) + '</div><div class="tm">' + esc(t || '—') + '</div></div></li>';
    }).join('') + '</ul></div>';
    html += '<div class="sec"><h3>材料清单（' + countMats(r) + ' 份 / 上限 ' + MAX_FILES + '）· 点击查看 · 登记用户可删除</h3>';
    html += matListHtml(r);
    html += '</div>';
    html += '<div class="sec"><h3>统一操作记录（最新在前） ' +
      '<button class="btn ghost sm" data-act="exportOneAuditCsv" style="margin-left:8px">导出此单据记录</button></h3>' + auditTimelineHtml(r) + '</div>';
    html += '<div class="sec"><h3>协作评论</h3><div id="cmtList" class="cmt-list"></div>' +
      (state.user
        ? '<div class="cmt-compose"><textarea class="fin" id="cmtText" placeholder="写下评论，与协作者沟通…"></textarea>' +
          '<div class="row" style="margin-top:6px"><select class="inp sel" id="cmtAt"><option value="">@ 提及（可选）</option></select>' +
          '<button class="btn primary sm" data-act="cmtAdd">发表评论</button></div></div>'
        : '<div class="hint">登记身份后可发表评论。</div>') + '</div>';
    if (isWithdrawn(r)) {
      html += '<div class="sec"><div class="rej">该单据已由提交端撤回，暂不进入审核流程；修改后可重新提交。</div></div>';
    }
    $('drawerBody').innerHTML = html;
    loadThumbs(r);
    renderComments(r);
    var bar = $('drawerAuditBar');
    var logged = !!(state.user || isAdmin() || isAuditor());
    var archived = isArchived(r);
    var readOnlyOps = '<div class="stage-btns">' +
      '<button class="btn primary sm" data-act="exp1">一键导出</button>' +
      '<button class="btn ghost sm" data-act="printRec">打印</button></div>';
    if (archived) {
      /* 学年归档后只读：仅导出与打印，所有编辑 / 流转 / 删除入口隐藏 */
      bar.hidden = false;
      bar.innerHTML = '<h4>归档只读（' + academicYear(r.createdAt) + ' 学年）</h4>' + readOnlyOps;
    } else {
      var submitOps = '<h4>提交端操作</h4><div class="stage-btns">' +
        (isWithdrawn(r)
          ? '<button class="btn primary sm" data-act="resubmit">重新提交</button>'
          : '<button class="btn amber sm" data-act="withdraw">撤回单据</button>') +
        '<button class="btn primary sm" data-act="exp1">一键导出</button>' +
        '<button class="btn ghost sm" data-act="printRec">打印</button></div>';
      if (m === 'audit' && isAuditor()) {
        bar.hidden = false;
        bar.innerHTML = '<h4>流程操作（点击阶段节点推进 / 回退）</h4><div class="stage-btns">' +
          STAGES.map(function (s) {
            return '<button class="btn ' + (Number(r.stage) === s.k && !r.rejected ? 'primary' : 'ghost') + ' sm" data-act="toggleStage" data-k="' + s.k + '">' + esc(s.name) + '</button>';
          }).join('') + '</div><h4>审核处理</h4><div class="stage-btns">' +
          '<button class="btn amber sm" data-act="rejectOpen">退回申请</button>' +
          (isAdmin() ? '<button class="btn danger sm" data-act="deleteRec">删除单据</button>' : '') +
          '<button class="btn primary sm" data-act="exp1">一键导出</button>' +
          '<button class="btn ghost sm" data-act="printRec">打印</button></div>' +
          (logged ? submitOps : '');
      } else if (logged) {
        bar.hidden = false;
        bar.innerHTML = submitOps;
      } else { bar.hidden = true; bar.innerHTML = ''; }
    }
    $('mask').hidden = false; $('drawer').hidden = false;
  }
  /* 报销单打印视图：填充专用打印容器后调用浏览器打印，屏幕样式与打印样式分离 */
  function printRec() {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) { toast('请先打开一条单据'); return; }
    var kv = [
      ['单据编号', r.id], ['报销事由', r.reason], ['报销类型', r.type], ['报销金额', fmtMoney(r.total)],
      ['提交人', r.name], ['书院', r.academy || '—'], ['部门', r.dept || '—'], ['付款方式', r.payMethod || '—'],
      ['当前阶段', stageLabel(r)], ['提交时间', fmtDate(r.createdAt)], ['备注', r.note || '—']
    ];
    var html = '<h2>报销单 · ' + esc(r.reason || '单据') + '</h2>' +
      '<div class="ps-meta">宸阳书院 · 熔炉终端报销系统 · 打印时间 ' + esc(new Date().toLocaleString('zh-CN')) + '</div>' +
      '<table><tbody>' + kv.map(function (x) {
        return '<tr><th>' + esc(x[0]) + '</th><td>' + esc(x[1]) + '</td></tr>';
      }).join('') + '</tbody></table>';
    var ev = auditEventsOf(r) || [];
    if (ev.length) {
      html += '<div class="ps-sec">操作记录</div>' + ev.map(function (x) {
        return '<div class="ps-log">' + esc(fmtTime(x.at)) + ' · ' + esc(x.text) + (x.by ? ' · ' + esc(x.by) : '') + '</div>';
      }).join('');
    }
    var mats = countMats(r);
    html += '<div class="ps-foot">共 ' + mats + ' 份材料（材料本体请通过「一键导出」单独下载归档）· 本单据由熔炉终端报销系统生成</div>';
    $('printSheet').innerHTML = html;
    try { window.print(); } catch (e) { toast('无法调用打印，请检查浏览器设置'); }
    toast('已打开打印预览');
  }
  /* 材料清单按「板块 → 补充批次」两级分组渲染；每份材料带删除入口。
   * 批次由材料的 round 字段决定（旧数据无字段视为首次提交）。 */
  function matListHtml(r) {
    var keys = Object.keys(r.materials || {});
    if (!keys.length) return '<div class="empty">暂无材料</div>';
    var out = '', total = 0;
    keys.forEach(function (k) {
      var list = r.materials[k] || [];
      if (!list.length) return;
      // 按批次聚合，保持板块内批次升序
      var byRound = {};
      list.forEach(function (f, i) {
        var rd = matRound(f);
        (byRound[rd] || (byRound[rd] = [])).push({ f: f, i: i });
      });
      out += '<div class="mat-sec"><div class="mat-sec-hd">' + esc(MATNAME[k] || k) +
        '<span class="mat-sec-n">' + list.length + ' 份</span></div>';
      Object.keys(byRound).sort(function (a, b) { return Number(a) - Number(b); }).forEach(function (rd) {
        var items = byRound[rd];
        out += '<div class="mat-round">' + esc(roundLabel(Number(rd))) + '<span class="mat-round-n">' + items.length + ' 份</span></div>';
        out += '<div class="mat-grid">';
        items.forEach(function (o) {
          var f = o.f, i = o.i;
          var sz = f.size ? Math.max(1, Math.round(f.size / 1024)) + ' KB' : '—';
          var meta = esc((f.ext || 'bin').toUpperCase() + ' · ' + sz);
          if (f.addedAt) meta += ' · ' + esc(fmtDate(f.addedAt));
          out += '<div class="mat-card-wrap">' +
            '<button type="button" class="mat-card" data-act="viewMat" data-k="' + esc(k) + '" data-i="' + i + '">' +
            '<span class="mat-thumb" data-thumb="' + esc(k) + ':' + i + '"><span class="mat-loading">…</span></span>' +
            '<span class="mat-name">' + esc(f.name || (MATNAME[k] || k)) + '</span>' +
            '<span class="mat-meta">' + meta + '</span>' +
            '</button>' +
            (isArchived(r) ? '' : '<button type="button" class="mat-del" data-act="delDrawerMat" data-k="' + esc(k) + '" data-i="' + i + '" title="删除该材料">×</button>') +
            '</div>';
          total++;
        });
        out += '</div>';
      });
      out += '</div>';
    });
    return out || '<div class="empty">暂无材料</div>';
  }

  /* ---------- 材料直接预览：缩略图 + 原文件查看 ---------- */
  var thumbUrls = [];
  function clearThumbs() {
    thumbUrls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) { } });
    thumbUrls = [];
  }
  function loadThumbs(r) {
    if (!r) return;
    clearThumbs();
    Object.keys(r.materials || {}).forEach(function (k) {
      (r.materials[k] || []).forEach(function (f, i) {
        var box = document.querySelector('[data-thumb="' + k + ':' + i + '"]');
        if (!box) return;
        fileBuffer(f).then(function (buf) {
          if (!buf) { box.innerHTML = '<span class="mat-ph">无本体</span>'; return; }
          var t = fileType(f, buf);
          if (t.image) {
            var url = URL.createObjectURL(new Blob([buf], { type: t.mime }));
            thumbUrls.push(url);
            box.innerHTML = '<img src="' + url + '" alt="' + esc(f.name || '材料') + '" loading="lazy">';
          } else {
            box.innerHTML = '<span class="mat-ph">' + esc((t.ext || 'FILE').toUpperCase()) + '</span>';
          }
        }).catch(function () { box.innerHTML = '<span class="mat-ph">读取失败</span>'; });
      });
    });
  }
  /* 可预览材料索引：点开某份材料后，用 ← → 在同一单据的材料间切换（灯箱） */
  var pvSeq = [], pvPos = 0;
  function buildPreviewSeq(r) {
    var seq = [];
    Object.keys(r.materials || {}).forEach(function (k) {
      (r.materials[k] || []).forEach(function (f, i) { seq.push({ k: k, i: i, name: f.name || '' }); });
    });
    return seq;
  }
  function viewMatAt(delta) {
    if (!pvSeq.length) return;
    pvPos = (pvPos + delta + pvSeq.length) % pvSeq.length;
    var cur = pvSeq[pvPos];
    viewMat(cur.k, cur.i, true);
  }
  function viewMat(k, i, keepSeq) {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) { toast('请先打开一条单据'); return Promise.resolve(); }
    if (!keepSeq) {
      pvSeq = buildPreviewSeq(r);
      pvPos = Math.max(0, pvSeq.findIndex(function (x) { return x.k === k && Number(x.i) === Number(i); }));
    }
    var f = ((r.materials && r.materials[k]) || [])[i];
    if (!f) return Promise.resolve();
    return fileBuffer(f).then(function (buf) {
      if (!buf) { toast('该材料暂无文件本体，可在下方「添加本地材料」补充'); return; }
      var t = fileType(f, buf);
      var url = URL.createObjectURL(new Blob([buf], { type: t.mime }));
      thumbUrls.push(url);
      var title = (MATNAME[k] || k) + ' · ' + (f.name || '材料');
      var meta = '<p class="hint">' + esc(t.ext.toUpperCase() + ' · ' + t.mime) + ' · ' +
        Math.max(1, Math.round(buf.length / 1024)) + ' KB · 原始文件，未转码</p>';
      var body;
      if (t.image) {
        body = '<div class="pv-wrap"><img class="pv-img" src="' + url + '" alt="' + esc(title) + '"></div>' + meta;
      } else if (t.ext === 'pdf') {
        body = '<iframe class="pv-frame" src="' + url + '" title="' + esc(title) + '"></iframe>' + meta;
      } else if (/^(txt|csv|json)$/.test(t.ext)) {
        var txt = '';
        try { txt = utf8Decode(buf).slice(0, 20000); } catch (e) { txt = '文本解码失败'; }
        body = '<pre class="pv-pre">' + esc(txt) + '</pre>' + meta;
      } else {
        body = '<div class="pv-ph">该文件为 ' + esc(t.ext.toUpperCase()) +
          ' 格式，浏览器不提供内嵌预览，请下载后用对应软件打开。</div>' + meta;
      }
      $('modalTitle').textContent = title;
      $('modalBody').innerHTML = body;
      var nav = pvSeq.length > 1
        ? '<div class="lb-nav"><button class="btn ghost sm" data-act="pvPrev">← 上一份</button>' +
          '<span class="lb-count">' + (pvPos + 1) + ' / ' + pvSeq.length + '</span>' +
          '<button class="btn ghost sm" data-act="pvNext">下一份 →</button></div>' : '';
      $('modalFoot').innerHTML = '<button class="btn ghost sm" data-act="modalClose">关闭</button>' +
        '<button class="btn primary sm" data-act="downloadOrig" data-k="' + esc(k) + '" data-i="' + i + '">下载原文件</button>' + nav;
      $('modal').classList.add('wide');
      openModal();
    }).catch(function (e) { toast('读取材料失败：' + (e && e.message ? e.message : '未知错误')); });
  }
  function downloadOrig(k, i) {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) { toast('请先打开一条单据'); return; }
    var f = ((r.materials && r.materials[k]) || [])[i];
    if (!f) return;
    fileBuffer(f).then(function (buf) {
      if (!buf) { toast('该材料暂无文件本体'); return; }
      var t = fileType(f, buf);
      var base = sanitize((MATNAME[k] || k) + '-' + (f.name || '材料'))
        .replace(/\.(png|jpe?g|gif|webp|bmp|pdf|txt|csv|docx?|xlsx?|pptx?|zip|bin)$/i, '');
      var nm = base + '.' + t.ext;
      download(buf, nm, t.mime);
    }).catch(function (e) { toast('下载失败：' + (e && e.message ? e.message : '未知错误')); });
  }
  function closeDrawer() {
    $('mask').hidden = true; $('drawer').hidden = true;
    clearThumbs(); currentId = null;
  }

  /* ---------- 弹窗 ---------- */
  function openModal() { $('modalMask').hidden = false; $('modal').hidden = false; }
  function closeModal() {
    $('modalMask').hidden = true; $('modal').hidden = true;
    $('modal').classList.remove('wide', 'v45-reset-modal', 'v46-cred-modal');
    delete $('modal').dataset.credential; _modalYes = null;
  }
  /* ---------- 管理员专属登录：名称 + 密钥双重校验，凭据只在服务端比对摘要 ---------- */
  function adminApi(body) { return apiPostTo('./api/admin', body); }
  function adminOnNow() { return adminOn; }
  function applyAdminUI() {
    if (window.CyWorld && window.CyWorld.setAdmin) window.CyWorld.setAdmin(adminOn);
    if (window.CyCalendar && window.CyCalendar.setAdmin) window.CyCalendar.setAdmin(adminOn);
    var sc = $('adminSecurityCard');
    if (sc) sc.hidden = !adminOn;
    if (sc && adminOn) refreshCredentialStatus();
    renderAll();
  }
  /* 最高管理一次解锁、全部功能可用：本机最高管理密钥换发服务端管理员会话。
   * 行事历审核 / 客服工作台 / 公屏管理等只认服务端会话的功能随 adminOn 一并放行。
   * 离线（file:// 或纯静态）时跳过换票，本机报销端最高管理权限不受影响。 */
  function grantFullAdmin(keyPlain) {
    if (!online.enabled || adminOn || !keyPlain) return;
    return adminApi({ action: 'loginWithRoleKey', key: keyPlain }).then(function (j) {
      adminOn = true; adminName = (j && j.name) || '最高管理'; applyAdminUI();
    }).catch(function () { /* 换票失败不影响已获得的本机最高管理权限 */ });
  }
  /* 退出最高管理时同步注销服务端会话，避免本机角色已退、服务端仍放行的不一致 */
  function dropFullAdmin(silent) {
    if (!adminOn) { applyAdminUI(); return; }
    adminApi({ action: 'logout' }).catch(function () { }).then(function () {
      adminOn = false; adminName = ''; applyAdminUI();
      if (!silent) toast('已退出管理员');
    });
  }
  function adminOpen() {
    if (adminOn) { adminLogout(); return; }
    $('modalTitle').textContent = '管理员登录';
    $('modalBody').innerHTML =
      '<p class="hint">专属入口：<b>管理员名称与密钥必须同时正确</b>才可登录。登录后拥有全部功能的最高权限（报销审核、全部历史、公告、项目删除、行事历审核、客服端），并可在世界公屏删除任意消息。登录状态仅对当前浏览器有效，不写入共享数据、不参与任何导出。</p>' +
      '<div class="frow"><label class="req">管理员名称</label><input class="fin" id="admName" maxlength="40" autocomplete="off" placeholder="请输入管理员名称"></div>' +
      '<div class="frow"><label class="req">管理员密钥</label><div style="display:flex;gap:8px;align-items:center">' +
      '<input class="inp secret" id="admKey" type="text" autocomplete="off" inputmode="text" placeholder="请输入管理员密钥" style="flex:1;min-width:160px">' +
      '<button class="btn ghost sm" type="button" data-act="toggleSecret" data-for="admKey">显示</button></div></div>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">取消</button>' +
      '<button class="btn primary" data-act="adminLogin">登录</button>';
    openModal();
  }
  function adminLogin() {
    var name = (($('admName') || {}).value || '').trim();
    var key = (($('admKey') || {}).value || '').trim();
    if (!name || !key) { toast('请填写管理员名称与密钥'); return; }
    adminApi({ action: 'login', name: name, key: key }).then(function (j) {
      adminOn = true; adminName = j.name || '管理员';
      closeModal(); applyAdminUI(); toast('管理员登录成功：' + adminName);
    }).catch(function (e) { toast('登录失败：' + (e && e.message ? e.message : '名称或密钥不正确')); });
  }
  function adminLogout() {
    adminApi({ action: 'logout' }).catch(function () { }).then(function () {
      adminOn = false; adminName = '';
      /* 完全退出最高管理：本机角色同步清除，避免工作台/审核仍在、行事历审核等却重又上锁 */
      if (state.role === 'admin') state.role = null;
      saveState(); applyAdminUI(); toast('已退出管理员');
    });
  }
  function adminStatus() {
    return adminApi({ action: 'status' }).then(function (j) {
      adminOn = !!j.admin; adminName = adminOn ? (j.name || '管理员') : '';
      applyAdminUI();
    }).catch(function () { adminOn = false; adminName = ''; applyAdminUI(); });
  }
  /* ---------- v46 · 权限凭据总控台 ----------
   * 前端只展示凭据类别与“初始/已自定义”只读状态，不读取任何摘要或明文。
   * 新密码只在提交时发送给同源服务端；输入框在成功或失败后都会清空。 */
  var CRED_DEFS = [
    { id: 'admin', code: 'KEY_01', channel: 'ADMIN_LOGIN', name: '管理员登录密码', kind: '密码',
      scope: '管理员登录 · 全权最高会话', desc: '与管理员名称配合使用，登录后获得报销、公告、行事历、客服与公屏的全部管理权限。',
      effect: '旧管理员密码立即失效，所有管理员会话（包括当前浏览器）都会被注销，须用新密码重新登录。', action: '修改登录密码' },
    { id: 'role', code: 'KEY_02', channel: 'ROOT_UNLOCK', name: '最高管理解锁密钥', kind: '密钥',
      scope: '本机最高管理解锁 · 敏感操作复核', desc: '用于一次解锁全部功能、解锁删除项目，也可作为修改凭据时的身份复核方式。',
      effect: '旧解锁密钥立即失效，所有管理员会话（包括当前浏览器）会被注销，本机最高管理角色同时退出。', action: '修改解锁密钥' },
    { id: 'calendar', code: 'KEY_03', channel: 'CALENDAR_AUDIT', name: '行事历审核密钥', kind: '密钥',
      scope: '行事历项目审核 · 删除与汇总', desc: '独立进入行事历审核端，审批项目或管理已通过、已驳回项目及其材料汇总。',
      effect: '旧行事历审核密钥立即失效；已开启的审核端下次操作会被拒绝，管理员会话不受影响。', action: '修改审核密钥' },
    { id: 'service', code: 'KEY_04', channel: 'SUPPORT_DESK', name: '客服密钥', kind: '密钥',
      scope: '客服工作台 · 用户反馈处理', desc: '进入客服工作台查看用户反馈，并将反馈标记为已处理或重新打开。',
      effect: '旧客服密钥立即失效；已开启的客服工作台下次操作会被拒绝，管理员会话不受影响。', action: '修改客服密钥' }
  ];
  function findCredDef(id) {
    for (var i = 0; i < CRED_DEFS.length; i++) if (CRED_DEFS[i].id === id) return CRED_DEFS[i];
    return null;
  }
  function renderCredentialVault(items) {
    var box = $('vaultList');
    if (!box) return;
    var byId = {};
    (items || []).forEach(function (x) { if (x) byId[x.id] = x; });
    box.innerHTML = CRED_DEFS.map(function (d) {
      var status = items == null ? { label: '校验中…', cls: 'checking' } : null;
      if (!status) {
        var it = byId[d.id];
        if (!it) status = { label: '状态不可用', cls: 'error' };
        else if (it.error) status = { label: '存储异常 · 已上锁', cls: 'error' };
        else if (it.custom) status = { label: '● 已自定义', cls: 'custom' };
        else status = { label: '○ 初始凭据', cls: 'initial' };
      }
      return '<article class="v46-cred" data-cred-card="' + esc(d.id) + '">' +
        '<div class="v46-cred-head"><span class="v46-cred-code">' + esc(d.code) + ' // ' + esc(d.channel) + '</span>' +
        '<span class="v46-status ' + status.cls + '" id="credBadge-' + esc(d.id) + '">' + esc(status.label) + '</span></div>' +
        '<h4>' + esc(d.name) + '</h4><p>' + esc(d.desc) + '</p>' +
        '<div class="v46-cred-scope"><span>' + esc(d.scope) + '</span>' +
        '<button type="button" class="v46-cred-btn" data-act="credentialOpen" data-cred="' + esc(d.id) + '">' + esc(d.action) +
        '<span aria-hidden="true">↗</span></button></div></article>';
    }).join('');
  }
  function refreshCredentialStatus() {
    if (!online.enabled || !adminOn) return Promise.resolve();
    renderCredentialVault(null);
    return adminApi({ action: 'credentialStatus' }).then(function (j) {
      renderCredentialVault((j && j.items) || []);
      return j;
    }).catch(function () { renderCredentialVault([]); });
  }
  function credentialOpen(id) {
    if (!online.enabled || !adminOn) { toast('请先在线登录管理员，再修改凭据'); return; }
    var d = findCredDef(id);
    if (!d) { toast('未知的凭据类型'); return; }
    $('modal').classList.add('v45-reset-modal', 'v46-cred-modal');
    $('modal').dataset.credential = id;
    $('modalTitle').textContent = d.action;
    $('modalBody').innerHTML =
      '<div class="v46-modal-id"><span>' + esc(d.code) + '</span><b>' + esc(d.name) + '</b><i>' + esc(d.scope) + '</i></div>' +
      '<p class="hint">此操作仅对当前已验证的管理员会话开放。为防误触，请再次输入<b>当前管理员密码</b>或<b>最高管理解锁密钥</b>确认身份；无需填写旧的本条凭据。</p>' +
      '<div class="v45-warn"><b>修改后的影响</b><br>' + esc(d.effect) + ' 报销记录、人员资料、附件、审核员角色与本机身份登记不会改动。</div>' +
      '<div class="frow"><label class="req" for="credProof">当前管理员密码或最高管理解锁密钥</label><input class="fin" id="credProof" type="password" maxlength="128" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="用于确认本次修改"></div>' +
      '<div class="frow"><label class="req" for="credNew">' + esc('新' + d.name) + '</label><input class="fin" id="credNew" type="password" maxlength="128" autocomplete="new-password" autocapitalize="off" spellcheck="false" placeholder="至少 12 个字符"></div>' +
      '<div class="frow"><label class="req" for="credConfirm">再次输入' + esc('新' + d.name) + '</label><input class="fin" id="credConfirm" type="password" maxlength="128" autocomplete="new-password" autocapitalize="off" spellcheck="false" placeholder="两次输入必须一致"></div>' +
      '<p class="hint v45-policy"><b>凭据规则</b>：12–128 个字符，首尾不能有空格；不足 16 个字符时，请混合字母、数字或符号中的至少两类，或改用不少于 16 个字符的长口令。不能与任何初始或当前密码/密钥相同。此页面不保存、不记录输入内容，新值只以随机盐 scrypt 摘要保存在服务端。</p>';
    $('modalFoot').innerHTML = '<button class="btn ghost" type="button" data-act="modalClose">取消</button>' +
      '<button class="btn danger" type="button" id="credSaveBtn" data-act="credentialSubmit" data-cred="' + esc(id) + '">确认' + esc(d.action.replace(/^修改/, '')) + '</button>';
    openModal();
  }
  function credentialClearInputs() {
    ['credProof', 'credNew', 'credConfirm'].forEach(function (id) { var el = $(id); if (el) el.value = ''; });
  }
  function credentialSubmit(id) {
    if (adminResetBusy) return;
    id = id || ($('modal').dataset.credential || '');
    var d = findCredDef(id);
    var proofEl = $('credProof'), newEl = $('credNew'), againEl = $('credConfirm');
    var proof = (proofEl && proofEl.value) || '', nextRaw = (newEl && newEl.value) || '', againRaw = (againEl && againEl.value) || '';
    var label = d ? d.name : '凭据';
    if (!proof.trim()) { toast('请输入当前管理员密码或最高管理解锁密钥'); return; }
    if (!nextRaw) { toast('请输入新的' + label); return; }
    if (nextRaw !== nextRaw.trim()) { toast('新' + label + '首尾不能包含空格'); return; }
    if (Array.from(nextRaw).length < 12) { toast('新' + label + '至少需要 12 个字符'); return; }
    if (nextRaw !== againRaw) { toast('两次输入的新' + label + '不一致'); return; }
    if (nextRaw.trim() === proof.trim()) { toast('新' + label + '不能与用于确认的当前密码或解锁密钥相同'); return; }
    adminResetBusy = true;
    var btn = $('credSaveBtn');
    if (btn) { btn.disabled = true; btn.textContent = '正在写入安全舱…'; }
    adminApi({ action: 'rotateCredential', credential: id, proof: proof, newValue: nextRaw }).then(function (j) {
      adminResetBusy = false;
      credentialClearInputs();
      if (j && j.sessionsRevoked) {
        adminOn = false; adminName = '';
        if (state.role === 'admin') { state.role = null; saveState(); }
      }
      closeModal(); applyAdminUI();
      toast((j && j.msg) || (label + '已修改'));
    }).catch(function (e) {
      adminResetBusy = false;
      credentialClearInputs();
      var code = e && e.payload && e.payload.code;
      if (e && e.status === 403 && code === 'SESSION_REQUIRED') {
        adminOn = false; adminName = '';
        if (state.role === 'admin') { state.role = null; saveState(); }
        closeModal(); applyAdminUI();
      } else if (btn) {
        btn.disabled = false; btn.textContent = '确认' + (d ? d.action.replace(/^修改/, '') : '修改');
      }
      toast('修改失败：' + (e && e.message ? e.message : '请稍后重试'));
    });
  }
  /* 保留 v45 的数据属性入口，均交由统一凭据编辑器处理。 */
  function adminResetOpen() { credentialOpen('admin'); }
  function adminResetSubmit() { credentialSubmit('admin'); }

  function confirmDialog(title, text, onYes) {
    _modalYes = onYes;
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = '<p class="hint">' + esc(text) + '</p>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">取消</button>' +
      '<button class="btn danger" data-act="modalOk">确认</button>';
    openModal();
  }
  function openLogin() {
    var u = state.user || { username: '', academy: '', dept: '' };
    $('modalTitle').textContent = '身份登记';
    $('modalBody').innerHTML =
      '<p class="hint">用户名、书院、部门均为<b>手动填写</b>，网页版不获取任何微信资料；在线共享模式下，您提交的单据与材料会在本站服务端同步。</p>' +
      '<div class="frow"><label class="req">用户名</label><input class="fin" id="lgName" maxlength="40" value="' + esc(u.username) + '" placeholder="请输入姓名"></div>' +
      '<div class="frow"><label>书院</label><input class="fin" id="lgAcademy" maxlength="40" value="' + esc(u.academy) + '" placeholder="如：宸阳书院"></div>' +
      '<div class="frow"><label>部门</label><input class="fin" id="lgDept" maxlength="40" value="' + esc(u.dept) + '" placeholder="如：学生会"></div>' +
      '<label class="chk" style="margin-top:12px"><input type="checkbox" id="lgAgree"> 我已阅读并同意 <a href="#" data-act="privacyLink">《隐私协议》</a>（需主动勾选）</label>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="logout">退出登录</button>' +
      '<button class="btn primary" data-act="loginSubmit">进入系统</button>';
    openModal();
  }
  function openPrivacy() {
    var storeNote = online.enabled
      ? '2. 当前为<b>在线共享模式</b>：您填写的单据（含提交人姓名、部门等）、公告，以及您添加的<b>材料原始文件（含图片）</b>会保存在本站服务端，并在打开同一分享链接的设备间自动同步，以便各设备直接预览与一键导出；<b>身份登记、审核密钥与未读状态仍只留在本机浏览器</b>，不会上传。'
      : '2. 当前为<b>纯本地模式</b>：所有数据仅保存在当前浏览器的 localStorage 与 IndexedDB 中，不会自动上传服务器；仅在您主动配置「云同步」并点击上传时才会发送到您填写的网关地址。';
    $('modalTitle').textContent = '隐私协议（网页版）';
    $('modalBody').innerHTML = '<p class="hint">1. 本网页版仅采集您<b>手动填写</b>的用户名、书院、部门，以及您主动上传的报销材料；不获取微信昵称、头像、openid 等任何微信资料。<br>' +
      storeNote + '<br>' +
      '3. 您可通过「数据管理」导出备份、清理或清空全部数据。<br>' +
      '4. 未勾选同意前，不会写入任何身份信息。</p>';
    $('modalFoot').innerHTML = '<button class="btn primary" data-act="loginOpen">返回登记</button>';
    openModal();
  }
  function loginSubmit() {
    var name = ($('lgName').value || '').trim();
    if (!name) { toast('请填写用户名'); return; }
    if (!$('lgAgree').checked) { toast('请先阅读并勾选同意《隐私协议》'); return; }
    state.user = { username: name, academy: ($('lgAcademy').value || '').trim(), dept: ($('lgDept').value || '').trim() };
    saveState(); closeModal(); renderAll(); toast('已登记身份：' + name);
  }
  function logout() { state.user = null; saveState(); closeModal(); renderAll(); toast('已退出登录'); }

  /* ---------- 角色解锁（仅比对摘要，密钥明文不在网页中出现） ---------- */
  function unlock(target) {
    var input = $(target === 'history' ? 'histKey' : 'audKey');
    var plain = ((input && input.value) || '').trim();
    if (!plain) { toast('密钥错误，请重新输入'); return; }
    if (!online.enabled) {
      var role = keyRole(plain);
      if (!role) { toast('密钥错误，请重新输入'); return; }
      if (input) input.value = '';
      state.role = role; saveState(); renderAll(); toast('已解锁：' + roleLabel(role));
      return;
    }
    if (roleUnlockBusy) return;
    roleUnlockBusy = true;
    /* v46：在线时由服务端验证当前最高管理密钥并一次性换取全功能会话，
     * 不再以可被篡改的前端静态摘要作为在线权限依据。 */
    adminApi({ action: 'loginWithRoleKey', key: plain }).then(function (j) {
      roleUnlockBusy = false;
      if (input) input.value = '';
      state.role = 'admin'; adminOn = true; adminName = (j && j.name) || '最高管理';
      saveState(); applyAdminUI(); toast('已解锁：' + roleLabel('admin') + '，全部功能已接通');
    }).catch(function (e) {
      roleUnlockBusy = false;
      if (input) input.value = '';
      toast('密钥错误，请重新输入：' + (e && e.message ? e.message : '校验失败'));
    });
  }
  function roleLogout() {
    state.role = null; saveState(); dropFullAdmin(true); renderAll(); toast('已退出审核角色');
  }

  /* ---------- 提交端 ---------- */
  function initFormSelects() {
    $('fType').innerHTML = TYPES.map(function (t) { return '<option value="' + t + '">' + t + '</option>'; }).join('');
    $('fPay').innerHTML = PAY_METHODS.map(function (p) { return '<option value="' + esc(p) + '">' + esc(p) + '</option>'; }).join('');
    $('wStage').innerHTML = '<option value="">全部阶段</option>' + STAGES.map(function (s) {
      return '<option value="' + s.k + '">' + esc(s.name) + '</option>';
    }).join('');
    $('wType').innerHTML = '<option value="">全部类型</option>' + TYPES.map(function (t) {
      return '<option value="' + t + '">' + t + '</option>';
    }).join('');
  }
  function activeMats() { return getMaterials($('fType').value || '活动', $('fClothing').checked); }
  function totalFormFiles() {
    var n = 0; Object.keys(formFiles).forEach(function (k) { n += (formFiles[k] || []).length; });
    return n;
  }
  /* ---------- 报销端便捷导入 ----------
   * 所有入口共用一条导入管线：拖入文件/文件夹、选择文件/文件夹、拍照、粘贴图片。
   * 先校验格式、空文件、15 MB 单文件上限与 30 份总量；再用 SHA-256 对全文去重。
   * 文件名或文件夹路径命中关键词时自动归类；归错可用卡片内下拉框直接调整。 */
  var MAT_HINTS = [
    { key: 'invoice', re: /(发票|票据|invoice|fapiao|receipt)/i },
    { key: 'plan', re: /(策划|预算|方案|plan|budget|proposal)/i },
    { key: 'pay', re: /(支付|付款|转账|汇款|pay|payment|transfer)/i },
    { key: 'purchase', re: /(购买|订单|商品|采购|截图|purchase|order|goods)/i },
    { key: 'proof', re: /(证明|凭证|proof|evidence|certificate)/i },
    { key: 'claim', re: /(领用|清单|claim|checklist)/i }
  ];
  var MAX_ONE_FILE = 15 * 1024 * 1024;   // 单文件 15 MB，避免浏览器内存压力
  var MAX_SCAN_ENTRIES = 600;            // 拖入超大文件夹时最多扫描的文件数，避免页面卡顿
  var formImportBusy = false, formImportGen = 0, impProgTimer = null;
  var formPreviewUrls = {};
  function classifyMat(name) {
    for (var i = 0; i < MAT_HINTS.length; i++) if (MAT_HINTS[i].re.test(name)) return MAT_HINTS[i].key;
    return 'other';
  }
  function pickMatKey(sourceName) {
    var want = classifyMat(sourceName);
    var m = activeMats().find(function (x) { return x.key === want; });
    if (!m) return 'other';
    if (!m.multiple && (formFiles[want] || []).length) return 'other';
    return want;
  }
  function fmtBytes(n) {
    n = Math.max(0, Number(n) || 0);
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }
  function formPreviewUrl(f) {
    if (!f || typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return '';
    if (!/^(png|jpg|jpeg|gif|webp|bmp)$/i.test(String(f.ext || ''))) return '';
    if (formPreviewUrls[f.key]) return formPreviewUrls[f.key];
    try {
      var type = /^jpe?g$/i.test(f.ext) ? 'image/jpeg' : 'image/' + f.ext;
      var url = URL.createObjectURL(new Blob([toUint8(f._buf)], { type: type }));
      formPreviewUrls[f.key] = url;
      return url;
    } catch (e) { return ''; }
  }
  function revokeFormPreview(f) {
    if (!f || !formPreviewUrls[f.key]) return;
    try { URL.revokeObjectURL(formPreviewUrls[f.key]); } catch (e) { }
    delete formPreviewUrls[f.key];
  }
  function revokeFormPreviews() {
    Object.keys(formPreviewUrls).forEach(function (k) {
      try { URL.revokeObjectURL(formPreviewUrls[k]); } catch (e) { }
    });
    formPreviewUrls = {};
  }
  function emptyImportResult(total) {
    return { total: total || 0, added: 0, dup: 0, unsupported: 0, oversize: 0, empty: 0, ignored: 0,
      limit: 0, single: 0, failed: 0, byKey: {}, note: '' };
  }
  function setImportProgress(done, total, name) {
    var box = $('fImportProgress'), bar = $('fImportBar'), txt = $('fImportText'), pctEl = $('fImportPct'), track = $('fImportTrack');
    if (!box) return;
    box.hidden = false;
    var pct = total ? Math.round(Math.max(0, Math.min(done, total)) * 100 / total) : 0;
    if (bar) bar.style.width = pct + '%';
    if (track) track.setAttribute('aria-valuenow', String(pct));
    if (pctEl) pctEl.textContent = pct + '%';
    if (txt) txt.textContent = done < total
      ? ('正在导入 ' + (done + 1) + ' / ' + total + ' · ' + (name || '文件'))
      : ('已处理 ' + total + ' / ' + total + ' 份');
  }
  function hideImportProgress(fast) {
    clearTimeout(impProgTimer);
    impProgTimer = setTimeout(function () {
      var box = $('fImportProgress'); if (box) box.hidden = true;
    }, fast ? 350 : 1300);
  }
  function clearImportUI() {
    clearTimeout(impProgTimer);
    var p = $('fImportProgress'), s = $('fImportSummary');
    if (p) p.hidden = true;
    if (s) { s.hidden = true; s.textContent = ''; s.className = 'import-summary'; }
  }
  function importResultMessage(res) {
    var parts = [];
    Object.keys(res.byKey).forEach(function (k) { parts.push((MATNAME[k] || k) + ' ×' + res.byKey[k]); });
    var msg = res.added ? ('已添加 ' + res.added + ' 份' + (parts.length ? '：' + parts.join('、') : '')) : '未添加新文件';
    var skips = [];
    if (res.dup) skips.push('重复内容 ' + res.dup + ' 份');
    if (res.unsupported) skips.push('格式不支持 ' + res.unsupported + ' 份');
    if (res.oversize) skips.push('超过 15 MB ' + res.oversize + ' 份');
    if (res.empty) skips.push('空文件 ' + res.empty + ' 份');
    if (res.ignored) skips.push('系统/隐藏文件 ' + res.ignored + ' 份');
    if (res.single) skips.push('该板块仅单份 ' + res.single + ' 份');
    if (res.limit) skips.push('超出 ' + MAX_FILES + ' 份上限 ' + res.limit + ' 份');
    if (res.failed) skips.push('读取或保存失败 ' + res.failed + ' 份');
    if (skips.length) msg += '；已跳过：' + skips.join('、');
    if (res.note) msg += '（' + res.note + '）';
    return msg;
  }
  function showImportSummary(res) {
    var el = $('fImportSummary'); if (!el) return;
    var msg = importResultMessage(res);
    var skipped = res.dup + res.unsupported + res.oversize + res.empty + res.ignored + res.single + res.limit + res.failed;
    el.textContent = msg;
    el.className = 'import-summary' + ((!res.added || skipped) ? ' warn' : '');
    el.hidden = false;
    toast(msg);
  }
  async function collectEntries(reader) {
    var out = [];
    while (out.length < MAX_SCAN_ENTRIES) {
      var batch = await new Promise(function (resolve) {
        try { reader.readEntries(function (items) { resolve(items || []); }, function () { resolve([]); }); }
        catch (e) { resolve([]); }
      });
      if (!batch.length) break;
      out.push.apply(out, batch);
    }
    return out;
  }
  /* 拖入文件夹：用 webkitGetAsEntry 只取文件条目，保留相对路径供归类，不读取目录外的内容。 */
  function collectDroppedFiles(dt) {
    try {
      var roots = [];
      Array.from(dt.items || []).forEach(function (it) {
        if (it.kind !== 'file' || typeof it.webkitGetAsEntry !== 'function') return;
        var entry = it.webkitGetAsEntry();
        if (entry) roots.push(entry);
      });
      if (!roots.length) return Promise.resolve({ files: Array.from(dt.files || []), truncated: false });
      var out = [];
      function walk(entry) {
        if (!entry || out.length >= MAX_SCAN_ENTRIES) return Promise.resolve();
        if (entry.isFile) {
          return new Promise(function (resolve) {
            try {
              entry.file(function (f) {
                try { f._rel = entry.fullPath || f.name; } catch (e) { }
                out.push(f); resolve();
              }, function () { resolve(); });
            } catch (e) { resolve(); }
          });
        }
        if (entry.isDirectory) {
          return collectEntries(entry.createReader()).then(function (entries) {
            return entries.reduce(function (p, child) {
              return p.then(function () { return out.length < MAX_SCAN_ENTRIES ? walk(child) : null; });
            }, Promise.resolve());
          });
        }
        return Promise.resolve();
      }
      return roots.reduce(function (p, r) { return p.then(function () { return walk(r); }); }, Promise.resolve()).then(function () {
        return { files: out, truncated: out.length >= MAX_SCAN_ENTRIES };
      });
    } catch (e) {
      return Promise.resolve({ files: Array.from((dt && dt.files) || []), truncated: false });
    }
  }
  function mimeImageExt(type) {
    var m = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' };
    return m[String(type || '').toLowerCase()] || '';
  }
  /* 剪贴板图片通常叫 image.png；改成可读且唯一的文件名，保留原文件名的粘贴项不改。 */
  function normalizePastedFile(f, index, count) {
    var generic = !f.name || /^(image|blob)(\s*\(\d+\))?\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name);
    if (!generic) return f;
    var ext = mimeImageExt(f.type) || String(guessExt(f.name) || '').toLowerCase();
    if (!ext) return f;
    var d = new Date();
    var stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    try {
      return new File([f], '粘贴图片-' + stamp + (count > 1 ? '-' + (index + 1) : '') + '.' + ext,
        { type: f.type || ('image/' + ext), lastModified: d.getTime() });
    } catch (e) { return f; }
  }
  /* 统一导入管线。opts.targetKey 指定板块（卡片拖放 / 分板块选择文件）；不传则自动归类。 */
  function importFormFiles(rawFiles, opts) {
    opts = opts || {};
    if (formImportBusy) { toast('正在导入上一批材料，请稍候'); return Promise.resolve(null); }
    var files = Array.from(rawFiles || []);
    if (!files.length) { toast('没有发现可导入的文件'); return Promise.resolve(null); }
    formImportBusy = true;
    var gen = formImportGen;
    clearTimeout(impProgTimer);
    var summaryEl = $('fImportSummary'); if (summaryEl) summaryEl.hidden = true;
    var res = emptyImportResult(files.length), candidates = [];
    files.forEach(function (f) {
      var nm = String(f.name || '');
      if (/^(thumbs\.db|desktop\.ini)$/i.test(nm) || /^(\.|~\$)/.test(nm)) { res.ignored++; return; }
      var ext = String(guessExt(nm) || '').toLowerCase();
      if (!ext || !ALLOW_EXT[ext]) { res.unsupported++; return; }
      if (!f.size) { res.empty++; return; }
      if (f.size > MAX_ONE_FILE) { res.oversize++; return; }
      candidates.push(f);
    });
    if (opts.truncated) res.note = '文件夹内容较多，仅扫描前 ' + MAX_SCAN_ENTRIES + ' 项';
    setImportProgress(0, candidates.length, candidates[0] ? candidates[0].name : '');
    return Promise.resolve().then(async function () {
      var seen = {};
      var existing = [];
      Object.keys(formFiles).forEach(function (k) { (formFiles[k] || []).forEach(function (f) { existing.push(f); }); });
      var digests = await Promise.all(existing.map(function (f) { return digestOf(f); }));
      digests.forEach(function (d, i) { if (d && !seen[d]) seen[d] = existing[i].name; });
      for (var i = 0; i < candidates.length; i++) {
        if (gen !== formImportGen) break;
        var file = candidates[i];
        setImportProgress(i, candidates.length, file.name);
        if (totalFormFiles() >= MAX_FILES) { res.limit += candidates.length - i; break; }
        try {
          var key, src = file.webkitRelativePath || file._rel || file.name;
          if (opts.targetKey) {
            var mat = activeMats().find(function (m) { return m.key === opts.targetKey; });
            if (!mat) { res.failed++; continue; }
            if (!mat.multiple && (formFiles[mat.key] || []).length) { res.single++; continue; }
            key = mat.key;
          } else key = pickMatKey(src);
          var buf = await file.arrayBuffer();
          if (!buf || !buf.byteLength) { res.empty++; continue; }
          var bytes = new Uint8Array(buf);
          var digest = await digestOf({ _buf: bytes });
          if (digest && seen[digest]) { res.dup++; continue; }
          var fkey = uid();
          await putFile(fkey, bytes);
          var ext = String(guessExt(file.name) || 'bin').toLowerCase();
          var stored = {
            name: file.name, ext: ext, size: bytes.byteLength,
            type: /^(png|jpg|jpeg|gif|webp|bmp|avif)$/i.test(ext) ? 'image' : 'file',
            key: fkey, path: '', fileID: '', _buf: bytes, _sha: digest
          };
          (formFiles[key] || (formFiles[key] = [])).push(stored);
          if (digest) seen[digest] = stored.name;
          res.added++; res.byKey[key] = (res.byKey[key] || 0) + 1;
          renderFormMats();
        } catch (e) { res.failed++; }
      }
      setImportProgress(candidates.length, candidates.length, '');
    }).catch(function (e) {
      res.failed++; res.note = (res.note ? res.note + '；' : '') + '导入中断：' + ((e && e.message) || '未知错误');
    }).then(function () {
      formImportBusy = false;
      if (gen !== formImportGen) return res;
      renderFormMats();
      showImportSummary(res);
      hideImportProgress(!res.added);
      return res;
    });
  }
  function onBulkFiles(fileList) { return importFormFiles(fileList, {}); }
  function bindBulkDrop() {
    var hub = $('fBulkDrop'), mats = $('fMats');
    if (hub) {
      ['dragenter', 'dragover'].forEach(function (ev) {
        hub.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; hub.classList.add('over'); });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        hub.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); hub.classList.remove('over'); });
      });
      hub.addEventListener('drop', function (e) {
        collectDroppedFiles(e.dataTransfer).then(function (batch) {
          if (!batch.files.length) { toast('未发现可导入的文件'); return; }
          return importFormFiles(batch.files, { truncated: batch.truncated });
        });
      });
    }
    if (mats) {
      mats.addEventListener('dragover', function (e) {
        var block = e.target && e.target.closest ? e.target.closest('.mat-block[data-mat-key]') : null;
        if (!block || !mats.contains(block)) return;
        e.preventDefault(); e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        Array.prototype.forEach.call(mats.querySelectorAll('.mat-block.over'), function (b) { if (b !== block) b.classList.remove('over'); });
        block.classList.add('over');
      });
      mats.addEventListener('dragleave', function (e) {
        var block = e.target && e.target.closest ? e.target.closest('.mat-block[data-mat-key]') : null;
        if (block && !block.contains(e.relatedTarget)) block.classList.remove('over');
      });
      mats.addEventListener('drop', function (e) {
        var block = e.target && e.target.closest ? e.target.closest('.mat-block[data-mat-key]') : null;
        if (!block || !mats.contains(block)) return;
        e.preventDefault(); e.stopPropagation();
        Array.prototype.forEach.call(mats.querySelectorAll('.mat-block.over'), function (b) { b.classList.remove('over'); });
        var key = block.dataset.matKey;
        collectDroppedFiles(e.dataTransfer).then(function (batch) {
          if (!batch.files.length) { toast('未发现可导入的文件'); return; }
          return importFormFiles(batch.files, { targetKey: key, truncated: batch.truncated });
        });
      });
    }
    /* 防止拖到页面其它区域时浏览器直接打开文件、离开当前页 */
    document.addEventListener('dragover', function (e) { e.preventDefault(); });
    document.addEventListener('drop', function (e) {
      e.preventDefault();
      Array.prototype.forEach.call(document.querySelectorAll('.import-hub.over,.mat-block.over'), function (b) { b.classList.remove('over'); });
    });
    /* 粘贴截图/复制的图片文件：仅提交页处理；输入框里粘贴普通文字保持浏览器默认行为。 */
    document.addEventListener('paste', function (e) {
      if (currentTab !== 'submit' || !$('fMats')) return;
      var dt = e.clipboardData; if (!dt) return;
      var files = [];
      Array.from(dt.items || []).forEach(function (it) {
        if (it.kind !== 'file' || typeof it.getAsFile !== 'function') return;
        var f = it.getAsFile(); if (f) files.push(f);
      });
      if (!files.length && dt.files && dt.files.length) files = Array.from(dt.files);
      if (!files.length) return;
      var t = e.target, types = Array.from(dt.types || []);
      var editable = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (editable && types.indexOf('text/plain') >= 0 && dt.getData('text/plain')) return;
      e.preventDefault();
      files = files.map(function (f, i) { return normalizePastedFile(f, i, files.length); });
      importFormFiles(files, {});
    });
  }

  function renderFormMats() {
    var mats = activeMats();
    $('fMats').innerHTML = mats.map(function (m) {
      var list = formFiles[m.key] || [];
      var status = list.length
        ? '<span class="mat-status ok">✓ 已选 ' + list.length + ' 份</span>'
        : (m.required ? '<span class="mat-status req">待添加</span>' : '<span class="mat-status">未添加</span>');
      var body = list.length
        ? '<div class="mat-files">' + list.map(function (f, i) {
            var url = formPreviewUrl(f);
            var thumb = url
              ? '<button type="button" class="mat-thumb" data-act="previewFormMat" data-key="' + esc(m.key) + '" data-i="' + i + '" aria-label="预览大图：' + esc(f.name) + '" title="点击预览大图"><img src="' + url + '" alt="" draggable="false"></button>'
              : '<span class="mat-file-ico" aria-hidden="true">' + esc(String(f.ext || 'file').toUpperCase().slice(0, 4)) + '</span>';
            var move = mats.length > 1
              ? '<select class="mat-move" data-move-key="' + esc(m.key) + '" data-move-i="' + i + '" aria-label="调整「' + esc(f.name) + '」的分类" title="分类不对？可直接调整">' +
                mats.map(function (x) { return '<option value="' + esc(x.key) + '"' + (x.key === m.key ? ' selected' : '') + '>' + esc(MATNAME[x.key] || x.key) + '</option>'; }).join('') + '</select>'
              : '';
            return '<div class="mat-file">' + thumb +
              '<div class="mat-file-info"><div class="mat-file-name" title="' + esc(f.name) + '">' + esc(f.name) + '</div>' +
              '<div class="mat-file-meta"><span>' + esc(String(f.ext || '').toUpperCase()) + ' · ' + fmtBytes(f.size) + '</span>' + move + '</div></div>' +
              '<button type="button" class="mat-remove" data-act="delMat" data-key="' + esc(m.key) + '" data-i="' + i + '" aria-label="移除：' + esc(f.name) + '" title="移除">×</button></div>';
          }).join('') + '</div>'
        : '<div class="mat-empty">' + (m.required ? '<span class="mat-empty-req">必交项，尚未上传</span>' : '<span>暂无文件</span>') +
          '<span class="mat-empty-tip">可把文件拖到本卡片，或点右上角「选择文件」；分类不对可随时调整</span></div>';
      return '<div class="mat-block' + (list.length ? ' has-file' : '') + '" data-mat-key="' + esc(m.key) + '"><div class="mat-hd">' +
        '<div class="n">' + esc(MATNAME[m.key] || m.key) + status +
        (m.multiple ? '' : '<span class="opt">仅单份</span>') + '</div>' +
        '<label class="btn ghost sm file-btn">' + (list.length ? '继续添加' : '选择文件') + '<input type="file" data-mat="' + esc(m.key) + '" ' +
        (m.multiple ? 'multiple' : '') + ' hidden accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip"></label></div>' +
        body + '</div>';
    }).join('');
    var n = totalFormFiles();
    $('fCount').textContent = '已选 ' + n + ' / ' + MAX_FILES + ' 份';
    if ($('fBulkCount')) $('fBulkCount').textContent = n + ' / ' + MAX_FILES;
  }
  /* ---------- 本机表单草稿：仅写 localStorage，不进入共享 state / 服务端 ---------- */
  var K_DRAFT = 'cy_web_v2_formdraft';
  function draftRead() {
    try {
      var d = JSON.parse(localStorage.getItem(K_DRAFT) || 'null');
      return d && typeof d === 'object' ? d : null;
    } catch (e) { return null; }
  }
  function draftWrite() {
    var d = {
      type: $('fType').value, pay: $('fPay').value, clothing: !!$('fClothing').checked,
      reason: $('fReason').value, total: $('fTotal').value, note: $('fNote').value, savedAt: Date.now()
    };
    try { localStorage.setItem(K_DRAFT, JSON.stringify(d)); } catch (e) { return false; }
    renderDraftTip(); return true;
  }
  function draftApply() {
    var d = draftRead();
    if (!d) { toast('本机还没有草稿'); return; }
    if (d.type) $('fType').value = d.type;
    if (d.pay) $('fPay').value = d.pay;
    $('fClothing').checked = !!d.clothing;
    $('fReason').value = d.reason || '';
    $('fTotal').value = d.total || '';
    $('fNote').value = d.note || '';
    $('fTotalFmt').textContent = fmtMoney(parseFloat(d.total) || 0);
    renderFormMats(); renderDraftTip(); updateFormMeta();
    toast('已带入本机草稿（材料文件需重新选择）');
  }
  function draftClear() {
    try { localStorage.removeItem(K_DRAFT); } catch (e) { }
    renderDraftTip();
  }
  function renderDraftTip() {
    var el = $('draftTip'); if (!el) return;
    var d = draftRead();
    el.textContent = d ? ('本机草稿：' + fmtTime(d.savedAt)) : '草稿仅保存在本机';
  }
  /* 表单即时反馈：字数进度、金额可读格式与明显的错误态（不阻塞输入）。 */
  function updateFormMeta() {
    var r = $('fReason'), n = $('fNote'), t = $('fTotal');
    if (!r || !t) return;
    if ($('fReasonCnt')) $('fReasonCnt').textContent = r.value.length + ' / 200';
    if ($('fNoteCnt')) $('fNoteCnt').textContent = n.value.length + ' / 500';
    var tv = String(t.value || '').trim(), amount = parseFloat(tv);
    var bad = tv !== '' && (!isFinite(amount) || amount <= 0 || amount > 1e9);
    t.setAttribute('aria-invalid', bad ? 'true' : 'false');
    if ($('fTotalFmt')) $('fTotalFmt').textContent = fmtMoney(isFinite(amount) && amount > 0 ? amount : 0);
    if ($('fTotalHint')) $('fTotalHint').textContent = bad ? '金额需大于 0 且不超过 10 亿元，请核对' : (tv ? '已按人民币（元）记录，提交前会再次校验' : '请填写实际报销金额（元）');
  }

  /* ---------- 提交前智能校验：必交项 / 格式 / 大小 / 重复内容 ---------- */
  var ALLOW_EXT = {
    png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, bmp: 1, pdf: 1,
    txt: 1, csv: 1, doc: 1, docx: 1, xls: 1, xlsx: 1, ppt: 1, pptx: 1, zip: 1
  };
  function digestOf(f) {
    return Promise.resolve().then(function () {
      if (!f || !f._buf) return '';
      var b = toUint8(f._buf);
      if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle && window.crypto.subtle.digest) {
        return window.crypto.subtle.digest('SHA-256', b).then(function (ab) {
          var u = new Uint8Array(ab), s = '';
          for (var i = 0; i < u.length; i++) s += ('0' + u[i].toString(16)).slice(-2);
          return 'sha:' + s;
        }).catch(function () { return 'sha:' + sha256(b); });
      }
      return 'sha:' + sha256(b);
    });
  }
  function renderCheck(problems, warns) {
    var box = $('fCheck'); if (!box) return;
    box.hidden = false;
    if (!problems.length && !warns.length) {
      box.className = 'form-check ok';
      box.innerHTML = '<div class="ck-h">✓ 校验通过：必交材料齐全，文件格式与大小合规</div>';
      return;
    }
    box.className = 'form-check';
    var html = '<div class="ck-h">校验结果：' + problems.length + ' 项必改、' + warns.length + ' 项提醒</div><ul>';
    problems.forEach(function (p) { html += '<li class="ck-e">' + esc(p) + '</li>'; });
    warns.forEach(function (w) { html += '<li class="ck-w">' + esc(w) + '</li>'; });
    box.innerHTML = html + '</ul>';
  }
  /* 跨单据重复报销检测：同一提交人 + 同一事由 + 同一金额，排除撤回与退回的单据 */
  function duplicateCheck() {
    try {
      var me = state.user ? state.user.username : '';
      if (!me) return [];
      var fr = $('fReason'), ft = $('fTotal');
      if (!fr || !ft) return [];
      var reason = (fr.value || '').trim().toLowerCase();
      var total = parseFloat(ft.value) || 0;
      if (!reason || !total) return [];
      return state.records.filter(function (r) {
        if (isWithdrawn(r) || r.rejected) return false;
        if ((r.userId || r.name || '') !== me) return false;
        if (String(r.reason || '').trim().toLowerCase() !== reason) return false;
        if (Math.abs((Number(r.total) || 0) - total) > 0.001) return false;
        return true;
      }).map(function (r) { return r.id; });
    } catch (e) { return []; }
  }
  function checkForm() {
    var problems = [], mats = activeMats();
    mats.forEach(function (m) {
      var arr = formFiles[m.key] || [], label = MATNAME[m.key] || m.key;
      if (m.required && !arr.length) problems.push('缺少必交材料【' + label + '】');
      if (m.multiple === false && arr.length > 1) problems.push('【' + label + '】仅支持单份，当前已选 ' + arr.length + ' 份');
      arr.forEach(function (f) {
        var e = String(f.ext || '').toLowerCase();
        if (!ALLOW_EXT[e]) problems.push('【' + label + '】「' + f.name + '」格式不受支持（.' + e + '）');
        if (Number(f.size) > MAX_ONE_FILE) problems.push('【' + label + '】「' + f.name + '」超过单文件 15 MB 上限');
      });
    });
    var all = [];
    Object.keys(formFiles).forEach(function (k) {
      (formFiles[k] || []).forEach(function (f) { all.push({ k: k, f: f }); });
    });
    if (!all.length) problems.push('尚未选择任何报销材料');
    return Promise.all(all.map(function (x) { return digestOf(x.f); })).then(function (ds) {
      var seen = {}, warns = [];
      all.forEach(function (x, i) {
        var d = ds[i]; if (!d) return;
        if (seen[d]) warns.push('「' + x.f.name + '」与「' + seen[d] + '」内容相同，可能重复上传');
        else seen[d] = x.f.name;
      });
      /* 跨单据重复报销检测：同提交人 + 同事由 + 同金额，且未撤回 / 未退回 */
      var dup = duplicateCheck();
      if (dup.length) warns.push('可能重复报销：已有 ' + dup.length + ' 条相同事由与金额的单据（' + dup.slice(0, 2).join('、') + '），请核对后再提交');
      renderCheck(problems, warns);
      return { ok: !problems.length, problems: problems, warns: warns };
    }).catch(function () {
      renderCheck(problems, []);
      return { ok: !problems.length, problems: problems, warns: [] };
    });
  }

  function resetForm() {
    formImportGen++;
    revokeFormPreviews();
    clearImportUI();
    formFiles = {};
    var ck = $('fCheck'); if (ck) { ck.hidden = true; ck.innerHTML = ''; ck.className = 'form-check'; }
    $('fReason').value = ''; $('fTotal').value = ''; $('fTotalFmt').textContent = '¥0.00';
    $('fNote').value = ''; $('fClothing').checked = false;
    $('fType').selectedIndex = 0; $('fPay').selectedIndex = 0;
    renderFormMats(); updateFormMeta();
  }
  function onMatFiles(input) {
    var key = input.dataset.mat;
    var files = Array.from(input.files || []);
    input.value = '';
    if (!files.length) return;
    return importFormFiles(files, { targetKey: key });
  }
  /* 分类调整只移动引用，不重复写文件，也不改动已经填好的表单内容。 */
  function moveFormMat(key, i, to) {
    var from = formFiles[key] || [], f = from[i];
    if (!f) return;
    var target = activeMats().find(function (m) { return m.key === to; });
    if (!target || to === key) { renderFormMats(); return; }
    if (!target.multiple && (formFiles[to] || []).length) {
      toast('「' + (MATNAME[to] || to) + '」仅支持单份，请先移除原有文件');
      renderFormMats(); return;
    }
    from.splice(i, 1);
    (formFiles[to] || (formFiles[to] = [])).push(f);
    renderFormMats();
    toast('已调整到「' + (MATNAME[to] || to) + '」');
  }
  function previewFormMat(key, i) {
    var f = (formFiles[key] || [])[i];
    if (!f) return;
    var url = formPreviewUrl(f);
    if (!url) { toast('该文件暂不支持图片预览'); return; }
    $('modalTitle').textContent = f.name + ' · ' + fmtBytes(f.size);
    $('modalBody').innerHTML = '<div class="mat-pv-wrap"><img src="' + url + '" alt="' + esc(f.name) + ' 的预览图"></div>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">关闭</button>';
    openModal();
  }
  function delMat(key, i) {
    var arr = formFiles[key] || [];
    var f = arr[i]; if (!f) return;
    revokeFormPreview(f);
    if (f.key) delFile(f.key);
    arr.splice(i, 1); renderFormMats();
  }
  var submitting = false;
  function setSubmitting(on) {
    submitting = !!on;
    var btns = document.querySelectorAll('[data-act="submitForm"]');
    Array.prototype.forEach.call(btns, function (b) {
      b.disabled = !!on; b.setAttribute('aria-busy', on ? 'true' : 'false');
      if (!b.getAttribute('data-label')) b.setAttribute('data-label', b.textContent);
      b.textContent = on ? '正在校验并提交…' : b.getAttribute('data-label');
    });
  }
  function submitForm() {
    if (submitting) { toast('正在提交，请勿重复点击'); return; }
    if (formImportBusy) { toast('材料仍在导入，请稍候再提交'); return; }
    if (!state.user) { toast('请先完成身份登记'); openLogin(); return; }
    var reason = ($('fReason').value || '').trim();
    var total = parseFloat($('fTotal').value) || 0;
    if (!reason) { toast('请填写报销事由'); $('fReason').focus(); return; }
    if (!(total > 0) || !isFinite(total)) { toast('请填写大于 0 的报销总额'); $('fTotal').focus(); return; }
    if (total > 1e9) { toast('报销总额超出合理范围，请核对'); $('fTotal').focus(); return; }
    setSubmitting(true);
    checkForm().then(function (res) {
      if (!res.ok) { setSubmitting(false); toast('请先修正 ' + res.problems.length + ' 项问题后再提交'); return; }
      if (res.warns.length) toast('提醒：' + res.warns[0]);
      var materialObj = {};
      var now = Date.now(), by = whoAmI();
      Object.keys(formFiles).forEach(function (k) {
        if ((formFiles[k] || []).length) {
          materialObj[k] = formFiles[k].map(function (f) {
            return {
              name: f.name, ext: f.ext, size: f.size, type: f.type, key: f.key, path: '', fileID: '',
              round: 1, addedAt: now, addedBy: by
            };
          });
        }
      });
      var rec = {
        id: genId('R'), userId: state.user.username, name: state.user.username, sid: '',
        academy: state.user.academy || '', dept: state.user.dept || '', phone: '',
        reason: reason, type: $('fType').value, payMethod: $('fPay').value,
        clothing: $('fClothing').checked, total: total, note: ($('fNote').value || '').trim(),
        materials: materialObj, stage: 0, rejected: false, rejectReason: '', rejectAt: 0,
        rejectBy: '', rejectLog: [], stageLog: { 0: now }, createdAt: now, updatedAt: now
      };
      state.records.unshift(rec);
      try { localStorage.removeItem(K_DRAFT); } catch (e) { }
      renderDraftTip();
      saveState(); resetForm(); renderAll();
      setSubmitting(false);
      toast('提交成功：' + rec.id);
    }).catch(function (e) {
      setSubmitting(false);
      toast('提交失败：' + ((e && e.message) || '未知错误'));
    });
  }

  /* ---------- 审核流转（对齐 store.js toggleStage / rejectRecord） ---------- */
  function clearRejectActive(rec) {
    rec.rejected = false; rec.rejectReason = ''; rec.rejectAt = 0; rec.rejectBy = '';
  }
  function toggleStage(k) {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r || !isAuditor()) return;
    if (isArchived(r)) { toast('该单据已学年归档，只读不可编辑'); return; }
    var v = Number(k);
    r.stageLog = r.stageLog || {};
    if (r.rejected && v <= r.stage) clearRejectActive(r);
    else if (v > r.stage) { r.stage = v; r.stageLog[v] = Date.now(); clearRejectActive(r); }
    else { r.stage = v; clearRejectActive(r); }
    r.updatedAt = Date.now();
    saveState(); renderAll(); openDrawer(r.id, 'audit');
    toast('流程已更新为「' + STAGES[v].name + '」');
  }
  function rejectOpen() {
    $('modalTitle').textContent = '退回申请（必填原因）';
    $('modalBody').innerHTML = '<p class="hint">退回后单据回到「已提交」阶段，原因将展示给提交人。</p>' +
      '<textarea class="fin" id="rejText" maxlength="200" placeholder="请输入退回原因（必填）"></textarea>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">取消</button>' +
      '<button class="btn danger" data-act="rejectConfirm">确认退回</button>';
    openModal();
  }
  function rejectConfirm() {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) { closeModal(); return; }
    if (isArchived(r)) { closeModal(); toast('该单据已学年归档，只读不可编辑'); return; }
    var txt = ($('rejText').value || '').trim();
    if (!txt) { toast('请填写退回原因'); return; }
    r.rejected = true; r.stage = 0;
    r.rejectReason = txt; r.rejectAt = Date.now(); r.rejectBy = roleLabel(isAdmin() ? 'admin' : state.role);
    r.rejectLog = r.rejectLog || [];
    r.rejectLog.push({ reason: txt, by: r.rejectBy, at: r.rejectAt });
    r.updatedAt = Date.now();
    saveState(); closeModal(); renderAll(); openDrawer(r.id, 'audit');
    toast('已退回该申请');
  }
  /* ---------- 批量审核：对勾选单据逐条复用单条流转规则，逐条留痕 ----------
   * 仅作用于当前审核列表勾选项，跳过已完成 / 已撤回 / 已退回的单据；
   * 批量退回要求填写统一原因，写入每条单据的 rejectLog。 */
  function auditSelectedRecords() {
    var ids = auditSelected.size ? auditSelected : new Set();
    return auditFiltered().filter(function (r) { return ids.has(r.id) && !isArchived(r); });
  }
  function auditBatchAdvance() {
    if (!isAuditor()) { toast('请先解锁审核身份'); return; }
    var list = auditSelectedRecords();
    if (!list.length) { toast('请先勾选要批量通过的单据'); return; }
    var done = list.filter(function (r) { return !r.rejected && r.stage >= 4; }).length;
    var work = list.filter(function (r) { return !r.rejected && r.stage < 4; });
    if (!work.length) { toast('所选单据均已处于「项目已完成」，无需再次推进'); return; }
    var stamp = Date.now();
    work.forEach(function (r) {
      var v = Math.min(4, (Number(r.stage) || 0) + 1);
      r.stageLog = r.stageLog || {};
      r.stage = v; r.stageLog[v] = stamp;
      if (r.rejected) clearRejectActive(r);
      r.updatedAt = stamp;
    });
    auditSelected.clear();
    saveState(); renderAll();
    toast('已批量通过 ' + work.length + ' 条' + (done ? '，跳过已完成 ' + done + ' 条' : ''));
  }
  function auditBatchRejectOpen() {
    if (!isAuditor()) { toast('请先解锁审核身份'); return; }
    if (!auditSelectedRecords().length) { toast('请先勾选要批量退回的单据'); return; }
    $('modalTitle').textContent = '批量退回（必填原因）';
    $('modalBody').innerHTML = '<p class="hint">将对勾选的 ' + auditSelectedRecords().length +
      ' 条单据统一填写退回原因，退回后均回到「已提交」阶段。已完成 / 已退回的单据会自动跳过。</p>' +
      '<textarea class="fin" id="rejText" maxlength="200" placeholder="请输入退回原因（必填）"></textarea>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">取消</button>' +
      '<button class="btn danger" data-act="auditBatchRejectConfirm">确认批量退回</button>';
    openModal();
  }
  function auditBatchRejectConfirm() {
    var txt = (($('rejText') || {}).value || '').trim();
    if (!txt) { toast('请填写退回原因'); return; }
    var list = auditSelectedRecords().filter(function (r) { return !r.rejected && r.stage < 4; });
    if (!list.length) { toast('所选单据均已退回或已完成，无需处理'); return; }
    var by = roleLabel(isAdmin() ? 'admin' : state.role), stamp = Date.now(), skipped = auditSelectedRecords().length - list.length;
    list.forEach(function (r) {
      r.rejected = true; r.stage = 0;
      r.rejectReason = txt; r.rejectAt = stamp; r.rejectBy = by;
      r.rejectLog = r.rejectLog || [];
      r.rejectLog.push({ reason: txt, by: by, at: stamp });
      r.updatedAt = stamp;
    });
    auditSelected.clear();
    saveState(); closeModal(); renderAll();
    toast('已批量退回 ' + list.length + ' 条' + (skipped ? '，跳过 ' + skipped + ' 条' : ''));
  }
  function deleteRec() {
    if (!isAdmin()) { toast('仅最高管理可删除项目'); return; }
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) return;
    if (isArchived(r)) { toast('该单据已学年归档，只读不可删除'); return; }
    confirmDialog('删除单据', '确认删除《' + r.reason + '》及其全部材料？此操作不可恢复。', function () {
      releaseRecordFiles(r).then(function () {
        state.records = state.records.filter(function (x) { return x.id !== r.id; });
        selected.delete(r.id);
        saveState(); closeDrawer(); renderAll(); toast('已删除单据');
      });
    });
  }
  /* 撤回：单据退出审核流程、回到可编辑状态；材料保留以便修改后重新提交 */
  function withdrawRec() {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) return;
    if (isArchived(r)) { toast('该单据已学年归档，只读不可撤回'); return; }
    if (!state.user && !isAdmin() && !isAuditor()) { toast('请先完成身份登记'); return; }
    if (isWithdrawn(r)) { toast('该单据已处于撤回状态'); return; }
    confirmDialog('撤回单据', '确认撤回《' + esc(r.reason) + '》？撤回后将退出审核流程，修改材料后可重新提交。', function () {
      r.withdrawn = true;
      r.withdrawLog = r.withdrawLog || [];
      r.withdrawLog.push({ at: Date.now(), by: whoAmI() });
      r.updatedAt = Date.now();
      saveState(); renderAll(); openDrawer(r.id, 'track');
      toast('已撤回，可在「进度」中修改后重新提交');
    });
  }
  /* 重新提交：撤销撤回态与退回态，阶段重置为 0 重新进入审核 */
  function resubmitRec() {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) return;
    if (!state.user && !isAdmin() && !isAuditor()) { toast('请先完成身份登记'); return; }
    var mats = getMaterials(r.type || '活动', !!r.clothing);
    for (var i = 0; i < mats.length; i++) {
      if (mats[i].required && !(r.materials && (r.materials[mats[i].key] || []).length)) {
        toast('请补充【' + (MATNAME[mats[i].key] || mats[i].key) + '】后再提交'); return;
      }
    }
    confirmDialog('重新提交', '确认重新提交《' + esc(r.reason) + '》？将回到「已提交」阶段重新进入审核流程。', function () {
      var now = Date.now();
      r.withdrawn = false;
      clearRejectActive(r);
      r.stage = 0;
      r.stageLog = { 0: now };
      r.reSubmitLog = r.reSubmitLog || [];
      r.reSubmitLog.push({ at: now, by: whoAmI() });
      r.updatedAt = now;
      saveState(); renderAll(); openDrawer(r.id, 'track');
      toast('已重新提交，单据回到「已提交」阶段');
    });
  }

  function onDrawerFiles(input) {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) return;
    if (!state.user && !isAdmin() && !isAuditor()) { toast('请先完成身份登记'); input.value = ''; return; }
    var files = Array.from(input.files || []); if (!files.length) return;
    var free = MAX_FILES - countMats(r);
    if (free <= 0) { toast('已达 ' + MAX_FILES + ' 份上限'); input.value = ''; return; }
    var use = files.slice(0, free);
    var round = nextRound(r), at = Date.now(), by = whoAmI();
    (async function () {
      if (!r.materials.other) r.materials.other = [];
      var added = 0;
      for (var i = 0; i < use.length; i++) {
        var file = use[i], buf = await file.arrayBuffer(), key = uid();
        await putFile(key, new Uint8Array(buf));
        var ext = guessExt(file.name) || 'bin';
        r.materials.other.push({
          name: file.name, ext: ext, size: buf.byteLength,
          type: /^(png|jpg|jpeg|gif|webp|bmp|avif)$/i.test(ext) ? 'image' : 'file',
          key: key, path: '', fileID: '',
          round: round, addedAt: at, addedBy: by
        });
        added++;
      }
      if (added) {
        r.supplementLog = r.supplementLog || [];
        r.supplementLog.push({ round: round, count: added, at: at, by: by });
      }
      r.updatedAt = Date.now();
      input.value = ''; saveState(); renderAll();
      openDrawer(r.id, currentTab === 'audit' ? 'audit' : 'track');
      toast('已补充 ' + added + ' 份（' + roundLabel(round) + '）');
    })().catch(function (e) { toast('读取文件失败：' + e.message); });
  }
  /* 删除单据中的任一份材料（原始或补充均可），同步释放文件本体并记录 */
  function delDrawerMat(k, i) {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) return;
    if (!state.user && !isAdmin() && !isAuditor()) { toast('请先完成身份登记'); return; }
    var arr = (r.materials && r.materials[k]) || [];
    var f = arr[i]; if (!f) return;
    confirmDialog('删除材料', '确认删除【' + esc(MATNAME[k] || k) + '】中的「' + esc(f.name || '材料') +
      '」？此操作不可恢复。', function () {
      if (f.key) delFile(f.key);
      arr.splice(i, 1);
      if (!arr.length) delete r.materials[k];
      r.deleteLog = r.deleteLog || [];
      r.deleteLog.push({ at: Date.now(), by: whoAmI(), key: k, name: f.name || '' });
      r.updatedAt = Date.now();
      saveState(); renderAll(); openDrawer(r.id, currentTab === 'audit' ? 'audit' : 'track');
      toast('材料已删除');
    });
  }

  /* ---------- 公告 ---------- */
  var annImages = [];   /* 公告编辑器临时附件（保存时写入公告对象） */
  function annImagesHtml(imgs, clickable) {
    if (!imgs || !imgs.length) return '';
    return '<div class="ann-imgs">' + imgs.map(function (im, i) {
      return '<div class="ann-img"' + (clickable ? ' data-act="annPreview"' : '') + ' data-key="' + esc(im.key) + '" data-name="' + esc(im.name || '') + '">' +
        '<img data-ann-thumb="' + esc(im.key) + '" alt="' + esc(im.name || '附件') + '" loading="lazy">' +
        (clickable ? '' : '<button class="ann-img-x" data-act="annImgDel" data-i="' + i + '" title="移除">×</button>') + '</div>';
    }).join('') + '</div>';
  }
  function loadAnnThumbs(imgs) {
    (imgs || []).forEach(function (im) {
      var boxes = document.querySelectorAll('[data-ann-thumb]');
      var box = null;
      for (var i = 0; i < boxes.length; i++) { if (boxes[i].getAttribute('data-ann-thumb') === im.key) { box = boxes[i]; break; } }
      if (!box) return;
      getFile(im.key).then(function (buf) {
        if (!buf) return;
        var url = URL.createObjectURL(new Blob([buf], { type: im.type || 'image/png' }));
        box.src = url;
      }).catch(function () { });
    });
  }
  function annEditor(id) {
    if (!isAdmin()) { toast('仅最高管理可发布 / 修改公告'); return; }
    var a = id ? state.announcements.find(function (x) { return x._id === id; }) : null;
    annImages = a && a.images ? a.images.slice() : [];
    $('modalTitle').textContent = a ? '编辑公告' : '发布公告';
    $('modalBody').innerHTML =
      '<div class="frow"><label class="req">标题</label><input class="fin" id="anTitle" maxlength="60" value="' + esc(a ? a.title : '') + '" placeholder="请输入公告标题"></div>' +
      '<div class="frow"><label>内容</label><textarea class="fin" id="anContent" maxlength="1000" placeholder="请输入公告内容（选填）">' + esc(a ? a.content : '') + '</textarea></div>' +
      '<div class="frow"><label>图片附件</label><div><label class="btn ghost sm file-btn">添加图片<input type="file" id="anImages" accept="image/*" multiple hidden></label>' +
      '<span class="hint"> 可多张，单张不超过 8 MB</span></div></div>' +
      '<div id="anImgPreview">' + annImagesHtml(annImages) + '</div>' +
      '<label class="chk" style="margin-top:10px"><input type="checkbox" id="anPinned" ' + (a && a.pinned ? 'checked' : '') + '> 置顶显示</label>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">取消</button>' +
      '<button class="btn primary" data-act="annSave" data-id="' + esc(id || '') + '">' + (a ? '保存' : '发布') + '</button>';
    openModal();
    loadAnnThumbs(annImages);
    var inp = $('anImages');
    if (inp) inp.addEventListener('change', function () {
      var files = Array.from(inp.files || []);
      var chain = Promise.resolve();
      files.forEach(function (f) {
        chain = chain.then(function () {
          if (f.size > 8 * 1024 * 1024) { toast('已跳过超大图片：' + f.name); return; }
          if (annImages.length >= 9) { toast('最多 9 张图片'); return; }
          return f.arrayBuffer().then(function (buf) {
            var key = 'an' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
            return putFile(key, new Uint8Array(buf)).then(function () {
              annImages.push({ key: key, name: f.name, size: f.size, type: f.type || 'image/png' });
            });
          });
        });
      });
      chain.then(function () {
        inp.value = '';
        var pv = $('anImgPreview'); if (pv) pv.innerHTML = annImagesHtml(annImages);
        loadAnnThumbs(annImages);
      }).catch(function (e) { toast('图片读取失败：' + e.message); });
    });
  }
  function annImgDel(i) {
    var im = annImages[i];
    if (im && im.key) delFile(im.key);
    annImages.splice(i, 1);
    var pv = $('anImgPreview'); if (pv) pv.innerHTML = annImagesHtml(annImages);
    loadAnnThumbs(annImages);
  }
  function annSave(id) {
    var title = ($('anTitle').value || '').trim();
    if (!title) { toast('请填写标题'); return; }
    var content = $('anContent').value || '', pinned = $('anPinned').checked, now = Date.now();
    if (id) {
      var a = state.announcements.find(function (x) { return x._id === id; });
      if (!a) { closeModal(); return; }
      a.title = title; a.content = content; a.pinned = pinned; a.images = annImages.slice(); a.updatedAt = now;
    } else {
      state.announcements.push({ _id: genId('A'), title: title, content: content, pinned: pinned, images: annImages.slice(), readBy: [], createdAt: now, updatedAt: now });
    }
    saveState(); closeModal(); renderAll(); toast(id ? '公告已保存' : '公告已发布');
  }
  function annDel(id) {
    if (!isAdmin()) { toast('仅最高管理可删除公告'); return; }
    var a = state.announcements.find(function (x) { return x._id === id; });
    confirmDialog('删除公告', '确认删除《' + (a ? a.title : '') + '》？此操作不可恢复。', function () {
      state.announcements = state.announcements.filter(function (x) { return x._id !== id; });
      saveState(); renderAll(); toast('已删除公告');
    });
  }
  function annReadAll() { state.lastRead = Date.now(); saveState(); renderAll(); toast('已全部标为已读'); }

  /* ---------- 一键导出 ZIP ---------- */
  function setProgress(p, text) { $('pgFill').style.width = p + '%'; $('pgText').textContent = text; }
  function showProgress(title) { $('pgTitle').textContent = title; setProgress(0, '准备中'); $('progress').hidden = false; }
  function hideProgress() { $('progress').hidden = true; }
  function bump() { pgDone++; setProgress(Math.min(96, Math.round(pgDone / pgTotal * 96)), '已处理 ' + pgDone + ' / ' + pgTotal + ' 个文件'); }
  function recordInfo(r) {
    var L = [];
    L.push('宸阳书院报销系统 · 单据信息');
    L.push('========================================');
    L.push('单据编号：' + r.id);
    L.push('报销事由：' + r.reason);
    L.push('报销类型：' + r.type);
    L.push('报销金额：' + fmtMoney(r.total));
    L.push('付款方式：' + (r.payMethod || '—'));
    L.push('提交人：' + (r.name || '—') + '  书院：' + (r.academy || '—') + '  部门：' + (r.dept || '—'));
    L.push('当前阶段：' + stageLabel(r));
    L.push('提交时间：' + fmtDate(r.createdAt));
    L.push('备注：' + (r.note || '—'));
    if (r.rejected) L.push('退回原因：' + (r.rejectReason || '未填写'));
    L.push('');
    L.push('流程时间线：');
    STAGES.forEach(function (s) {
      var t = (r.stageLog && r.stageLog[s.k]) ? fmtTime(r.stageLog[s.k]) : '—';
      L.push('  [' + ((!r.rejected && Number(r.stage) >= s.k) ? 'x' : ' ') + '] ' + s.name + '   ' + t);
    });
    L.push('');
    L.push('材料清单（共 ' + countMats(r) + ' 份）：');
    Object.keys(r.materials || {}).forEach(function (k) {
      (r.materials[k] || []).forEach(function (f, i) {
        L.push('  ' + (MATNAME[k] || k) + ' ' + (i + 1) + '：' + (f.name || '—') + '  [' + (f.ext || 'bin') + ']');
      });
    });
    L.push('');
    L.push('说明：本文件由网页版工作台生成。');
    return L.join('\n');
  }
  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function buildCsv(list) {
    var head = ['单据编号', '报销事由', '类型', '提交人', '书院', '部门', '金额(元)', '付款方式', '当前阶段', '是否退回', '退回原因', '材料数', '提交时间'];
    var rows = list.map(function (r) {
      return [r.id, r.reason, r.type, r.name, r.academy, r.dept, (Number(r.total) || 0).toFixed(2),
        r.payMethod, stageLabel(r), r.rejected ? '是' : '否', r.rejectReason || '', countMats(r), fmtDate(r.createdAt)];
    });
    return '\uFEFF' + [head].concat(rows).map(function (x) { return x.map(csvCell).join(','); }).join('\r\n');
  }
  function buildReadme(list, mode, failures, fileCount) {
    var L = [];
    L.push('宸阳书院报销系统 · 网页版一键导出说明');
    L.push('========================================');
    L.push('导出时间：' + new Date().toLocaleString('zh-CN'));
    L.push('导出模式：' + mode);
    L.push('单据数量：' + list.length + ' 条');
    L.push('文件数量：' + fileCount + ' 个');
    L.push('数据来源：本地文件仓库 + 共享服务材料本体（多端共享已启用时）');
    L.push('');
    L.push('目录与命名规则');
    L.push('  按材料板块分文件夹：发票/、策划案（附预算表）/、支付截图/ 等');
    L.push('  板块文件夹内为 序号-原文件名.扩展名，例如 01-发票 1.png');
    L.push('  单条导出：00-单据信息.txt + 各板块文件夹');
    L.push('  批量导出：每条单据一个子目录，子目录内再按板块分文件夹；根目录附 汇总.csv 与本说明');
    L.push('  扩展名按文件头自动校正，图片与 PDF 均为原始二进制，可直接打开，未做文本转码');
    L.push('  中文文件名使用 UTF-8 标志位，Windows / macOS 均可正常解压');
    L.push('');
    if (failures.length) {
      L.push('未能包含的文件（' + failures.length + ' 项）');
      failures.forEach(function (f) { L.push('  - ' + f); });
      L.push('  原因：该材料仅含云端 fileID 或外部路径，本机与共享服务均无文件本体。');
      L.push('  处理：在网页版详情页「添加本地材料」，或导入完整快照后再导出。');
    } else L.push('全部材料均已包含，无跳过项。');
    L.push('');
    L.push('注：ZIP 采用 STORE 方式（不压缩），以保证中文名兼容与打包速度。');
    return L.join('\n');
  }
  function collectEntries(rec, prefix, failures) {
    var base = prefix ? prefix + '/' : '';
    var out = [{ name: base + '00-单据信息.txt', buffer: textBuffer(recordInfo(rec)) }];
    var keys = Object.keys(rec.materials || {});
    return keys.reduce(function (chain, k) {
      return chain.then(function () {
        // 每个材料板块一个子文件夹，文件夹名即板块中文名
        var folder = sanitize(MATNAME[k] || k) || '材料';
        var list = rec.materials[k] || [];
        if (!list.length) return;
        // 显式目录条目：保证各解压工具都能正确显示中文文件夹名
        out.push({ name: base + folder + '/', buffer: new Uint8Array(0) });
        var idx = 0;
        return list.reduce(function (ch, f) {
          return ch.then(function () {
            idx++;
            return fileBuffer(f).then(function (buf) {
              if (!buf || (buf.byteLength || buf.length || 0) === 0) {
                failures.push(rec.id + ' / ' + (MATNAME[k] || k) + ' / ' + (f.name || '文件') + '（未找到文件本体）');
                bump(); return;
              }
              // 扩展名以文件头为准：PNG 就写 .png，PDF 就写 .pdf，避免被误标成文本
              var t = fileType(f, buf);
              var raw = sanitize(f.name || MATNAME[k] || '材料');
              raw = raw.replace(/\.(png|jpe?g|gif|webp|bmp|pdf|txt|csv|docx?|xlsx?|pptx?|zip|bin)$/i, '') || '材料';
              var nm = folder + '/' + pad(idx) + '-' + raw + '.' + t.ext;
              out.push({ name: base + nm, buffer: buf });
              bump();
              if (pgDone % 2 === 0) return sleep0();
            });
          });
        }, Promise.resolve());
      });
    }, Promise.resolve()).then(function () { return out; });
  }
  /* 导出当前列表的明细 CSV（UTF-8 BOM，Excel 直接打开不乱码） */
  function exportCsv() {
    var list = currentExportList();
    if (!list.length) { toast('当前结果为空，无明细可导出'); return; }
    download(textBuffer(buildCsv(list)), '报销明细-' + dateStr() + '.csv', 'text/csv;charset=utf-8');
    toast('已导出 ' + list.length + ' 条单据明细 CSV');
  }
  /* ---------- 操作日志导出 CSV ----------
   * 把 auditEventsOf 聚合的七类事件按时间范围导出，用于审计对账与工作交接。
   * 范围可选「当前审核筛选结果 / 全部单据」，时间可选「全部 / 近 30 天 / 自定义起止」。 */
  function dateInputStr(d) {
    var y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }
  /* 单条单据的操作记录导出（详情抽屉内按钮） */
  function exportOneAuditCsv() {
    var r = state.records.find(function (x) { return x.id === currentId; });
    if (!r) { toast('请先打开一条单据'); return; }
    var head = ['单据编号', '报销事由', '提交人', '部门', '事件时间', '事件类型', '事件内容', '操作人'];
    var kindName = { submit: '提交', stage: '阶段推进', reject: '退回', withdraw: '撤回', resubmit: '重新提交', supplement: '补充材料', delete: '删除材料' };
    var rows = auditEventsOf(r).map(function (ev) {
      return [r.id, r.reason, r.name, r.dept || '', fmtTime(ev.at), kindName[ev.kind] || ev.kind, ev.text, ev.by];
    });
    if (!rows.length) { toast('该单据暂无操作记录'); return; }
    var csv = '\uFEFF' + [head].concat(rows).map(function (x) { return x.map(csvCell).join(','); }).join('\r\n');
    download(textBuffer(csv), '操作记录-' + r.id + '.csv', 'text/csv;charset=utf-8');
    toast('已导出该单据的 ' + rows.length + ' 条操作记录');
  }
  function exportAuditCsvOpen() {
    if (!isAuditor()) { toast('请先解锁审核身份'); return; }
    var now = new Date(), ago = new Date(Date.now() - 30 * 86400000);
    var cnt = auditFiltered().length;
    $('modalTitle').textContent = '导出操作记录 CSV';
    $('modalBody').innerHTML = '<p class="hint">导出所选单据的全部操作事件（提交 / 推进 / 退回 / 撤回 / 重提 / 补充 / 删除），按时间倒序，UTF-8 BOM，Excel 可直接打开。</p>' +
      '<div class="frow"><label>导出范围</label><select class="fin" id="oaScope">' +
      '<option value="filtered">当前审核筛选结果（' + cnt + ' 条）</option><option value="all">全部单据（' + state.records.length + ' 条）</option></select></div>' +
      '<div class="frow"><label>时间范围</label><select class="fin" id="oaRange">' +
      '<option value="all">全部时间</option><option value="30">近 30 天</option><option value="custom">自定义起止</option></select></div>' +
      '<div class="frow" id="oaCustomRow" hidden><label>起止日期</label><div style="display:flex;gap:8px;align-items:center">' +
      '<input type="date" class="fin" id="oaFrom" value="' + dateInputStr(ago) + '">' +
      '<span class="hint">至</span><input type="date" class="fin" id="oaTo" value="' + dateInputStr(now) + '"></div></div>';
    $('modalFoot').innerHTML = '<button class="btn ghost" data-act="modalClose">取消</button>' +
      '<button class="btn primary" data-act="exportAuditCsvConfirm">导出 CSV</button>';
    var sel = $('oaRange');
    if (sel) sel.addEventListener('change', function () {
      var row = $('oaCustomRow'); if (row) row.hidden = sel.value !== 'custom';
    });
    openModal();
  }
  function exportAuditCsvConfirm() {
    var scope = (($('oaScope') || {}).value) || 'filtered';
    var range = (($('oaRange') || {}).value) || 'all';
    var from = 0, to = 9007199254740991;
    if (range === '30') from = Date.now() - 30 * 86400000;
    else if (range === 'custom') {
      var f = ($('oaFrom') || {}).value, t = ($('oaTo') || {}).value;
      if (f) from = new Date(f + 'T00:00:00').getTime();
      if (t) to = new Date(t + 'T23:59:59').getTime();
      if (from > to) { toast('起始日期不能晚于结束日期'); return; }
    }
    var list = scope === 'all' ? state.records.slice() : auditFiltered();
    var head = ['单据编号', '报销事由', '提交人', '部门', '事件时间', '事件类型', '事件内容', '操作人'];
    var kindName = { submit: '提交', stage: '阶段推进', reject: '退回', withdraw: '撤回', resubmit: '重新提交', supplement: '补充材料', delete: '删除材料' };
    var rows = [];
    list.forEach(function (r) {
      auditEventsOf(r).forEach(function (ev) {
        if (ev.at < from || ev.at > to) return;
        rows.push({ at: ev.at, cells: [r.id, r.reason, r.name, r.dept || '', fmtTime(ev.at), kindName[ev.kind] || ev.kind, ev.text, ev.by] });
      });
    });
    rows.sort(function (a, b) { return b.at - a.at; });
    if (!rows.length) { toast('所选范围内没有操作记录'); return; }
    var csv = '\uFEFF' + [head].concat(rows.map(function (x) { return x.cells; }))
      .map(function (x) { return x.map(csvCell).join(','); }).join('\r\n');
    closeModal();
    download(textBuffer(csv), '操作记录-' + dateStr() + '.csv', 'text/csv;charset=utf-8');
    toast('已导出 ' + rows.length + ' 条操作记录');
  }
  /* 从历史单据复制新建：带入常用字段，附件不复制（避免文件本体被误关联） */
  function copyRec(id) {
    var r = state.records.find(function (x) { return x.id === id; });
    if (!r) { toast('单据不存在'); return; }
    resetForm();
    $('fReason').value = r.reason || '';
    $('fTotal').value = r.total ? String(r.total) : '';
    $('fTotalFmt').textContent = fmtMoney($('fTotal').value);
    $('fNote').value = r.note || '';
    $('fClothing').checked = !!r.clothing;
    var tv = $('fType');
    if (tv && Array.prototype.some.call(tv.options, function (o) { return o.value === r.type; })) tv.value = r.type;
    var pv = $('fPay');
    if (pv && r.payMethod && Array.prototype.some.call(pv.options, function (o) { return o.value === r.payMethod; })) pv.value = r.payMethod;
    renderFormMats();
    switchTab('submit');
    toast('已带入原单据字段，请核对后补充材料并提交（附件不会复制）');
  }
  function exportRecords(list) {
    if (!list.length) { toast('请先选择要导出的单据'); return; }
    var batch = list.length > 1;
    showProgress(batch ? '正在批量打包…' : '正在打包单据…');
    pgDone = 0;
    pgTotal = Math.max(1, list.reduce(function (n, r) { return n + countMats(r) + 1; }, 0));
    var failures = [], entries = [];
    (async function () {
      for (var i = 0; i < list.length; i++) {
        var r = list[i];
        var prefix = batch ? (pad(i + 1) + '-' + sanitize(r.reason || '单据') + '-' + sanitize(r.id)) : '';
        setProgress(Math.min(96, Math.round(pgDone / pgTotal * 96)), '正在处理第 ' + (i + 1) + ' / ' + list.length + ' 条单据');
        entries = entries.concat(await collectEntries(r, prefix, failures));
      }
      if (batch) entries.push({ name: '汇总.csv', buffer: textBuffer(buildCsv(list)) });
      setProgress(98, '正在生成 ZIP…');
      await sleep0();
      var realCount = function () {
        return entries.filter(function (e) { return !/\/$/.test(e.name); }).length;
      };
      entries.push({ name: '导出说明.txt', buffer: textBuffer(buildReadme(list, batch ? '批量导出' : '单条导出', failures, realCount() + 1)) });
      var bytes = buildZip(entries);
      var fn = batch ? ('报销材料-批量-' + dateStr() + '.zip')
        : ('报销材料-' + sanitize(list[0].reason || '单据') + '-' + sanitize(list[0].id) + '.zip');
      setProgress(100, '打包完成，正在下载');
      download(bytes, fn);
      toast('已导出 ' + list.length + ' 条单据 / ' + realCount() + ' 个文件' +
        (failures.length ? ('，' + failures.length + ' 项跳过（见导出说明）') : ''));
    })().catch(function (e) {
      toast('导出失败：' + (e && e.message ? e.message : '未知错误'));
    }).then(function () { setTimeout(hideProgress, 450); });
  }

  /* ---------- 数据管理：JSON / 完整快照 ---------- */
  function normalizeRecord(x) {
    if (!x || typeof x !== 'object') return null;
    var mats = {};
    Object.keys(x.materials || {}).forEach(function (k) {
      mats[k] = (Array.isArray(x.materials[k]) ? x.materials[k] : []).map(function (f) {
        return {
          type: (f && f.type) || 'file',
          name: (f && f.name) || MATNAME[k] || k,
          ext: (f && f.ext && f.ext !== 'IMG') ? String(f.ext).toLowerCase() : guessExt((f && (f.path || f.name)) || ''),
          size: (f && Number(f.size)) || 0,
          key: (f && f.key) || '', path: (f && f.path) || '', fileID: (f && f.fileID) || '',
          round: Math.max(1, Number(f && f.round) || 1),
          addedAt: Number(f && f.addedAt) || 0, addedBy: (f && f.addedBy) || ''
        };
      });
    });
    return {
      id: String(x.id || genId('R')), userId: x.userId || '', name: x.name || x.userId || '—', sid: x.sid || '',
      academy: x.academy || '', dept: x.dept || '', phone: x.phone || '',
      reason: x.reason || '（未填写事由）', type: x.type || '其他', payMethod: x.payMethod || '',
      clothing: !!x.clothing, total: Number(x.total) || 0, note: x.note || '',
      materials: mats, stage: Math.min(4, Math.max(0, Number(x.stage) || 0)),
      rejected: !!x.rejected, rejectReason: x.rejectReason || '', rejectAt: Number(x.rejectAt) || 0,
      rejectBy: x.rejectBy || '', rejectLog: Array.isArray(x.rejectLog) ? x.rejectLog : [],
      stageLog: x.stageLog || { 0: x.createdAt || Date.now() },
      withdrawn: !!x.withdrawn,
      withdrawLog: Array.isArray(x.withdrawLog) ? x.withdrawLog : [],
      supplementLog: Array.isArray(x.supplementLog) ? x.supplementLog : [],
      reSubmitLog: Array.isArray(x.reSubmitLog) ? x.reSubmitLog : [],
      deleteLog: Array.isArray(x.deleteLog) ? x.deleteLog : [],
      createdAt: Number(x.createdAt) || Date.now(), updatedAt: Number(x.updatedAt) || Date.now()
    };
  }
  function exportJSON() {
    var data = {
      version: 2, app: '宸阳书院报销系统-网页版', exportedAt: Date.now(),
      records: state.records.map(cleanRec), announcements: state.announcements
    };
    download(textBuffer(JSON.stringify(data, null, 2)), '报销数据-' + dateStr() + '.json', 'application/json');
    toast('已导出 JSON 备份（元数据，不含文件本体）');
  }
  function importJSON(file) {
    file.text().then(function (txt) {
      var data = JSON.parse(txt);
      var arr = Array.isArray(data) ? data : (data.records || []);
      if (!Array.isArray(arr)) throw new Error('JSON 顶层应为数组或含 records 字段的对象');
      var next = arr.map(normalizeRecord).filter(Boolean);
      if (!next.length) throw new Error('未解析到有效记录');
      confirmDialog('导入 JSON', '将用 ' + next.length + ' 条记录覆盖当前数据（不含文件本体，材料需另行添加）。', function () {
        state.records = next;
        if (Array.isArray(data.announcements)) state.announcements = data.announcements;
        selected.clear(); saveState(); renderAll();
        toast('已导入 ' + next.length + ' 条记录');
      });
    }).catch(function (e) { toast('导入失败：' + (e && e.message ? e.message : '格式错误')); });
  }
  function exportSnapshot() {
    showProgress('正在生成完整快照…');
    var entries = [], snapRecords = [], seq = 0;
    (async function () {
      for (var i = 0; i < state.records.length; i++) {
        var r = state.records[i], m = {};
        setProgress(Math.round(i / Math.max(1, state.records.length) * 90), '正在收集第 ' + (i + 1) + ' / ' + state.records.length + ' 条单据的材料');
        var keys = Object.keys(r.materials || {});
        for (var j = 0; j < keys.length; j++) {
          var k = keys[j]; m[k] = [];
          for (var n = 0; n < (r.materials[k] || []).length; n++) {
            var f = r.materials[k][n];
            var meta = { name: f.name, ext: f.ext, size: f.size, type: f.type, path: f.path || '', fileID: f.fileID || '', file: '' };
            var buf = await fileBuffer(f);
            if (buf) {
              var ext = (f.ext && f.ext !== 'IMG') ? String(f.ext).toLowerCase() : guessExt(f.path || f.name || '');
              var p = '材料/' + sanitize(r.id) + '/' + sanitize(k) + '/' + pad(++seq) + '.' + ext;
              entries.push({ name: p, buffer: buf });
              meta.file = p;
            }
            m[k].push(meta);
          }
        }
        snapRecords.push(Object.assign({}, cleanRec(r), { materials: m }));
      }
      var payload = {
        version: 2, app: '宸阳书院报销系统-网页版', exportedAt: Date.now(),
        records: snapRecords, announcements: state.announcements, lastRead: state.lastRead
      };
      entries.unshift({ name: 'records.json', buffer: textBuffer(JSON.stringify(payload, null, 2)) });
      entries.push({
        name: '说明.txt', buffer: textBuffer(
          '宸阳书院报销系统 · 完整数据快照\n' +
          '========================================\n' +
          '导出时间：' + new Date().toLocaleString('zh-CN') + '\n' +
          '单据：' + state.records.length + ' 条 / 公告：' + state.announcements.length + ' 条 / 材料：' + seq + ' 份\n\n' +
          'records.json 为记录与公告元数据；材料/ 目录存放全部文件本体。\n' +
          '在另一台设备打开网页版，进入「数据管理 → 导入完整快照」选择本 ZIP 即可完整恢复。\n' +
          'ZIP 采用 STORE 方式，中文文件名使用 UTF-8 标志位。\n'
        )
      });
      setProgress(96, '正在生成 ZIP…');
      await sleep0();
      var bytes = buildZip(entries);
      setProgress(100, '快照生成完成，正在下载');
      download(bytes, '报销数据快照-' + dateStr() + '.zip');
      toast('已导出完整快照：' + state.records.length + ' 条单据 / ' + seq + ' 份材料');
    })().catch(function (e) {
      toast('快照导出失败：' + (e && e.message ? e.message : '未知错误'));
    }).then(function () { setTimeout(hideProgress, 450); });
  }
  function importSnapshot(file) {
    file.arrayBuffer().then(function (ab) {
      var entries = unzipStore(new Uint8Array(ab));
      var rf = entries.find(function (e) { return e.name === 'records.json'; });
      if (!rf) throw new Error('快照缺少 records.json');
      var data = JSON.parse(utf8Decode(rf.data));
      var arr = Array.isArray(data.records) ? data.records : [];
      var byName = {};
      entries.forEach(function (e) { byName[e.name] = e.data; });
      confirmDialog('导入完整快照', '将用快照中的 ' + arr.length + ' 条单据、' +
        ((data.announcements || []).length) + ' 条公告及全部材料覆盖当前数据。', function () {
        (async function () {
          showProgress('正在恢复材料…');
          var next = [];
          for (var i = 0; i < arr.length; i++) {
            var rec = normalizeRecord(arr[i]);
            if (!rec) continue;
            var keys = Object.keys(rec.materials || {});
            for (var j = 0; j < keys.length; j++) {
              var k = keys[j], src = (arr[i].materials && arr[i].materials[k]) || [];
              for (var n = 0; n < rec.materials[k].length; n++) {
                var f = rec.materials[k][n], p = src[n] && src[n].file;
                if (p && byName[p]) {
                  var key = uid();
                  await putFile(key, byName[p]);
                  f.key = key; f.size = byName[p].length;
                }
              }
            }
            next.push(rec);
            setProgress(Math.round((i + 1) / Math.max(1, arr.length) * 96), '已恢复 ' + (i + 1) + ' / ' + arr.length + ' 条');
          }
          state.records = next;
          state.announcements = Array.isArray(data.announcements) ? data.announcements : [];
          state.lastRead = Number(data.lastRead) || 0;
          selected.clear(); currentId = null;
          saveState(); renderAll(); hideProgress();
          toast('已恢复 ' + next.length + ' 条单据及其材料');
        })().catch(function (e) { hideProgress(); toast('导入失败：' + e.message); });
      });
    }).catch(function (e) { toast('导入失败：' + (e && e.message ? e.message : '文件无法解析')); });
  }
  function cleanupExpired() {
    var expired = state.records.filter(function (r) { return r.stage >= 4 && (r.updatedAt || 0) < Date.now() - EXPIRE_MS; });
    if (!expired.length) { toast('无过期记录（已完成且 30 天未变动）'); return; }
    confirmDialog('清理过期记录', '将删除 ' + expired.length + ' 条已完成且超过 30 天未变动的记录及其材料。', function () {
      Promise.all(expired.map(releaseRecordFiles)).then(function () {
        var ids = {}; expired.forEach(function (r) { ids[r.id] = 1; });
        state.records = state.records.filter(function (r) { return !ids[r.id]; });
        expired.forEach(function (r) { selected.delete(r.id); });
        saveState(); renderAll(); toast('已清理 ' + expired.length + ' 条过期记录');
      });
    });
  }
  function clearAll() {
    confirmDialog('清空全部', '将删除所有单据、公告与材料，不可恢复！', function () {
      Promise.all(state.records.map(releaseRecordFiles)).then(function () {
        state.records = []; state.announcements = []; selected.clear(); currentId = null;
        saveState(); renderAll(); toast('已清空全部数据');
      });
    });
  }

  /* ---------- 在线共享（本站 /api/state，自动多端同步） ----------
   * 探测到后端才启用；file:// 或纯静态托管自动降级为纯本地，原功能不受影响。
   * 服务端为唯一数据源：写操作后防抖推送，6 秒轮询 rev；服务端按 id + updatedAt
   * 做记录级合并并返回全量，客户端以返回值覆盖本机，保证各端最终一致。 */
  var online = {
    enabled: false, applying: false, pushing: false,
    pushTimer: null, pollTimer: null, retryTimer: null, failCount: 0, rev: 0, lastOk: 0,
    localVersion: 0, opId: '', opSeq: 0
  };

  function apiFetch(p, opt) {
    opt = opt || {};
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var ms = Number(opt.timeoutMs) || 20000;      // 默认 20 秒超时，避免请求悬挂导致同步卡死
    var timer = ctl ? setTimeout(function () { try { ctl.abort(); } catch (e) { } }, ms) : null;
    var init = Object.assign({ cache: 'no-store' }, opt);
    delete init.timeoutMs;
    if (ctl) init.signal = ctl.signal;
    function stop() { if (timer) { clearTimeout(timer); timer = null; } }
    return fetch(p, init).then(function (res) {
      return res.text().then(function (txt) {
        var j = {};
        try { j = JSON.parse(txt || '{}'); } catch (e) { j = {}; }
        if (!res.ok) {
          var httpErr = new Error((j && j.msg) || ('HTTP ' + res.status));
          httpErr.status = res.status; httpErr.payload = j;
          throw httpErr;
        }
        if (j && j.ok === false) throw new Error(j.msg || '服务端拒绝请求');
        return j;
      });
    }).then(function (j) { stop(); return j; }, function (e) {
      stop();
      if (e && e.name === 'AbortError') throw new Error('请求超时（网络较慢）');
      throw e;
    });
  }
  function apiPost(body, opId) {
    var headers = { 'Content-Type': 'application/json' };
    if (opId) headers['Idempotency-Key'] = opId;
    return apiFetch('./api/state', {
      method: 'POST', headers: headers, body: JSON.stringify(body)
    });
  }
  function setOnlineStatus(t) {
    try { if ($('syncStatus')) $('syncStatus').textContent = t; } catch (e) { }
    /* 同步状态实时反映到设置页角标；文字含"同步/已连接/已互通"视为正常，含"失败/中断"视为异常 */
    try {
      var chip = $('syncChipInline');
      if (chip) {
        var bad = /失败|中断|重试/.test(t);
        chip.className = 'sync-chip ' + (bad ? 'warn' : (online.enabled ? 'ok' : 'local'));
        chip.textContent = bad ? '● 同步异常' : (online.enabled ? '● 多端同步已启用' : '○ 本机模式');
      }
    } catch (e) { }
  }
  /* 本机元数据占用估算：localStorage 已用字节 / 常见 5MB 配额，附容量告警 */
  function storageCapacityLine() {
    var used = 0;
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(localStorage, k)) used += (k.length + String(localStorage.getItem(k) || '').length) * 2;
      });
    } catch (e) { }
    var quota = 5 * 1024 * 1024, pct = Math.min(100, Math.round(used / quota * 100));
    var cls = pct >= 80 ? 'warn' : (pct >= 50 ? 'mid' : 'ok');
    var tip = pct >= 80 ? ' · 接近上限，建议清理旧单据或导出备份' : '';
    return '<span class="sync-chip ' + cls + '">本机存储 ' + (used / 1024).toFixed(0) + ' KB / 约 5 MB（' + pct + '%）' + tip + '</span>';
  }
  function userBusy() {
    var el = document.activeElement;
    return !!composing || !!(el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  }
  /* 远端记录带回的 key 在原设备生成；优先还原本机已有的 key，避免重复下载。
   * 本机没有该 key 时，getFile 会按 key 向 /api/file 取回其它设备上传的原始文件。 */
  function preserveLocalKeys(remote) {
    var map = {};
    state.records.forEach(function (r) {
      if (!r || !r.id) return;
      var m = {};
      Object.keys(r.materials || {}).forEach(function (k) {
        (r.materials[k] || []).forEach(function (f, i) { m[k + ':' + i + ':' + ((f && f.name) || '')] = (f && f.key) || ''; });
      });
      map[r.id] = m;
    });
    remote.forEach(function (r) {
      var m = map[r.id] || {};
      Object.keys(r.materials || {}).forEach(function (k) {
        (r.materials[k] || []).forEach(function (f, i) {
          var key = m[k + ':' + i + ':' + (f.name || '')];
          if (key) f.key = key;
        });
      });
    });
  }
  function applyRemote(j) {
    if (!j || j.ok === false) return;
    online.applying = true;
    try {
      online.rev = Number(j.rev) || 0;
      var next = (Array.isArray(j.records) ? j.records : []).map(normalizeRecord)
        .filter(function (r) { return r && !isDemoRec(r); });
      preserveLocalKeys(next);
      state.records = next;
      if (Array.isArray(j.announcements)) {
        state.announcements = j.announcements.filter(function (a) { return !isDemoAnn(a); });
      }
      if (j.tombs && typeof j.tombs === 'object') state.tombs = j.tombs;
      selected.clear();
      saveState();
      renderAll();
    } finally { online.applying = false; }
  }
  /* 冲突 / 推送途中又有本机改动：以服务端结果为底，把本机更新或尚未上传的记录叠回去。
   * 记录级比较 updatedAt；墓碑优先删除旧记录，避免旧数据复活，也不会丢掉离线期间的修改。 */
  function mergeRemoteKeepLocal(j) {
    var remoteRecs = (Array.isArray(j.records) ? j.records : []).map(normalizeRecord);
    var mete = Object.assign({}, state.tombs || {});
    Object.keys(j.tombs || {}).forEach(function (k) { mete[k] = Math.max(Number(mete[k]) || 0, Number(j.tombs[k]) || 0); });
    var map = Object.create(null), i;
    remoteRecs.forEach(function (r) { if (r && r.id) map[r.id] = r; });
    state.records.forEach(function (r) {
      if (!r || !r.id) return;
      var cur = map[r.id];
      if (!cur || Number(r.updatedAt || r.createdAt || 0) >= Number(cur.updatedAt || cur.createdAt || 0)) map[r.id] = r;
    });
    var merged = Object.keys(map).map(function (k) { return map[k]; }).filter(function (r) {
      return (Number(mete[r.id]) || 0) < Number(r.updatedAt || r.createdAt || 0);
    });
    var annMap = Object.create(null);
    (Array.isArray(j.announcements) ? j.announcements : []).forEach(function (a) { if (a && a._id) annMap[a._id] = a; });
    state.announcements.forEach(function (a) {
      if (!a || !a._id) return;
      var cur = annMap[a._id];
      if (!cur || Number(a.updatedAt || a.createdAt || 0) >= Number(cur.updatedAt || cur.createdAt || 0)) annMap[a._id] = a;
    });
    online.applying = true;
    try {
      online.rev = Number(j.rev) || 0;
      state.records = merged;
      state.announcements = Object.keys(annMap).map(function (k) { return annMap[k]; }).filter(function (a) {
        return (Number(mete[a._id]) || 0) < Number(a.updatedAt || a.createdAt || 0);
      });
      state.tombs = mete;
      saveState(); renderAll();
    } finally { online.applying = false; }
  }
  function scheduleOnlinePush() {
    if (!online.enabled || online.applying) return;
    clearTimeout(online.pushTimer);
    online.pushTimer = setTimeout(onlinePush, 900);
  }
  function onlinePush() {
    if (!online.enabled || online.applying) return;
    if (online.pushing) return;
    clearTimeout(online.retryTimer);
    online.pushing = true;
    if (!online.opId) {
      online.opSeq = (online.opSeq || 0) + 1;
      online.opId = 'op-' + Date.now().toString(36) + '-' + online.opSeq + '-' + Math.random().toString(36).slice(2, 10);
    }
    var sentVersion = online.localVersion || 0, opId = online.opId;
    return apiPost({
      baseRev: online.rev,
      records: state.records.map(cleanRec),
      announcements: state.announcements,
      tombs: state.tombs || {}
    }, opId).then(function (j) {
      online.pushing = false;
      online.opId = '';
      online.failCount = 0;
      online.lastOk = Date.now();
      if ((online.localVersion || 0) !== sentVersion) {
        mergeRemoteKeepLocal(j);
        clearTimeout(online.pushTimer);
        online.pushTimer = setTimeout(onlinePush, 350);
      } else applyRemote(j);
      setOnlineStatus('在线共享 ✓ 已同步（' + new Date().toLocaleTimeString('zh-CN') + '）· 所有打开此链接的设备共用同一份数据');
    }).catch(function (e) {
      online.pushing = false;
      if (e && e.status === 409 && e.payload && Array.isArray(e.payload.records)) {
        online.opId = '';                         // 合并后是新的写入，换新幂等键
        online.failCount = 0;
        mergeRemoteKeepLocal(e.payload);
        setOnlineStatus('检测到其他设备的更新，正在合并本机改动并重试…');
        clearTimeout(online.pushTimer);
        online.pushTimer = setTimeout(onlinePush, 350);
        return;
      }
      online.failCount = (online.failCount || 0) + 1;
      /* 失败自动重试：间隔 3s、6s、12s…最长 30s，避免网络抖动时把改动留在本机不传 */
      var wait = Math.min(30000, 3000 * Math.pow(2, Math.min(4, online.failCount - 1)));
      clearTimeout(online.retryTimer);
      online.retryTimer = setTimeout(function () { if (online.enabled && !online.pushing) onlinePush(); }, wait); // 同一 opId 重试：服务端已落盘则直接回放结果
      setOnlineStatus('同步失败：' + e.message + '（数据已存本机，' + Math.round(wait / 1000) + ' 秒后自动重试）');
    });
  }
  function onlinePoll() {
    if (!online.enabled || online.applying || online.pushing || userBusy()) return;
    if (document.hidden) return;                  // 页面在后台时暂停轮询，切回前台会立即补拉一次
    apiFetch('./api/state?rev=' + encodeURIComponent(online.rev)).then(function (j) {
      if (j && j.unchanged) { online.lastOk = Date.now(); return; }
      if (j && Number(j.rev) !== online.rev) applyRemote(j);
      online.lastOk = Date.now();
    }).catch(function () { setOnlineStatus('连接中断，正在重试；本地功能不受影响'); });
  }
  function initOnlineShare() {
    if (!/^https?:$/.test(location.protocol)) return;   // 本地双击打开 → 保持纯本地
    apiFetch('./api/ping').then(function (j) {
      if (!j || j.ok !== true || j.mode !== 'shared') return;
      online.enabled = true;
      setOnlineStatus('在线共享：正在连接…');
      // 无论云端是否为空，首次都走一次「合并式上传」：服务端按 id + updatedAt 逐条合并，
      // 既不会让各设备各自的演示数据重复叠加，也不会抹掉本机独有的历史数据。
      return onlinePush().then(function () {
        setOnlineStatus('在线共享 ✓ 多端数据已互通（' + new Date().toLocaleTimeString('zh-CN') + '）');
        shareExistingFiles();   // 非阻塞：补传本机材料本体，让其它设备也能预览与导出真实图片
        if (currentTab === 'room') { roomList(); roomStartPoll(); }
        clearInterval(online.pollTimer);
        online.pollTimer = setInterval(onlinePoll, 6000);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) onlinePoll(); });
        window.addEventListener('online', function () { onlinePoll(); if (online.failCount) onlinePush(); });
        toast('已连接多端共享：单据与公告将在各设备间自动同步');
      });
    }).catch(function () {
      // 纯静态托管（无 /api 后端）：安静降级为纯本地模式，不打扰用户
    });
  }

  /* ---------- 背景音乐（全部用户可用 / 默认关闭 / 可添加自己的 MP3） ----------
   * 曲目 = 原来的内置默认曲《孤星 Lone Trail》+ 用户在本机添加的 MP3。自备曲目以 Blob 存 IndexedDB，
   * 用 Object URL 播放，不上传、不进入 state、不参与导出与多端同步。
   * 每次打开页面都是关闭状态，必须点「♪ 背景音乐」或曲目才播放；不自动续播。 */
  var K_BGM = 'cy_web_v2_bgm';
  var BGM_DB = 'cy_web_music', BGM_STORE = 'tracks';
  var bgm = null, bgmOn = false, bgmVol = 0.35, bgmSrcId = '';
  var bgmTracks = [], bgmCurId = 'site', bgmUrls = {};
  function bgmPref() {
    try {
      var p = JSON.parse(localStorage.getItem(K_BGM) || 'null');
      return p && typeof p === 'object' ? p : {};
    } catch (e) { return {}; }
  }
  function bgmSave() {
    try { localStorage.setItem(K_BGM, JSON.stringify({ vol: bgmVol, cur: bgmCurId })); } catch (e) { }
  }
  function bgmEnsure() {
    if (bgm) return bgm;
    if (typeof window === 'undefined' || !window.Audio) return null;
    try {
      bgm = new window.Audio();
      bgm.loop = true; bgm.preload = 'none'; bgm.volume = bgmVol;
    } catch (e) { bgm = null; }
    return bgm;
  }
  function bgmCurTrack() {
    for (var i = 0; i < bgmTracks.length; i++) if (bgmTracks[i].id === bgmCurId) return bgmTracks[i];
    return bgmTracks[0] || null;
  }
  function bgmSetSrc() {
    var a = bgmEnsure(), t = bgmCurTrack();
    if (!a || !t || !t.url) return false;
    if (bgmSrcId !== t.id) {
      try { a.pause(); } catch (e) { }
      a.src = t.url; bgmSrcId = t.id; bgmOn = false;
    }
    a.volume = bgmVol;
    return true;
  }
  function bgmRenderChrome() {
    var b = $('bgmBtn');
    if (b) {
      b.hidden = false;
      b.textContent = bgmOn ? '♪ 暂停音乐' : '♪ 背景音乐';
      if (b.classList && b.classList.toggle) b.classList.toggle('primary', bgmOn);
    }
    var c = $('bgmSettingCard'); if (c) c.hidden = false;
    var s = $('bgmVol'), sv = $('bgmVolVal');
    if (s) s.value = String(Math.round(bgmVol * 100));
    if (sv) sv.textContent = Math.round(bgmVol * 100) + '%';
  }
  function bgmRender() {
    bgmRenderChrome();
    var list = $('bgmList');
    if (!list) return;
    list.innerHTML = bgmTracks.map(function (t) {
      var cur = t.id === bgmCurId;
      return '<div class="row" style="gap:6px;margin:6px 0;flex-wrap:wrap">' +
        '<button class="btn ' + (cur ? 'primary' : 'ghost') + ' sm" data-act="bgmPick" data-id="' + esc(t.id) + '">' +
        (cur ? '▶ ' : '♪ ') + esc(t.name) + '</button>' +
        (t.builtin ? '<span class="tag s2">内置</span>' :
          '<button class="btn ghost sm" data-act="bgmDel" data-id="' + esc(t.id) + '">删除</button>') +
        '</div>';
    }).join('') || '<div style="font-size:13px;color:var(--text2)">暂无曲目</div>';
  }
  /* 入口对所有角色常显；renderGlobal 每次只刷新按钮与音量，不重建曲目列表 */
  function applyBgmVisibility() { bgmRenderChrome(); }
  function bgmStart(silent) {
    if (!bgmSetSrc()) { if (!silent) toast('没有可播放的音乐'); return Promise.resolve(false); }
    var a = bgmEnsure();
    return a.play().then(function () {
      bgmOn = true; bgmRenderChrome(); return true;
    }).catch(function () {
      if (!silent) toast('浏览器拦截了播放，请再点一次'); return false;
    });
  }
  function bgmPause() {
    var a = bgmEnsure(); if (a) { try { a.pause(); } catch (e) { } }
    bgmOn = false; bgmRenderChrome();
  }
  function toggleBgm() {
    if (bgmOn) { bgmPause(); toast('背景音乐已暂停'); }
    else bgmStart(false).then(function (ok) { if (ok) toast('背景音乐已开启'); });
  }
  function bgmSetVolume(v) {
    var n = Number(v);
    bgmVol = isNaN(n) ? 0 : Math.min(1, Math.max(0, n / 100));
    var a = bgmEnsure(); if (a) a.volume = bgmVol;
    bgmSave(); bgmRenderChrome();
  }
  function bgmPick(id) {
    var t = null;
    bgmTracks.forEach(function (x) { if (x.id === id) t = x; });
    if (!t) return;
    bgmCurId = id; bgmSave();
    if (bgmSrcId !== id) {
      var a = bgmEnsure();
      if (a) { try { a.pause(); } catch (e) { } a.src = t.url; bgmSrcId = id; a.volume = bgmVol; }
      bgmOn = false;
    }
    bgmRender();
    bgmStart(false).then(function (ok) { if (ok) toast('正在播放：' + t.name); });
  }
  /* 自备 MP3：Blob 存 IndexedDB（容量远大于 localStorage），只在本机 */
  function bgmDb() {
    return new Promise(function (resolve) {
      try {
        if (!window.indexedDB) return resolve(null);
        var r = indexedDB.open(BGM_DB, 1);
        r.onupgradeneeded = function () {
          var db = r.result;
          if (!db.objectStoreNames.contains(BGM_STORE)) db.createObjectStore(BGM_STORE, { keyPath: 'id' });
        };
        r.onsuccess = function () { resolve(r.result); };
        r.onerror = function () { resolve(null); };
        r.onblocked = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }
  function bgmDbAll() {
    return bgmDb().then(function (db) {
      if (!db) return [];
      return new Promise(function (resolve) {
        try {
          var req = db.transaction(BGM_STORE, 'readonly').objectStore(BGM_STORE).getAll();
          req.onsuccess = function () { resolve(req.result || []); };
          req.onerror = function () { resolve([]); };
        } catch (e) { resolve([]); }
      });
    });
  }
  function bgmDbPut(rec) {
    return bgmDb().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(BGM_STORE, 'readwrite');
          tx.objectStore(BGM_STORE).put(rec);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }
  function bgmDbDel(id) {
    return bgmDb().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(BGM_STORE, 'readwrite');
          tx.objectStore(BGM_STORE).delete(id);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }
  function bgmLoadTracks() {
    /* 载入曲目时统一停播：任何入口都保证“默认关闭、需点击才播放” */
    var a0 = bgmEnsure(); if (a0) { try { a0.pause(); } catch (e) { } }
    bgmOn = false; bgmSrcId = '';
    bgmTracks = [{ id: 'site', name: '孤星 Lone Trail（站内）', url: './bgm.mp3', builtin: true }];
    var pref = bgmPref();
    bgmCurId = typeof pref.cur === 'string' ? pref.cur : 'site';
    return bgmDbAll().then(function (recs) {
      recs.forEach(function (r) {
        try {
          bgmUrls[r.id] = URL.createObjectURL(r.blob);
          bgmTracks.push({ id: r.id, name: r.name, url: bgmUrls[r.id], builtin: false });
        } catch (e) { }
      });
      if (!bgmCurTrack()) bgmCurId = 'site';
      bgmRender();
    });
  }
  function bgmAddFiles(files) {
    var arr = Array.prototype.slice.call(files || []).filter(function (f) {
      return /\.mp3$/i.test(f.name || '') || /mpeg/.test(f.type || '');
    });
    if (!arr.length) { toast('请选择 MP3 文件'); return; }
    var done = 0, added = 0;
    arr.forEach(function (f) {
      var id = 'u_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
      var name = String(f.name || '未命名').replace(/\.mp3$/i, '');
      bgmDbPut({ id: id, name: name, blob: f, addedAt: Date.now() }).then(function (ok) {
        if (ok) {
          try {
            bgmUrls[id] = URL.createObjectURL(f);
            bgmTracks.push({ id: id, name: name, url: bgmUrls[id], builtin: false });
            added++;
          } catch (e) { }
        }
        if (++done === arr.length) {
          bgmRender();
          toast(added ? '已添加 ' + added + ' 首音乐' : '本机存储不可用，添加失败');
        }
      });
    });
  }
  function bgmDel(id) {
    bgmDbDel(id).then(function () {
      if (bgmUrls[id]) { try { URL.revokeObjectURL(bgmUrls[id]); } catch (e) { } delete bgmUrls[id]; }
      bgmTracks = bgmTracks.filter(function (t) { return t.id !== id; });
      if (bgmCurId === id) {
        bgmCurId = 'site';
        var a = bgmEnsure(); if (a) { try { a.pause(); } catch (e) { } }
        bgmSrcId = ''; bgmOn = false; bgmSave();
      }
      bgmRender(); toast('已删除该曲目');
    });
  }

  /* ---------- 主题 ---------- */
  function applyTheme() {
    var t = 'dark';
    try { t = localStorage.getItem(K_THEME) || 'dark'; } catch (e) { }
    if (t !== 'light' && t !== 'dark') t = 'dark';
    document.documentElement.dataset.theme = t;
    $('themeBtn').textContent = t === 'dark' ? '切换浅色' : '切换深色';
  }
  function toggleTheme() {
    var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    $('themeBtn').textContent = next === 'dark' ? '切换浅色' : '切换深色';
    try { localStorage.setItem(K_THEME, next); } catch (e) { }
  }

  /* ---------- 事件委托 ---------- */
  /* 供独立模块复用的本机能力：提示条 + 默认保存到桌面的下载。
   * 纯本地模块（壁纸、世界公屏、说明书等）只调用这两个函数，
   * 不接触共享 state / 在线同步接口。 */
  window.CyToast = toast;
  window.CyConfirm = confirmDialog;
  window.CyAdmin = { isAdmin: adminOnNow, name: function () { return adminName; } };
  /* 配套材料上传免填写：由这里自动带出当前已登记身份，不要求用户再填任何表单 */
  window.CyAppUser = function () { return state.user ? (state.user.username || '') : ''; };
  window.CyAppDept = function () { return state.user ? (state.user.dept || '') : ''; };
  window.CyAppDownload = function (bytes, name, mime) {
    prepareDownloadDir();
    download(bytes, name, mime);
  };

  document.addEventListener('click', function (e) {
    if (e.target.id === 'mask') { closeDrawer(); return; }
    if (e.target.id === 'modalMask') { closeModal(); return; }
    var el = e.target.closest('[data-act]');
    if (!el) {
      if (e.target.classList.contains('rowchk') || e.target.classList.contains('achk')) return;
      var tr = e.target.closest('tr[data-id]');
      if (tr) openDrawer(tr.dataset.id, currentTab === 'audit' ? 'audit' : 'track');
      return;
    }
    var act = el.dataset.act, id = el.dataset.id;
    try {
      /* 下载类操作：在用户手势内准备桌面目录，download() 会等授权完成后再写文件 */
      if (/^(exp1|exportSel|exportAll|exportJSON|exportSnap|downloadOrig|roomDownload|exportCsv|exportAuditCsvConfirm|exportOneAuditCsv)$/.test(act)) prepareDownloadDir();
      switch (act) {
        case 'tab': switchTab(el.dataset.tab); break;
        case 'theme': toggleTheme(); break;
        case 'bgmToggle': toggleBgm(); break;
        case 'bgmPick': bgmPick(id); break;
        case 'bgmDel': bgmDel(id); break;
        case 'bgmAdd': { var bf = $('bgmFile'); if (bf) bf.click(); break; }
        case 'toggleSecret': {
          var sec = document.getElementById(el.dataset.for);
          if (sec) {
            var masked = sec.classList.toggle('secret');
            el.textContent = masked ? '显示' : '隐藏';
          }
          break;
        }
        case 'loginOpen': openLogin(); break;
        case 'privacyLink': e.preventDefault(); openPrivacy(); break;
        case 'loginSubmit': loginSubmit(); break;
        case 'adminOpen': adminOpen(); break;
        case 'adminLogin': adminLogin(); break;
        case 'adminResetOpen': adminResetOpen(); break;
        case 'adminResetSubmit': adminResetSubmit(); break;
        case 'credentialOpen': credentialOpen(el.dataset.cred); break;
        case 'credentialSubmit': credentialSubmit(el.dataset.cred); break;
        case 'logout': logout(); break;
        case 'modalClose': closeModal(); break;
        case 'modalOk': { var f = _modalYes; closeModal(); if (f) f(); break; }
        case 'open': e.stopPropagation(); openDrawer(id, currentTab === 'audit' ? 'audit' : 'track'); break;
        case 'closeDrawer': closeDrawer(); break;
        case 'viewMat': e.stopPropagation(); viewMat(el.dataset.k, Number(el.dataset.i)); break;
        case 'pvPrev': e.stopPropagation(); viewMatAt(-1); break;
        case 'pvNext': e.stopPropagation(); viewMatAt(1); break;
        case 'noticeOpen': openNoticeCenter(); break;
        case 'noticeRead': noticeMarkRead(); closeModal(); toast('已全部标为已读'); break;
        case 'noticeJump': noticeJump(el.dataset.id); break;
        case 'searchOpen': openSearchCenter(); break;
        case 'searchJump': searchJump(el.dataset.kind, el.dataset.id); break;
        case 'cmtAdd': addComment(); break;
        case 'annImgDel': annImgDel(Number(el.dataset.i)); break;
        case 'annMarkRead': annMarkRead(el.dataset.id); break;
        case 'annPreview': annPreview(el.dataset.key, el.dataset.name); break;
        case 'todoOpen': openTodoCenter(); break;
        case 'exportCsv': exportCsv(); break;
        case 'exportAuditCsv': exportAuditCsvOpen(); break;
        case 'exportAuditCsvConfirm': exportAuditCsvConfirm(); break;
        case 'exportOneAuditCsv': exportOneAuditCsv(); break;
        case 'auditBatchAdvance': auditBatchAdvance(); break;
        case 'auditBatchReject': auditBatchRejectOpen(); break;
        case 'auditBatchRejectConfirm': auditBatchRejectConfirm(); break;
        case 'filterReset': filterClear(); break;
        case 'copyRec': copyRec(el.dataset.id); break;
        case 'copyV44Prompt': {
          var promptEl = document.getElementById(el.dataset.src || '');
          copyText(promptEl ? promptEl.textContent.trim() : '', el.dataset.ok || '交接文本已复制，可直接发给你的 AI');
          break;
        }
        case 'copyDshRec': copyText(el.dataset.copy || '', '推荐语已复制，可直接发给你的 AI'); break;
        case 'printRec': printRec(); break;
        case 'exp1': {
          e.stopPropagation();
          var rid = id || currentId;
          var rec = state.records.find(function (x) { return x.id === rid; });
          if (rec) exportRecords([rec]); else toast('请先打开一条单据');
          break;
        }
        case 'exportSel': exportRecords(state.records.filter(function (r) { return selected.has(r.id); })); break;
        case 'exportAll': exportRecords(currentExportList()); break;
        case 'submitForm': submitForm(); break;
        case 'submitReset': if (formImportBusy) { toast('材料正在导入，请稍候再重置'); break; } resetForm(); toast('表单已重置'); break;
        case 'checkForm': if (formImportBusy) { toast('材料仍在导入，请稍候再校验'); break; } checkForm().then(function (res) {
          toast(res.ok ? (res.warns.length ? '校验通过，但有 ' + res.warns.length + ' 项提醒' : '校验通过：材料齐全且格式合规')
            : ('发现 ' + res.problems.length + ' 项必改问题'));
        }); break;
        case 'saveDraft': toast(draftWrite() ? '草稿已保存到本机' : '草稿保存失败：本机存储不可用'); break;
        case 'useDraft': draftApply(); break;
        case 'clearDraft': draftClear(); toast('草稿已清除'); break;
        case 'delMat': delMat(el.dataset.key, Number(el.dataset.i)); break;
        case 'previewFormMat': e.stopPropagation(); previewFormMat(el.dataset.key, Number(el.dataset.i)); break;
        case 'delDrawerMat': delDrawerMat(el.dataset.k, Number(el.dataset.i)); break;
        case 'withdraw': withdrawRec(); break;
        case 'resubmit': resubmitRec(); break;
        case 'unlock': unlock(el.dataset.target); break;
        case 'roleLogout': roleLogout(); break;
        case 'toggleStage': toggleStage(el.dataset.k); break;
        case 'rejectOpen': rejectOpen(); break;
        case 'rejectConfirm': rejectConfirm(); break;
        case 'deleteRec': deleteRec(); break;
        case 'downloadOrig': downloadOrig(el.dataset.k, Number(el.dataset.i)); break;
        case 'unlockDataAdmin': unlockDataAdmin(); break;
        case 'dataRoleLogout': dataRoleLogout(); break;
        case 'deleteAdminRec': deleteAdminRec(id); break;
        case 'deleteAdminSelected': deleteAdminSelected(); break;
        case 'pickDesktop': dirPromise = null; dirDeclinedAt = 0; pickDesktopDir(false); break;
        case 'resetDownload': resetDownloadDir(); break;
        case 'annAdd': annEditor(''); break;
        case 'annEdit': annEditor(id); break;
        case 'annDel': annDel(id); break;
        case 'annSave': annSave(id); break;
        case 'annReadAll': annReadAll(); break;
        case 'exportJSON': exportJSON(); break;
        case 'importJSON': $('importJsonFile').click(); break;
        case 'exportSnap': exportSnapshot(); break;
        case 'importSnap': $('importSnapFile').click(); break;
        case 'cleanup': cleanupExpired(); break;
        case 'clearAll': clearAll(); break;
        case 'roomJoin': roomJoin(id || null); break;
        case 'roomCreate': roomCreate('custom'); break;
        case 'roomRandom': roomCreate('random'); break;
        case 'roomRefresh': roomList(); break;
        case 'roomLeave': roomLeave(); break;
        case 'roomClose': roomClose(); break;
        case 'roomSend': roomSend(); break;
        case 'roomCopy': roomCopy(); break;
        case 'roomDownload': roomDownload(el.dataset.key, el.dataset.name); break;
        case 'fbSubmit': fbSubmit(); break;
        case 'serviceUnlockOpen': serviceUnlockOpen(); break;
        case 'svcUnlock': serviceUnlock(); break;
        case 'svcBack': svcView('serviceUserView'); break;
        case 'svcLogout': serviceLogout(); break;
        case 'svcRefresh': feedbackLoad().then(renderService).catch(function (e) { toast(e.message); }); break;
        case 'fbStatus': fbStatus(id, el.dataset.status); break;
      }
    } catch (err) { toast('操作失败：' + (err && err.message ? err.message : '未知错误')); }
  });
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t.id === 'bgmFile') { bgmAddFiles(t.files); t.value = ''; }
    else if (t.id === 'wSelectAll') {
      var rows = workFiltered();
      if (t.checked) rows.forEach(function (r) { selected.add(r.id); });
      else rows.forEach(function (r) { selected.delete(r.id); });
      renderWork();
    } else if (t.id === 'aSelectAll') {
      var arows = auditFiltered();
      if (t.checked) arows.forEach(function (r) { auditSelected.add(r.id); });
      else arows.forEach(function (r) { auditSelected.delete(r.id); });
      renderAudit();
    } else if (t.classList.contains('achk')) {
      if (t.checked) auditSelected.add(t.dataset.id); else auditSelected.delete(t.dataset.id);
      renderAudit();
    } else if (t.classList.contains('rowchk')) {
      if (t.checked) selected.add(t.dataset.id); else selected.delete(t.dataset.id);
      renderWork();
    } else if (t.classList.contains('adchck')) {
      if (t.checked) adminSelected.add(t.dataset.id); else adminSelected.delete(t.dataset.id);
      var ops = $('adminRecOps'); if (ops) ops.hidden = !adminSelected.size;
    } else if (t.id === 'wStage' || t.id === 'wType') { filterSaveOne(t.id); renderWork(); }
    else if (t.id === 'hFilter' || t.id === 'hYear') { filterSaveOne(t.id); renderHistory(); }
    else if (t.id === 'aFilter') { filterSaveOne(t.id); renderAudit(); }
    else if (t.id === 'fType' || t.id === 'fClothing') renderFormMats();
    else if (t.dataset.moveKey) { var mvTo = t.value; var mvKey = t.dataset.moveKey, mvI = Number(t.dataset.moveI); t.value = mvKey; moveFormMat(mvKey, mvI, mvTo); }
    else if (t.dataset.mat) onMatFiles(t);
    else if ((t.id === 'fBulkFile' || t.id === 'fFolderFile') && t.files && t.files.length) { onBulkFiles(t.files); t.value = ''; }
    else if (t.id === 'fCameraFile' && t.files && t.files.length) { onBulkFiles(t.files); t.value = ''; }
    else if (t.id === 'drawerAddFile') onDrawerFiles(t);
    else if (t.id === 'drawerCameraFile' && t.files && t.files.length) { onDrawerFiles(t); t.value = ''; }
    else if (t.id === 'importJsonFile' && t.files && t.files[0]) { importJSON(t.files[0]); t.value = ''; }
    else if (t.id === 'importSnapFile' && t.files && t.files[0]) { importSnapshot(t.files[0]); t.value = ''; }
    else if (t.id === 'roomFile' && t.files && t.files.length) { roomSendFiles(t.files); t.value = ''; }
  });
  /* ---------- 输入法（IME）友好 ----------
   * 中文拼音组合期间不触发筛选/重绘、不响应 Esc，避免候选词被打断或弹窗被误关。
   * 组合结束后统一补一次筛选；列表刷新加 120ms 防抖，减少输入时的重排。 */
  var composing = false, filterTimer = null;
  function scheduleFilter(id) {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(function () {
      filterSaveOne(id);
      if (id === 'wSearch') renderWork();
      else if (id === 'hSearch') renderHistory();
    }, 120);
  }
  function inComposition(e) {
    return composing || (e && (e.isComposing || e.keyCode === 229));
  }
  document.addEventListener('compositionstart', function () { composing = true; });
  document.addEventListener('compositionend', function (e) {
    composing = false;
    var id = e.target && e.target.id;
    if (id === 'wSearch' || id === 'hSearch') scheduleFilter(id);
  });
  document.addEventListener('input', function (e) {
    if (inComposition(e)) return;
    var id = e.target && e.target.id;
    if (id === 'wSearch' || id === 'hSearch') scheduleFilter(id);
    else if (id === 'fTotal' || id === 'fReason' || id === 'fNote') updateFormMeta();
    else if (id === 'bgmVol') bgmSetVolume(e.target.value);
  });
  document.addEventListener('keydown', function (e) {
    if (inComposition(e)) return;   // 组合中按 Esc 是「取消候选词」，不关闭弹窗
    var modalOpen = !$('modal').hidden;
    if (e.key === 'Enter' && e.target && e.target.id === 'roomText') { e.preventDefault(); roomSend(); return; }
    if (e.key === 'Escape') { closeModal(); closeDrawer(); return; }
    /* 图片灯箱：弹窗内左右键切换材料 */
    if (modalOpen && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault(); viewMatAt(e.key === 'ArrowRight' ? 1 : -1); return;
    }
    /* 审核快捷键：仅审核页、抽屉打开、审核员、且焦点不在输入框时生效 */
    if (!modalOpen && !$('drawer').hidden && currentTab === 'audit' && isAuditor() && !userBusy()) {
      var k = e.key.toLowerCase();
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        var r = state.records.find(function (x) { return x.id === currentId; });
        if (r && Number(r.stage) < 4) {
          confirmDialog('推进流程', '确认推进到「' + STAGES[Number(r.stage) + 1].name + '」？', function () { toggleStage(Number(r.stage) + 1); });
        } else toast('已处于最后阶段');
        return;
      }
      if (k === 'r') { e.preventDefault(); rejectOpen(); return; }
      if (k === 'p') { e.preventDefault(); printRec(); return; }
    }
  });

  /* ---------- 启动 ---------- */
  function init() {
    initFormSelects();
    filterRestore();
    applyTheme();
    bindBulkDrop();
    renderDraftTip();
    var bp = bgmPref();
    /* 每次打开都从关闭开始，必须点击才播放，不做任何自动续播 */
    bgmOn = false;
    bgmVol = (typeof bp.vol === 'number' && isFinite(bp.vol)) ? Math.min(1, Math.max(0, bp.vol)) : 0.35;
    bgmRender();
    bgmLoadTracks();
    loadDownloadDir();
    loadState();
    roomRestore();
    /* 首次启动不再生成任何演示单据；历史遗留的演示记录会被一次性清理，
     * 其墓碑随下一次同步推送，让其它设备上的演示记录也一并消失。 */
    if (stripDemoData()) saveState();
    var ready = Promise.resolve();
    ready.then(function () {
      resetForm();
      renderAll();
      var startAdmin = isAdmin();
      workAutoFallback = !startAdmin;
      switchTab(startAdmin ? 'work' : 'track');
      initOnlineShare();
      /* 依据服务端 HttpOnly 会话恢复管理员态；若本次是被权限收起而落到「我的进度」，恢复后自动回工作台 */
      adminStatus().then(function () {
        if (isAdmin() && workAutoFallback && currentTab === 'track') {
          workAutoFallback = false;
          switchTab('work');
        }
      });
      try {
        if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
          navigator.serviceWorker.register('./sw.js').catch(function () { });
        }
      } catch (err) { }
    }).catch(function (err) {
      hideProgress(); toast('初始化失败：' + (err && err.message ? err.message : '未知错误'));
      renderAll();
    });
  }
  init();
})();
