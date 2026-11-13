/* ============================================================
 * 学生会行事历配套材料 · 总压缩包规范校验（浏览器 / Node 双端共用）
 *
 * 规范：
 *   1. 只提交 1 个 .zip 总压缩包（不要把三个子包分开提交）。
 *   2. 总包内部必须且只能有 3 个 .zip 子包，命名分别对应：
 *        人员名单.zip
 *        活动照片.zip
 *        策划案（三选一）：手写策划案.zip / 校级红头文件.zip / 活动推文.zip
 *      名称包含上述关键词即可通过（允许放在总包内的子文件夹里）。
 *   3. 三个子包本身必须是结构完整的 ZIP；其它 .zip 一律视为命名不规范。
 *      普通文件（说明.txt、图片等）不限制。
 *   4. 校验不通过时返回明确的中文原因，调用方应提示「上传失败」且不落盘。
 *
 * 本模块只读字节、不写文件、不发起网络请求；兼容 UTF-8 与 GBK 中文条目名，
 * 兼容总包使用 STORE(0) 或 DEFLATE(8) 压缩条目。
 * ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CyPkgCheck = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  var RULES = {
    roster: { label: '人员名单', words: ['人员名单'], sample: '人员名单.zip' },
    photos: { label: '活动照片', words: ['活动照片'], sample: '活动照片.zip' },
    plan: {
      label: '策划案（三选一）',
      words: ['手写策划案', '校级红头文件', '活动推文'],
      sample: '手写策划案.zip / 校级红头文件.zip / 活动推文.zip'
    }
  };
  var ORDER = ['roster', 'photos', 'plan'];

  function toU8(v) {
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (v && v.buffer) return new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength);
    return new Uint8Array(0);
  }
  function isNode() {
    return typeof process !== 'undefined' && process.versions && process.versions.node &&
      typeof require === 'function';
  }
  function u16(dv, p) { return dv.getUint16(p, true); }
  function u32(dv, p) { return dv.getUint32(p, true); }

  /* Windows 压缩工具常用 GBK 写中文名；先严格 UTF-8，失败再按 GBK 解 */
  function decodeName(b) {
    try {
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder('utf-8', { fatal: true }).decode(b);
      }
    } catch (e) { }
    try {
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder('gbk').decode(b);
      }
    } catch (e) { }
    var s = '';
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }
  function baseName(name) {
    var s = String(name || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
  }
  function stem(name) {
    return baseName(name).replace(/\.zip$/i, '');
  }
  function isAppleJunk(name) {
    var s = String(name || '').replace(/\\/g, '/');
    return /(^|\/)__MACOSX(\/|$)/i.test(s) || /(^|\/)\._/.test(s);
  }
  function isDirEntry(name) { return /\/$/.test(String(name || '').replace(/\\/g, '/')); }

  function findEocd(b, dv) {
    var min = Math.max(0, b.length - 65558);
    for (var i = b.length - 22; i >= min; i--) {
      if (u32(dv, i) === 0x06054b50) return i;
    }
    return -1;
  }

  /* 解析中心目录；返回 [{ name, method, csize, usize, lho }] */
  function central(b) {
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    var eocd = findEocd(b, dv);
    if (eocd < 0) throw new Error('不是有效的 ZIP 压缩包（找不到文件目录）');
    var count = u16(dv, eocd + 10);
    var off = u32(dv, eocd + 16);
    if (count === 0xFFFF || off === 0xFFFFFFFF) {
      throw new Error('暂不支持 ZIP64 格式，请用标准 ZIP 重新压缩');
    }
    var out = [];
    for (var n = 0; n < count; n++) {
      if (off + 46 > b.length || u32(dv, off) !== 0x02014b50) {
        throw new Error('ZIP 目录损坏，请重新压缩');
      }
      var nlen = u16(dv, off + 28), elen = u16(dv, off + 30), clen = u16(dv, off + 32);
      var name = decodeName(b.subarray(off + 46, off + 46 + nlen));
      out.push({
        name: name,
        method: u16(dv, off + 10),
        csize: u32(dv, off + 20),
        usize: u32(dv, off + 24),
        lho: u32(dv, off + 42)
      });
      off += 46 + nlen + elen + clen;
    }
    return out;
  }

  function inflateRaw(u8) {
    if (isNode()) {
      try {
        return Promise.resolve(toU8(require('zlib').inflateRawSync(Buffer.from(u8))));
      } catch (e) { return Promise.resolve(null); }
    }
    if (typeof DecompressionStream !== 'undefined' && typeof Response !== 'undefined') {
      try {
        var ds = new DecompressionStream('deflate-raw');
        var stream = new Blob([u8]).stream().pipeThrough(ds);
        return new Response(stream).arrayBuffer()
          .then(function (ab) { return new Uint8Array(ab); })
          .catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    }
    return Promise.resolve(null);   // 环境不支持解压：交由服务端做最终判定
  }

  /* 从总包里取出某个条目的原始字节 */
  function extract(b, ent) {
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    var lho = ent.lho;
    if (lho + 30 > b.length || u32(dv, lho) !== 0x04034b50) {
      return Promise.reject(new Error('压缩包文件头损坏，请重新压缩'));
    }
    var lnlen = u16(dv, lho + 26), lelen = u16(dv, lho + 28);
    var start = lho + 30 + lnlen + lelen;
    var raw = b.slice(start, start + ent.csize);
    if (ent.method === 0) return Promise.resolve(raw);
    if (ent.method === 8) return inflateRaw(raw);
    return Promise.reject(new Error('总压缩包使用了不支持的压缩方式，请用「存储」或标准 deflate 的 ZIP'));
  }

  function looksLikeZip(b) {
    if (!b || b.length < 22) return false;
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    var sig = u32(dv, 0);
    if (sig !== 0x04034b50 && sig !== 0x06054b50 && sig !== 0x05054b50) return false;
    return findEocd(b, dv) >= 0;
  }

  function matchWord(name, words) {
    var s = stem(name);
    var hit = [];
    words.forEach(function (w) { if (s.indexOf(w) >= 0) hit.push(w); });
    return hit;
  }

  /* ---------------- 主入口 ----------------
   * validate(bytes, filename) -> Promise<{ ok, msg, parts, total }>
   */
  function validate(bytes, filename) {
    var b = toU8(bytes);
    var fname = String(filename || '');
    if (!/\.zip$/i.test(fname)) {
      return Promise.resolve({ ok: false, msg: '上传失败：请提交 1 个 .zip 格式的总压缩包，当前文件为「' + (fname || '未命名') + '」' });
    }
    if (!looksLikeZip(b)) {
      return Promise.resolve({ ok: false, msg: '上传失败：文件不是有效的 ZIP 压缩包（请勿直接改扩展名，或改用标准 ZIP 重新压缩）' });
    }
    var ents;
    try { ents = central(b); }
    catch (e) { return Promise.resolve({ ok: false, msg: '上传失败：' + e.message }); }

    var zips = ents.filter(function (e) {
      return !isDirEntry(e.name) && !isAppleJunk(e.name) && /\.zip$/i.test(baseName(e.name));
    });
    if (!zips.length) {
      return Promise.resolve({ ok: false, msg: '上传失败：总压缩包内没有找到任何 .zip 子压缩包。规范要求内含「人员名单.zip」「活动照片.zip」和策划案三选一的子压缩包' });
    }

    var found = {}, errs = [];
    ORDER.forEach(function (cat) {
      var rule = RULES[cat], hits = [];
      zips.forEach(function (e) {
        var w = matchWord(e.name, rule.words);
        if (w.length) hits.push({ ent: e, words: w });
      });
      if (!hits.length) {
        errs.push('缺少「' + rule.label + '」对应的压缩包（应为 ' + rule.sample + '）');
      } else if (hits.length > 1) {
        errs.push('「' + rule.label + '」匹配到 ' + hits.length + ' 份压缩包，应恰好 1 份' +
          (cat === 'plan' ? '（策划案只能三选一）' : '') + '：' +
          hits.map(function (h) { return baseName(h.ent.name); }).join('、'));
      } else if (cat === 'plan' && hits[0].words.length > 1) {
        errs.push('策划案压缩包名称同时包含多个类型关键词，请只保留一个：' + baseName(hits[0].ent.name));
      } else {
        found[cat] = hits[0];
      }
    });

    /* 同一个子包不得同时顶替两个类别 */
    var taken = {};
    ORDER.forEach(function (cat) {
      if (!found[cat]) return;
      var key = found[cat].ent.name;
      if (taken[key]) errs.push('「' + baseName(key) + '」同时被当作多个类别的压缩包，请按规范分成 3 个独立子包');
      taken[key] = 1;
    });

    /* 三个类别之外的 .zip 视为命名不规范，避免夹带未按规范整理的材料。
     * 所有含类别关键词的条目都算「已归类」，避免上述错误重复提示。 */
    var used = {}, allWords = [];
    ORDER.forEach(function (cat) {
      RULES[cat].words.forEach(function (w) { allWords.push(w); });
    });
    zips.forEach(function (e) {
      var s = stem(e.name);
      if (allWords.some(function (w) { return s.indexOf(w) >= 0; })) used[e.name] = 1;
    });
    var stray = zips.filter(function (e) { return !used[e.name]; })
      .map(function (e) { return baseName(e.name); });
    if (stray.length) {
      errs.push('存在未按规范命名的压缩包：' + stray.slice(0, 6).join('、') +
        (stray.length > 6 ? ' 等 ' + stray.length + ' 份' : '') + '（总包内只允许 3 个命名子包，其它普通文件不受限制）');
    }
    if (errs.length) {
      return Promise.resolve({
        ok: false,
        msg: '上传失败：' + errs.join('；') + '。请整理后重新打包为一个总压缩包再上传'
      });
    }

    /* 逐个取出子包，确认其本身是完整 ZIP */
    var parts = [];
    return Promise.all(ORDER.map(function (cat) {
      return extract(b, found[cat].ent).then(function (raw) {
        if (!raw || !looksLikeZip(raw)) {
          throw new Error('「' + baseName(found[cat].ent.name) + '」不是完整的 ZIP 压缩包，请重新压缩');
        }
        return {
          cat: cat, label: RULES[cat].label,
          name: baseName(found[cat].ent.name),
          size: found[cat].ent.usize || raw.length,
          keyword: found[cat].words[0]
        };
      });
    })).then(function (list) {
      return { ok: true, msg: '校验通过', parts: list, total: zips.length };
    }).catch(function (e) {
      return { ok: false, msg: '上传失败：' + (e && e.message ? e.message : '子压缩包结构异常') };
    });
  }

  return {
    RULES: RULES,
    ORDER: ORDER,
    validate: validate,
    looksLikeZip: looksLikeZip,
    describe: function () {
      return '只交 1 个 .zip 总压缩包；内部必须有且仅有 3 个命名子包：' +
        '① 人员名单.zip　② 活动照片.zip　③ 策划案三选一（手写策划案.zip / 校级红头文件.zip / 活动推文.zip）。' +
        '名称包含对应关键词即可，子包可放在总包内的文件夹里；三个子包本身必须是完整 ZIP。';
    }
  };
});
