/* ============================================================
 * 学生会行事历配套材料 · 四类分开提交规范（浏览器 / Node 双端共用）
 *
 * 规范（v17 起，取代旧「1 个总压缩包内含 3 个命名子包」的写法）：
 *   ① 人员名单   ② 活动照片   ③ 策划案   ④ 其他
 *   四个类别分别上传到各自的上传区，不要合并成一个总压缩包。
 *   每个类别可以一次选多份文件；策划案必须且只能在
 *   「手写策划案 / 校级红头文件 / 活动推文」中选择一种类型。
 *   每份文件须非空、单份 ≤ 300 MB、一次 ≤ 30 份，扩展名须符合该类别
 *   允许的范围；可执行文件 / 脚本一律拒绝。.zip 文件还会校验 ZIP 文件头。
 *   校验不通过时返回明确的中文「上传失败」原因，调用方不得落盘。
 *
 * 本模块只读元数据，不写文件、不发起网络请求。
 * ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CyMatSpec = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  var CATS = [
    {
      key: 'roster', no: '①', label: '人员名单', must: true,
      exts: ['doc', 'docx', 'wps', 'xls', 'xlsx', 'et', 'csv', 'pdf', 'txt', 'md',
        'jpg', 'jpeg', 'png', 'webp', 'zip', 'rar', '7z'],
      tip: '名单表格、PDF、图片或打包文件'
    },
    {
      key: 'photos', no: '②', label: '活动照片', must: true,
      exts: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'avif', 'heic', 'tif', 'tiff',
        'mp4', 'mov', 'avi', 'mkv', 'zip', 'rar', '7z'],
      tip: '照片原图、短视频或打包文件'
    },
    {
      key: 'plan', no: '③', label: '策划案', must: true,
      exts: ['doc', 'docx', 'wps', 'pdf', 'txt', 'md', 'jpg', 'jpeg', 'png', 'webp',
        'html', 'htm', 'mp4', 'mov', 'zip', 'rar', '7z'],
      tip: '三选一：手写策划案 / 校级红头文件 / 活动推文'
    },
    {
      key: 'other', no: '④', label: '其他', must: false,
      exts: ['*'],
      tip: '未归入前三类的补充材料，任意非可执行文件'
    }
  ];
  var PLAN_TYPES = ['手写策划案', '校级红头文件', '活动推文'];
  var DENY = ['exe', 'bat', 'cmd', 'com', 'scr', 'msi', 'dll', 'sys', 'pif', 'cpl',
    'js', 'jse', 'vbs', 'vbe', 'wsf', 'ps1', 'psm1', 'psd1', 'hta', 'jar', 'apk',
    'app', 'dmg', 'iso', 'reg', 'lnk', 'sh', 'bash', 'py', 'pl', 'rb', 'php',
    'asp', 'aspx', 'jsp', 'war', 'deb', 'rpm'];
  var MAX_ONE = 300 * 1024 * 1024;
  var MAX_FILES = 30;
  var MAX_BATCH = 600 * 1024 * 1024;

  function catOf(key) {
    for (var i = 0; i < CATS.length; i++) if (CATS[i].key === String(key || '')) return CATS[i];
    return null;
  }
  function catKey(item) {
    var c = catOf(item && item.category);
    if (c) return c.key;
    /* v15 的历史记录：一个「总压缩包」内含三个命名子包，归入「其他」并单独标注 */
    return 'other';
  }
  function exportName(item) {
    if (!catOf(item && item.category)) return '历史总包';
    return catOf(item.category).label;
  }
  function labelOf(item) {
    return exportName(item);
  }
  function extOf(name) {
    var m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || '').replace(/\\/g, '/'));
    return m ? m[1].toLowerCase() : '';
  }

  /* 单份文件的权威校验；bytes 可选，用于 .zip 文件头校验 */
  function checkOne(category, planType, name, size, bytes) {
    var c = catOf(category);
    if (!c) return { ok: false, msg: '上传失败：未选择提交类别，请在「人员名单 / 活动照片 / 策划案 / 其他」对应的上传区提交' };
    var n = String(name || '').replace(/\\/g, '/').split('/').pop().trim();
    if (!n) return { ok: false, msg: '上传失败：文件名不能为空' };
    var pt = String(planType || '').trim();
    if (c.key === 'plan' && PLAN_TYPES.indexOf(pt) < 0) {
      return {
        ok: false,
        msg: '上传失败：策划案必须且只能在「手写策划案 / 校级红头文件 / 活动推文」中选择一种类型，请先在策划案上传区选好类型再传'
      };
    }
    var e = extOf(n);
    if (e && DENY.indexOf(e) >= 0) {
      return { ok: false, msg: '上传失败：不允许上传 .' + e + ' 可执行文件或脚本，请换成文档、图片或压缩包' };
    }
    var sz = Number(size) || 0;
    if (sz <= 0) return { ok: false, msg: '上传失败：「' + n + '」是空文件' };
    if (sz > MAX_ONE) return { ok: false, msg: '上传失败：「' + n + '」超过单份 300 MB 上限' };
    if (c.exts[0] !== '*' && (!e || c.exts.indexOf(e) < 0)) {
      return {
        ok: false,
        msg: '上传失败：「' + n + '」不属于「' + c.label + '」允许的文件格式（允许：' + c.exts.join(' / ') + '）'
      };
    }
    if (e === 'zip' && bytes && !isZipBytes(bytes)) {
      return { ok: false, msg: '上传失败：「' + n + '」不是有效的 ZIP 压缩包（请勿直接修改扩展名）' };
    }
    return { ok: true, category: c.key, label: c.label, ext: e };
  }

  /* 一次拖入 / 选中的整批文件校验；files 为 [{name,size}] */
  function checkBatch(category, planType, files) {
    var c = catOf(category);
    if (!c) return { ok: false, msg: '上传失败：未选择提交类别' };
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return { ok: false, msg: '上传失败：请先选择要提交的文件' };
    if (list.length > MAX_FILES) {
      return { ok: false, msg: '上传失败：一次最多提交 30 份文件，当前选了 ' + list.length + ' 份，请分批上传' };
    }
    var total = 0, errs = [];
    for (var i = 0; i < list.length; i++) {
      var f = list[i] || {};
      var r = checkOne(category, planType, f.name, f.size);
      if (!r.ok) errs.push(r.msg.replace(/^上传失败：/, ''));
      total += Number(f.size) || 0;
    }
    if (errs.length) {
      return { ok: false, msg: '上传失败：' + errs.slice(0, 3).join('；') + (errs.length > 3 ? '（另有 ' + (errs.length - 3) + ' 份不合规）' : '') + '。本次文件均未被上传' };
    }
    if (total > MAX_BATCH) return { ok: false, msg: '上传失败：本批文件合计超过 600 MB，请分批上传' };
    return { ok: true, label: c.label, count: list.length, size: total };
  }

  /* ZIP 文件头校验（中心目录 EOCD 存在即可；不解压内容） */
  function isZipBytes(bytes) {
    var b = bytes;
    if (!b || typeof b.length !== 'number' || b.length < 22) return false;
    function u32(p) {
      return ((b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0);
    }
    var sig = u32(0);
    if (sig !== 0x04034b50 && sig !== 0x06054b50 && sig !== 0x05054b50) return false;
    var min = Math.max(0, b.length - 65558);
    for (var i = b.length - 22; i >= min; i--) if (u32(i) === 0x06054b50) return true;
    return false;
  }

  function describe() {
    return '四类分开提交：① 人员名单　② 活动照片　③ 策划案（手写策划案 / 校级红头文件 / 活动推文 三选一）　④ 其他。' +
      '每类上传到各自区域，不合并总包；每类可一次多份，单份 ≤ 300 MB，一次 ≤ 30 份，' +
      '不允许可执行文件 / 脚本；导出时按类别分别归档，也可单独导出某一类别的压缩包。';
  }

  return {
    CATS: CATS, PLAN_TYPES: PLAN_TYPES,
    MAX_ONE: MAX_ONE, MAX_FILES: MAX_FILES, MAX_BATCH: MAX_BATCH,
    catOf: catOf, catKey: catKey, exportName: exportName, labelOf: labelOf,
    extOf: extOf, isZipBytes: isZipBytes,
    checkOne: checkOne, checkBatch: checkBatch, describe: describe
  };
});
