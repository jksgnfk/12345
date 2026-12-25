/*
 * 报销智填 · 材料展开与本地 ZIP 读取
 * 文件夹按相对路径拆成单份文件；ZIP 读取中央目录，逐条在本机解压成独立 File。
 * 不联网、不落盘、不执行压缩包内任何内容。供浏览器 content script 与 Node 测试共用。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CySmartFillIngest = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SIG_LOCAL = 0x04034b50;
  var SIG_CENTRAL = 0x02014b50;
  var SIG_EOCD = 0x06054b50;
  var MAX_ARCHIVE_DEPTH = 3;                 // 外层 ZIP 计第 1 层，最多展开 3 层
  var MAX_ENTRY_BYTES = 100 * 1024 * 1024;   // 单个文件解压后的安全上限
  var MAX_ARCHIVE_TOTAL = 512 * 1024 * 1024; // 一次选择中实际解压数据的安全上限
  var WARNING_LIMIT = 12;
  var crcTable = null;

  var MIME_BY_EXT = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
    bmp: 'image/bmp', gif: 'image/gif', avif: 'image/avif',
    txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv',
    json: 'application/json', html: 'text/html', htm: 'text/html', xml: 'application/xml', log: 'text/plain',
    pdf: 'application/pdf', ofd: 'application/ofd', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip'
  };

  function extOf(name) {
    var m = /\.([a-zA-Z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }
  function guessMime(name) { return MIME_BY_EXT[extOf(name)] || 'application/octet-stream'; }
  function isZipName(name) {
    return /\.zip$/i.test(String(name || '').trim());
  }
  function isUnsupportedArchiveName(name) {
    return /\.(rar|7z|tar|gz|tgz|bz2|xz)$/i.test(String(name || '').trim());
  }

  function isJunkPath(path) {
    var parts = String(path || '').split('/').filter(Boolean);
    var base = parts[parts.length - 1] || '';
    if (parts.indexOf('__MACOSX') >= 0) return true;
    if (base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini') return true;
    if (/^\._/.test(base)) return true; // macOS AppleDouble 资源分叉，不是票据
    return false;
  }

  function normalizeZipPath(raw) {
    var s = String(raw || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (s.charAt(0) === '/' || /^[a-zA-Z]:/.test(s) || /[\x00-\x1f]/.test(s)) return null;
    var parts = [];
    var chunks = s.split('/');
    for (var i = 0; i < chunks.length; i++) {
      var part = chunks[i];
      if (!part || part === '.') continue;
      if (part === '..') return null;
      parts.push(part);
    }
    return parts.length ? parts.join('/') : null;
  }

  function decodeZipName(bytes, utf8Flag) {
    var utf8 = new TextDecoder('utf-8');
    if (utf8Flag) return utf8.decode(bytes);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (e) {
      // Windows 资源管理器默认压缩的中文目录名通常没有 UTF-8 标记，按 GBK 兼容读取。
      try { return new TextDecoder('gbk').decode(bytes); }
      catch (e2) { return utf8.decode(bytes); }
    }
  }

  function findEocd(view) {
    var len = view.byteLength;
    if (len < 22) throw new Error('文件太短，不是有效的 ZIP');
    var min = Math.max(0, len - 22 - 0xffff);
    for (var i = len - 22; i >= min; i--) {
      if (view.getUint32(i, true) === SIG_EOCD) {
        var commentLen = view.getUint16(i + 20, true);
        if (i + 22 + commentLen <= len) return i;
      }
    }
    throw new Error('找不到 ZIP 目录结尾，文件可能损坏或不是 ZIP');
  }

  /**
   * 只读 ZIP 中央目录，返回可安全逐条解压的普通文件条目。
   * 目录本身、__MACOSX/.DS_Store 等系统垃圾不计为材料。
   */
  function parseZipBuffer(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 22) throw new Error('ZIP 内容为空或已损坏');
    var view = new DataView(buffer);
    var eocd = findEocd(view);
    var diskNo = view.getUint16(eocd + 4, true);
    var cdDisk = view.getUint16(eocd + 6, true);
    var diskEntries = view.getUint16(eocd + 8, true);
    var totalEntries = view.getUint16(eocd + 10, true);
    var cdSize = view.getUint32(eocd + 12, true);
    var cdOffset = view.getUint32(eocd + 16, true);
    if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) throw new Error('暂不支持分卷 ZIP，请先合并解压');
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('ZIP64 超大压缩包暂不支持，请先解压后选择文件夹');
    if (cdOffset + cdSize > buffer.byteLength) throw new Error('ZIP 中央目录超出文件范围，压缩包可能损坏');

    var entries = [], skipped = [], pos = cdOffset, declaredTotal = 0;
    for (var i = 0; i < totalEntries; i++) {
      if (pos + 46 > buffer.byteLength || view.getUint32(pos, true) !== SIG_CENTRAL) {
        throw new Error('ZIP 中央目录不完整，压缩包可能损坏');
      }
      var flags = view.getUint16(pos + 8, true);
      var method = view.getUint16(pos + 10, true);
      var crc32 = view.getUint32(pos + 16, true);
      var compressedSize = view.getUint32(pos + 20, true);
      var uncompressedSize = view.getUint32(pos + 24, true);
      var nameLen = view.getUint16(pos + 28, true);
      var extraLen = view.getUint16(pos + 30, true);
      var commentLen = view.getUint16(pos + 32, true);
      var externalAttrs = view.getUint32(pos + 38, true);
      var localOffset = view.getUint32(pos + 42, true);
      var next = pos + 46 + nameLen + extraLen + commentLen;
      if (next > buffer.byteLength) throw new Error('ZIP 文件目录被截断');
      var rawName = decodeZipName(new Uint8Array(buffer, pos + 46, nameLen), !!(flags & 0x800));
      pos = next;
      if (/[\\/]$/.test(rawName) || (externalAttrs & 0x10)) continue;
      var path = normalizeZipPath(rawName);
      if (!path) { skipped.push({ path: String(rawName).replace(/[\\/]+$/, '').slice(0, 100) || '(未知文件)', reason: '路径不安全，已跳过' }); continue; }
      if (isJunkPath(path)) continue;
      var base = path.split('/').pop();
      if (flags & 0x1) { skipped.push({ path: path, reason: '已加密，请先手工解压' }); continue; }
      if (method !== 0 && method !== 8) { skipped.push({ path: path, reason: '压缩方式暂不支持（仅支持标准存储 / Deflate）' }); continue; }
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        skipped.push({ path: path, reason: 'ZIP64 超大条目暂不支持，请先手工解压' }); continue;
      }
      if (uncompressedSize > MAX_ENTRY_BYTES) { skipped.push({ path: path, reason: '解压后超过单份 100 MB 安全上限' }); continue; }
      declaredTotal += uncompressedSize;
      if (declaredTotal > MAX_ARCHIVE_TOTAL) throw new Error('解压后总体积超过 512 MB 安全上限，请先手工解压并分批选择');
      entries.push({
        path: path, basename: base, method: method, flags: flags, encrypted: false,
        crc32: crc32, compressedSize: compressedSize, uncompressedSize: uncompressedSize,
        localOffset: localOffset, utf8: !!(flags & 0x800)
      });
    }
    return { entries: entries, skipped: skipped };
  }

  function getCrcTable() {
    if (crcTable) return crcTable;
    crcTable = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
    return crcTable;
  }
  function crc32Of(bytes) {
    var table = getCrcTable(), c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function extractZipEntry(buffer, entry) {
    if (!entry) throw new Error('缺少 ZIP 条目信息');
    if (entry.encrypted || (entry.flags & 0x1)) throw new Error('文件已加密，请先手工解压');
    if (entry.method !== 0 && entry.method !== 8) throw new Error('不支持的压缩方式');
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) throw new Error('解压后超过单份 100 MB 安全上限');
    var view = new DataView(buffer);
    var lo = entry.localOffset;
    if (lo < 0 || lo + 30 > buffer.byteLength || view.getUint32(lo, true) !== SIG_LOCAL) throw new Error('ZIP 文件头损坏');
    var nameLen = view.getUint16(lo + 26, true);
    var extraLen = view.getUint16(lo + 28, true);
    var start = lo + 30 + nameLen + extraLen;
    if (start + entry.compressedSize > buffer.byteLength) throw new Error('ZIP 文件数据被截断');
    var compressed = new Uint8Array(buffer, start, entry.compressedSize);
    var out;
    if (entry.method === 0) {
      out = new Uint8Array(compressed);
    } else {
      if (typeof DecompressionStream !== 'function') throw new Error('当前浏览器不支持本地 ZIP 解压，请先手工解压后选择文件夹');
      var stream, reader;
      try {
        stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        reader = stream.getReader();
      } catch (e0) {
        throw new Error('Deflate 解压失败：' + ((e0 && e0.message) || e0 || '数据损坏'));
      }
      var chunks = [], totalOut = 0;
      try {
        while (true) {
          var step = await reader.read();
          if (step.done) break;
          var piece = step.value;
          if (!piece || !piece.byteLength) continue;
          totalOut += piece.byteLength;
          // 不信任 ZIP 目录自报的大小：边解边限量，伪造小尺寸的压缩炸弹也会立即中止。
          if (totalOut > entry.uncompressedSize || totalOut > MAX_ENTRY_BYTES) {
            try { await reader.cancel(); } catch (e1) { }
            throw new Error('解压后大小与 ZIP 目录不符，文件可能损坏');
          }
          chunks.push(piece);
        }
      } catch (e2) {
        if (e2 && /解压后大小与 ZIP 目录不符/.test(e2.message || '')) throw e2;
        throw new Error('Deflate 解压失败：' + ((e2 && e2.message) || e2 || '数据损坏'));
      } finally {
        try { reader.releaseLock(); } catch (e3) { }
      }
      out = new Uint8Array(totalOut);
      for (var ci = 0, at = 0; ci < chunks.length; ci++) { out.set(chunks[ci], at); at += chunks[ci].byteLength; }
    }
    if (out.byteLength !== entry.uncompressedSize) throw new Error('解压后大小与 ZIP 目录不符，文件可能损坏');
    if (crc32Of(out) !== (entry.crc32 >>> 0)) throw new Error('CRC32 校验失败，文件可能损坏');
    return out;
  }

  function normalizeIncoming(incoming, queue) {
    for (var i = 0; i < incoming.length; i++) {
      var item = incoming[i];
      var file = (item && item.file) ? item.file : item;
      if (!file || typeof file.arrayBuffer !== 'function') continue;
      var rel = (item && item.path) ? item.path : (file.webkitRelativePath || file.name || 'file');
      rel = String(rel).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
      if (!rel) rel = String(file.name || 'file');
      if (isJunkPath(rel)) continue;
      var key = (item && item.sourceKey) ? item.sourceKey :
        ((file.webkitRelativePath ? 'folder:' : 'file:') + rel + ':' + file.size + ':' + file.lastModified);
      if (isUnsupportedArchiveName(rel)) {
        queue.push({ kind: 'unsupported-archive', label: rel, sourceKey: key });
        continue;
      }
      if (isZipName(rel)) queue.push({ kind: 'zip', blob: file, label: rel, sourceKey: key, depth: 0 });
      else queue.push({ kind: 'plain', file: file, label: rel, sourceKey: key });
    }
  }

  /**
   * 把单文件、带 webkitRelativePath 的文件夹文件、{file,path} 拖放文件统一展开。
   * 压缩包本身不出现在结果里；只有其中每一个普通文件才会生成一份待分析材料。
   */
  async function expandSources(incoming, options) {
    options = options || {};
    var maxFiles = options.maxFiles == null ? 30 : Math.max(0, Number(options.maxFiles) || 0);
    var existing = options.existingKeys instanceof Set ? options.existingKeys : new Set(options.existingKeys || []);
    var queue = [];
    normalizeIncoming(Array.isArray(incoming) ? incoming : Array.from(incoming || []), queue);
    var items = [], warnings = [], overflowWarnings = 0, archives = 0, duplicates = 0, truncated = 0;
    var seen = new Set(), extractedBytes = 0;
    function warn(message) {
      if (warnings.length < WARNING_LIMIT) warnings.push(message);
      else overflowWarnings++;
    }
    while (queue.length) {
      var task = queue.shift();
      if (task.kind === 'unsupported-archive') {
        warn('「' + task.label + '」暂不支持直接解包（支持 ZIP 和文件夹）；请先手工解压，不会把它当成一份材料。');
        continue;
      }
      if (task.kind === 'zip') {
        if (task.depth >= MAX_ARCHIVE_DEPTH) {
          warn('压缩包「' + task.label + '」嵌套超过 ' + MAX_ARCHIVE_DEPTH + ' 层，未继续拆解');
          continue;
        }
        try {
          var buffer = task.buffer;
          if (!buffer && task.parentBuffer) {
            var nested = await extractZipEntry(task.parentBuffer, task.entry);
            extractedBytes += nested.byteLength;
            if (extractedBytes > MAX_ARCHIVE_TOTAL) throw new Error('解压后总体积超过 512 MB 安全上限，请分批选择');
            buffer = nested.buffer.slice(nested.byteOffset, nested.byteOffset + nested.byteLength);
          }
          if (!buffer && task.blob) buffer = await task.blob.arrayBuffer();
          if (!buffer) throw new Error('缺少压缩包内容');
          var dir = parseZipBuffer(buffer);
          archives++;
          for (var s = 0; s < dir.skipped.length; s++) {
            var skip = dir.skipped[s];
            warn('「' + task.label + ' › ' + skip.path + '」' + skip.reason);
          }
          var children = [];
          for (var e = 0; e < dir.entries.length; e++) {
            var entry = dir.entries[e];
            var child = {
              label: task.label + ' › ' + entry.path,
              sourceKey: task.sourceKey + '!/' + entry.path,
              depth: task.depth,
              parentBuffer: buffer,
              entry: entry
            };
            if (isUnsupportedArchiveName(entry.basename)) {
              child.kind = 'unsupported-archive'; child.label = task.label + ' › ' + entry.path;
              children.push(child);
            } else if (isZipName(entry.basename)) {
              child.kind = 'zip'; child.depth = task.depth + 1;
              children.push(child);
            } else {
              child.kind = 'entry';
              children.push(child);
            }
          }
          queue = children.concat(queue);
        } catch (err) {
          warn('压缩包「' + task.label + '」无法解包：' + ((err && err.message) || String(err || '未知错误')));
        }
        continue;
      }
      var key = task.sourceKey;
      if (existing.has(key) || seen.has(key)) { duplicates++; continue; }
      seen.add(key);
      if (items.length >= maxFiles) { truncated++; continue; }
      var file;
      try {
        if (task.kind === 'entry') {
          var bytes = await extractZipEntry(task.parentBuffer, task.entry);
          extractedBytes += bytes.byteLength;
          if (extractedBytes > MAX_ARCHIVE_TOTAL) throw new Error('解压后总体积超过 512 MB 安全上限，请分批选择');
          file = new File([bytes], task.entry.basename, { type: guessMime(task.entry.basename), lastModified: Date.now() });
        } else {
          file = task.file;
        }
      } catch (err2) {
        warn('「' + task.label + '」读取失败：' + ((err2 && err2.message) || String(err2 || '未知错误')));
        continue;
      }
      items.push({ file: file, path: task.label, displayPath: task.label, sourceKey: key });
    }
    return {
      items: items, warnings: warnings, overflowWarnings: overflowWarnings,
      archives: archives, duplicates: duplicates, truncated: truncated
    };
  }

  return {
    MAX_ARCHIVE_DEPTH: MAX_ARCHIVE_DEPTH,
    MAX_ENTRY_BYTES: MAX_ENTRY_BYTES,
    MAX_ARCHIVE_TOTAL: MAX_ARCHIVE_TOTAL,
    isZipName: isZipName,
    isUnsupportedArchiveName: isUnsupportedArchiveName,
    isJunkPath: isJunkPath,
    normalizeZipPath: normalizeZipPath,
    parseZipBuffer: parseZipBuffer,
    extractZipEntry: extractZipEntry,
    crc32Of: crc32Of,
    guessMime: guessMime,
    expandSources: expandSources
  };
});
