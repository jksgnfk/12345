/* 材料展开 / ZIP 解包回归测试：node ingest.test.js（只用合成测试包，不含真实票据） */
var assert = require('assert');
var zlib = require('zlib');
var I = require('./ingest.js');
var passed = 0;

async function check(name, fn) {
  try { await fn(); passed++; }
  catch (e) { console.error('FAIL ' + name + '\n  ' + (e && e.stack || e)); process.exitCode = 1; }
}
function utf8(s) { return Buffer.from(String(s), 'utf8'); }
function makeZip(entries) {
  var locals = [], centrals = [], offset = 0;
  entries.forEach(function (e) {
    var name = e.nameBytes || utf8(e.name);
    var data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data == null ? '' : e.data);
    var method = e.method == null ? 8 : e.method;
    var flags = e.flags || 0;
    if (!e.nameBytes && !e.noUtf8Flag) flags |= 0x800;
    var comp = method === 8 ? zlib.deflateRawSync(data) : data;
    var crc = I.crc32Of(new Uint8Array(data));
    var local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, comp);
    var central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10); central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + comp.length;
  });
  var cd = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([cd, eocd]));
}
function fileOf(buf, name, type) { return new File([buf], name, { type: type || '', lastModified: 1790000000000 }); }
function arrayBufferOf(buf) { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
async function bytes(file) { return Buffer.from(await file.arrayBuffer()); }

(async function run() {
  await check('ZIP 逐条拆成独立 File：路径、存储/Deflate、中文 UTF-8 与内容完整', async function () {
    var zip = makeZip([
      { name: '文本/', data: '', method: 0 },
      { name: '票据/现场照片说明.txt', data: '现场活动照片 支出说明', method: 8 },
      { name: '票据/支付截图.png', data: Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]), method: 0 },
      { name: '空白.txt', data: '', method: 0 }
    ]);
    var res = await I.expandSources([fileOf(zip, '活动材料.zip')], { maxFiles: 30 });
    assert.strictEqual(res.items.length, 3, '一个 ZIP 中的 3 份普通文件应各成一份材料，目录不算');
    assert.strictEqual(res.archives, 1);
    assert.deepStrictEqual(res.items.map(function (x) { return x.file.name; }), ['现场照片说明.txt', '支付截图.png', '空白.txt']);
    assert.ok(res.items.every(function (x) { return x.file instanceof File && x.path.indexOf('活动材料.zip › ') === 0; }));
    assert.strictEqual((await bytes(res.items[0].file)).toString('utf8'), '现场活动照片 支出说明');
    assert.deepStrictEqual(Array.from(await bytes(res.items[1].file)), [137, 80, 78, 71, 0, 1, 2, 3]);
    assert.strictEqual(res.items[1].file.type, 'image/png');
    assert.strictEqual((await bytes(res.items[2].file)).length, 0);
    // ZIP 本身绝不能作为一个分析结果。
    assert.ok(!res.items.some(function (x) { return /\.zip$/i.test(x.file.name); }));
  });

  await check('无 UTF-8 标记的旧中文 ZIP 文件名按 GBK 兼容读取', async function () {
    var zip = makeZip([{ nameBytes: Buffer.from('b7a2c6b12e747874', 'hex'), flags: 0, noUtf8Flag: true, data: '金额 88 元' }]);
    var res = await I.expandSources([fileOf(zip, '旧包.zip')], { maxFiles: 30 });
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].file.name, '发票.txt');
    assert.strictEqual(res.items[0].path, '旧包.zip › 发票.txt');
    assert.strictEqual((await bytes(res.items[0].file)).toString('utf8'), '金额 88 元');
  });

  await check('系统垃圾、越界路径、加密与不支持算法逐项跳过并给提示，不冒出假材料', async function () {
    var zip = makeZip([
      { name: '正常.txt', data: '有效内容' },
      { name: '__MACOSX/._正常.txt', data: 'x' }, { name: '票据/.DS_Store', data: 'x' },
      { name: '../逃逸.txt', data: 'x' }, { name: '加密.txt', data: 'x', flags: 1 },
      { name: '特殊算法.txt', data: 'x', method: 99 }
    ]);
    var res = await I.expandSources([fileOf(zip, '混合.zip')], { maxFiles: 30 });
    assert.deepStrictEqual(res.items.map(function (x) { return x.file.name; }), ['正常.txt']);
    assert.strictEqual(res.warnings.length, 3, '越界、加密、不支持算法各一条');
    assert.ok(res.warnings.some(function (x) { return x.indexOf('路径不安全') >= 0; }));
    assert.ok(res.warnings.some(function (x) { return x.indexOf('已加密') >= 0; }));
    assert.ok(res.warnings.some(function (x) { return x.indexOf('压缩方式暂不支持') >= 0; }));
  });

  await check('模拟选择文件夹：每个带相对路径的文件分别分析，不合成一个条目', async function () {
    var a = fileOf(utf8('活动预算说明'), '策划.txt', 'text/plain');
    var b = fileOf(utf8('支付成功 88 元'), '支付.txt', 'text/plain');
    var entries = [
      { file: a, path: '十一月活动/策划/策划.txt' },
      { file: b, path: '十一月活动/凭证/支付.txt' }
    ];
    var res = await I.expandSources(entries, { maxFiles: 30 });
    assert.strictEqual(res.items.length, 2);
    assert.strictEqual(res.archives, 0);
    assert.strictEqual(res.items[0].file, a);
    assert.strictEqual(res.items[1].file, b);
    assert.strictEqual(res.items[0].path, '十一月活动/策划/策划.txt');
    assert.ok(res.items[0].sourceKey.indexOf('file:十一月活动/策划/策划.txt:') === 0);
    assert.ok(res.items[1].sourceKey.indexOf('file:十一月活动/凭证/支付.txt:') === 0);
  });

  await check('文件夹里的 ZIP 也会拆开，嵌套 ZIP 逐层展开', async function () {
    var inner = makeZip([{ name: '深层/发票.txt', data: '发票内容' }]);
    var outer = makeZip([{ name: '子包/inner.zip', data: inner }, { name: '外层.txt', data: '外层内容' }]);
    var res = await I.expandSources([{ file: fileOf(outer, 'outer.zip'), path: '整包材料/子目录/outer.zip' }], { maxFiles: 30 });
    assert.strictEqual(res.archives, 2);
    assert.deepStrictEqual(res.items.map(function (x) { return x.file.name; }), ['深层/发票.txt'.split('/').pop(), '外层.txt']);
    assert.ok(res.items[0].path.indexOf('outer.zip › 子包/inner.zip › 深层/发票.txt') > 0);
    assert.strictEqual((await bytes(res.items[0].file)).toString('utf8'), '发票内容');
    assert.strictEqual(res.items[0].file.type, 'text/plain');
  });

  await check('重复材料按来源去重；超出容量的保留计数并截断', async function () {
    var zip = makeZip([{ name: '一.txt', data: '1' }, { name: '二.txt', data: '2' }, { name: '三.txt', data: '3' }]);
    var f = fileOf(zip, '三份.zip');
    var first = await I.expandSources([f], { maxFiles: 2 });
    assert.strictEqual(first.items.length, 2); assert.strictEqual(first.truncated, 1);
    var keys = first.items.map(function (x) { return x.sourceKey; });
    var again = await I.expandSources([f], { maxFiles: 2, existingKeys: keys });
    assert.strictEqual(again.items.length, 1); assert.strictEqual(again.items[0].file.name, '三.txt');
    assert.strictEqual(again.truncated, 0, '重复文件不应消耗新文件容量');
    assert.strictEqual(again.duplicates, 2);
    var full = await I.expandSources([f], { maxFiles: 0, existingKeys: first.items.concat(again.items).map(function (x) { return x.sourceKey; }) });
    assert.strictEqual(full.items.length, 0); assert.strictEqual(full.duplicates, 3);
    var capped = await I.expandSources([f], { maxFiles: 1, existingKeys: [keys[0]] });
    assert.strictEqual(capped.items.length, 1); assert.strictEqual(capped.items[0].file.name, '二.txt');
    assert.strictEqual(capped.duplicates, 1); assert.strictEqual(capped.truncated, 1);
  });

  await check('RAR / 7Z 等不支持的压缩包不会冒充一份材料，提示先解压', async function () {
    var rar = fileOf(utf8('Rar! not really'), '材料.rar');
    var seven = fileOf(utf8('7z'), '材料.7Z');
    var res = await I.expandSources([rar, seven], { maxFiles: 30 });
    assert.strictEqual(res.items.length, 0);
    assert.strictEqual(res.warnings.length, 2);
    assert.ok(res.warnings.every(function (x) { return x.indexOf('不会把它当成一份材料') >= 0; }));
    var nested = makeZip([{ name: '内层.rar', data: 'x' }, { name: '真正.txt', data: 'ok' }]);
    var res2 = await I.expandSources([fileOf(nested, '外层.zip')], { maxFiles: 30 });
    assert.deepStrictEqual(res2.items.map(function (x) { return x.file.name; }), ['真正.txt']);
    assert.ok(res2.warnings.some(function (x) { return x.indexOf('内层.rar') >= 0; }));
  });

  await check('损坏、CRC 不符或伪装 ZIP 会报错，不生成压缩包整体结果', async function () {
    var bad = await I.expandSources([fileOf(utf8('不是 zip'), '假的.zip')], { maxFiles: 30 });
    assert.strictEqual(bad.items.length, 0); assert.ok(bad.warnings.length >= 1);
    var zip = makeZip([{ name: '校验.txt', data: '原始内容', method: 0 }]);
    var localNameLen = zip.readUInt16LE(26); var start = 30 + localNameLen; zip[start] ^= 0xff;
    var dir = I.parseZipBuffer(arrayBufferOf(zip));
    await assert.rejects(function () { return I.extractZipEntry(arrayBufferOf(zip), dir.entries[0]); }, /CRC32 校验失败/);
    var res = await I.expandSources([fileOf(zip, '损坏.zip')], { maxFiles: 30 });
    assert.strictEqual(res.items.length, 0); assert.ok(res.warnings.some(function (x) { return x.indexOf('CRC32 校验失败') >= 0; }));
  });

  await check('中央目录声明解压大小与实际不符时拒绝', async function () {
    var zip = makeZip([{ name: '大小.txt', data: 'hello world hello world' }]);
    var dir = I.parseZipBuffer(arrayBufferOf(zip)); dir.entries[0].uncompressedSize = 999;
    await assert.rejects(function () { return I.extractZipEntry(arrayBufferOf(zip), dir.entries[0]); }, /大小与 ZIP 目录不符/);
    // 反向伪造：实际解压内容比目录声称的更大，必须在流式读取时中止，而不是等整块展开。
    var zipSmall = makeZip([{ name: '伪造小尺寸.txt', data: 'x'.repeat(20000) }]);
    var dirSmall = I.parseZipBuffer(arrayBufferOf(zipSmall)); dirSmall.entries[0].uncompressedSize = 10;
    await assert.rejects(function () { return I.extractZipEntry(arrayBufferOf(zipSmall), dirSmall.entries[0]); }, /大小与 ZIP 目录不符/);
  });

  console.log('SMARTFILL-INGEST ' + passed + ' suites passed');
})();
