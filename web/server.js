/* ============================================================
 * 宸阳书院报销系统 · 网页版在线共享服务
 * 零依赖 Node HTTP 服务 = 静态站点托管 + /api 共享数据接口
 * 监听 process.env.PORT 并绑定 0.0.0.0（应用发布要求）。
 *
 * 数据文件：data/state.json（原子写入）
 * 同步语义：服务端为唯一数据源，按 id + updatedAt 做记录级合并，
 *          删除通过 tombs 墓碑传播；每次写入 rev+1，客户端轮询 rev。
 * 数据：state.json 存单据/公告元数据；data/files/ 存材料原始二进制，供多端按需取回。
 * 不同步的内容：身份登记、角色、密钥、未读时间戳（始终只在各设备本机）。
 * ============================================================ */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');
var urlLib = require('url');
var zlib = require('zlib');

var ROOT = __dirname;
var DATA_DIR = path.join(ROOT, 'data');
var STATE_FILE = path.join(DATA_DIR, 'state.json');
var FILES_DIR = path.join(DATA_DIR, 'files');   // 材料文件本体（跨设备按需取回）
var PORT = Number(process.env.PORT) || 3000;
var MAX_BODY = 48 * 1024 * 1024;                // 请求体上限（世界公屏视频以 base64 传输）
var MAX_FILE = 15 * 1024 * 1024;                // 单份原始字节上限（与前端 15 MB 校验一致）
var MAX_STATE_BODY = 8 * 1024 * 1024;           // /api/state 请求体上限（元数据，不含二进制本体）
var MAX_RECORDS = 5000, MAX_ANNOUNCEMENTS = 500, MAX_FUTURE_SKEW = 5 * 60 * 1000;
var TRUST_PROXY = process.env.TRUST_PROXY === '1'; // 仅部署在受信反向代理后时开启，防止伪造 XFF 绕过限流
var KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
/* /api/file 允许回传的展示型媒体类型；其余一律按二进制下载，避免内联脚本风险 */
var ALLOW_MIME = /^(image\/(png|jpeg|jpg|gif|webp|bmp|avif)|video\/(mp4|webm|ogg|quicktime|x-matroska)|audio\/(mpeg|mp4|ogg|wav)|application\/(pdf|octet-stream|zip))$/i;

/* 客服反馈与项目组会议：独立的数据文件，不改动 state.json 的同步语义。
 * 服务端只保存客服密钥的 SHA-256 摘要，明文不落任何网页文件。 */
var crypto = require('crypto');
var FEEDBACK_FILE = path.join(DATA_DIR, 'feedbacks.json');
var ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
var WORLD_FILE = path.join(DATA_DIR, 'world.json');   // 世界公屏：全局唯一公共频道
/* 行事历：独立数据文件 + 独立附件目录，绝不读写 state.json / data/files/，
 * 与报销单据、公告、墓碑等数据完全隔离，双方互不影响。
 * 审核密钥只保存 SHA-256 摘要，明文不写入任何网页文件。 */
var CAL_FILE = path.join(DATA_DIR, 'calendar.json');
var CAL_FILES_DIR = path.join(DATA_DIR, 'calendar-files');
var CAL_HASH = '2a3a51b2033e772999d6993454029f24462b9b01777d443998707c9b3fb664d8';
var CAL_KEY_RE = /^cal[A-Za-z0-9_-]{1,68}$/;
var CAL_FILE_MAX = 15 * 1024 * 1024;                  // 行事历单份附件 15 MB
var SERVICE_HASH = '1de3c76bbeaa58c760fd07f1e9e48d4ca3d8e05a769a5b8984e591010a51e22d';
/* 管理员：名称与密钥只保存 SHA-256 摘要，明文不落任何网页文件、不下发浏览器。
 * 登录成功后签发 HttpOnly 会话 Cookie（令牌仅存服务端内存、仅当前浏览器有效），
 * 该会话不写入 state.json / world.json / 任何导出或同步数据。 */
var ADMIN_NAME = '雷德';
var ADMIN_NAME_HASH = 'd05eca3800a03075a54d59b00a8b481832f8122b29183fce3ca8e69ff0f7388e';
var ADMIN_KEY_HASH = 'ccfbed4b0e947875087c408415a7bd606647f3aab32720ab7c1309eaac8c49b3';
/* 报销端统一密钥摘要（与前端 app.js 的 KEY_HASH.admin / KEY_HASH.audit 一致）。
 * 报销端审核 / 全部历史 / 删除项目共用这一把密钥，旧「社畜」密钥已废弃、不再认可。
 * 用该密钥解锁本机最高管理时，可换发同一管理员会话，使行事历审核 / 客服 / 公屏管理等
 * 仅认服务端会话的功能一并放行——一次解锁即可使用全部功能。 */
var ROLE_ADMIN_HASH = 'e2cc1194785e6353b454b81a6c5fe21957fe080c7c9048703831c3201137cf77';
var ADMIN_COOKIE = 'cy_admin';
var ADMIN_TTL = 12 * 3600 * 1000;              // 会话有效期 12 小时
var adminTokens = Object.create(null);
/* 管理员登录防爆破：同一来源 IP 在窗口期内失败次数达到上限后暂时拒绝。
 * 只统计「密码/密钥不正确」，登录成功即清零；正常管理员不受影响。 */
var ADMIN_FAIL_MAX = 12;
var ADMIN_FAIL_WINDOW = 15 * 60 * 1000;
var adminFails = Object.create(null);          // ip -> { count, first }
/* v45 · 最高管理密码重置。
 * 初始密码仍由上面的内置摘要校验；一旦最高管理主动重置，新的管理员密码只以
 * 带随机盐的 scrypt 摘要写入 data/admin-credential.json（不进入静态访问范围）。
 * 该文件只保护管理员登录，不改 state.json、角色/审核员密钥或任何报销数据。 */
var ADMIN_CRED_FILE = path.join(DATA_DIR, 'admin-credential.json');
var ADMIN_PWD_MIN = 12;
var ADMIN_PWD_MAX = 128;
var ADMIN_SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
var adminCredState = { loaded: false, missing: true, rec: null, error: '' };
/* v46 · 其他三把访问密钥（最高管理解锁 / 行事历审核 / 客服）统一放入独立凭据库。
 * 初始值仍是上方内置的 SHA-256 摘要；管理员主动修改后，新值仅以随机盐
 * scrypt 摘要保存到 data/access-credentials.json（mode 600，原子写入）。
 * 文件存在但损坏时失败关闭，绝不静默回退到初始值。 */
var ACCESS_CRED_FILE = path.join(DATA_DIR, 'access-credentials.json');
var ACCESS_BUILTINS = {
  role: ROLE_ADMIN_HASH,
  calendar: CAL_HASH,
  service: SERVICE_HASH
};
var CREDENTIAL_LABELS = {
  admin: '管理员登录密码',
  role: '最高管理解锁密钥',
  calendar: '行事历审核密钥',
  service: '客服密钥'
};
var accessCredState = { loaded: false, missing: true, error: '', records: null };
/* ---------- 学生会行事历配套材料（第三个独立数据域） ----------
 * 与 state.json 报销数据、calendar.json 行事历审批项目、world.json 公屏全部隔离。
 * 上传采用分片追加 + 原样落盘：服务端不重新压缩、不改写任何一个字节，
 * 学期末批量导出时按原始字节流出，保证文件完整。 */
var SPEC = require('./matspec.js');
var CAL_MAT_FILE = path.join(DATA_DIR, 'calendar-materials.json');
var CAL_MAT_DIR = path.join(DATA_DIR, 'calendar-materials');
var CAL_MAT_PART_DIR = path.join(DATA_DIR, 'calendar-materials-parts');
var CAL_MAT_KEY_RE = /^cm[A-Za-z0-9_-]{1,68}$/;
var CAL_MAT_UP_RE = /^up[A-Za-z0-9_-]{1,68}$/;
var CAL_MAT_PART_MAX = 1024 * 1024;              // 单分片原始字节 1 MB（base64 后约 1.33 MB）
var CAL_MAT_FILE_MAX = 300 * 1024 * 1024;        // 单个文件上限 300 MB
var PERMANENT_ROOM = '0000';

var MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
};

function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
function stamp(r) { return num(r && (r.updatedAt || r.createdAt)); }

function emptyState() {
  return { rev: 0, records: [], announcements: [], tombs: {}, updatedAt: 0 };
}

/* 严格读取：区分「文件不存在（首次启动）」与「文件损坏 / 不可读」。
 * 损坏时绝不返回空状态去参与合并或写回，避免一次请求把线上全部单据覆盖为空。 */
function readStateStrict() {
  var raw;
  try { raw = fs.readFileSync(STATE_FILE, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, state: emptyState(), missing: true };
    return { ok: false, error: '读取失败：' + (e && e.code || 'EIO') };
  }
  try {
    var j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j) ||
        !Array.isArray(j.records) || !Array.isArray(j.announcements) ||
        !(j.tombs == null || (typeof j.tombs === 'object' && !Array.isArray(j.tombs)))) {
      return { ok: false, error: '数据文件结构不完整' };
    }
    return {
      ok: true,
      state: {
        rev: Math.max(0, Math.floor(num(j.rev))),
        records: j.records,
        announcements: j.announcements,
        tombs: j.tombs || {},
        updatedAt: num(j.updatedAt)
      }
    };
  } catch (e) { return { ok: false, error: '数据文件 JSON 损坏' }; }
}

function readState() {
  var r = readStateStrict();
  if (r.ok) return r.state;
  console.error('[cy-web] state unreadable: ' + r.error);
  return emptyState();
}

var _writeSeq = 0;
function writeState(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  var tmp = STATE_FILE + '.' + process.pid + '.' + (++_writeSeq) + '.tmp';
  var fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(s), 'utf8');
    fs.fsyncSync(fd);                               // 落盘后再 rename，断电也不丢已确认的写入
  } finally { fs.closeSync(fd); }
  try {
    if (fs.existsSync(STATE_FILE)) fs.copyFileSync(STATE_FILE, STATE_FILE + '.bak');
  } catch (e) { console.error('[cy-web] backup skipped: ' + e.message); }
  fs.renameSync(tmp, STATE_FILE);
}

var ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,79}$/;
function safeId(id) {
  return typeof id === 'string' && ID_RE.test(id) && !/^(__proto__|constructor|prototype)$/.test(id);
}
function clampStamp(v, now) {
  var n = Number(v);
  if (!isFinite(n) || n < 0) return 0;
  return n > now + MAX_FUTURE_SKEW ? now : n;      // 未来时间钳制，避免一台设备时钟跑快后永远覆盖他人修改
}
function validateStateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '请求体必须是 JSON 对象';
  if (!Array.isArray(body.records) || !Array.isArray(body.announcements)) return '缺少 records / announcements 数组';
  if (body.records.length > MAX_RECORDS) return '单据数量超过上限';
  if (body.announcements.length > MAX_ANNOUNCEMENTS) return '公告数量超过上限';
  if (body.tombs != null && (typeof body.tombs !== 'object' || Array.isArray(body.tombs))) return 'tombs 格式错误';
  if (body.baseRev != null && (!isFinite(Number(body.baseRev)) || Number(body.baseRev) < 0)) return 'baseRev 非法';
  var ids = Object.create(null), i, r;
  for (i = 0; i < body.records.length; i++) {
    r = body.records[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) return '第 ' + (i + 1) + ' 条单据格式错误';
    if (!safeId(r.id)) return '第 ' + (i + 1) + ' 条单据 id 非法';
    if (ids['r:' + r.id]) return '单据 id 重复：' + r.id;
    ids['r:' + r.id] = 1;
    if (r.updatedAt != null && !isFinite(Number(r.updatedAt))) return '单据 ' + r.id + ' 更新时间非法';
    if (r.total != null && (!isFinite(Number(r.total)) || Number(r.total) < 0 || Number(r.total) > 1e9)) return '单据 ' + r.id + ' 金额非法';
    var strFields = ['reason', 'name', 'note', 'type', 'payMethod', 'userId', 'dept'];
    for (var f = 0; f < strFields.length; f++) {
      var v = r[strFields[f]];
      if (v != null && typeof v !== 'string') return '单据 ' + r.id + ' 字段 ' + strFields[f] + ' 类型错误';
      if (typeof v === 'string' && v.length > 2000) return '单据 ' + r.id + ' 字段 ' + strFields[f] + ' 过长';
    }
    if (r.materials != null && (typeof r.materials !== 'object' || Array.isArray(r.materials))) return '单据 ' + r.id + ' 材料结构错误';
  }
  var a;
  for (i = 0; i < body.announcements.length; i++) {
    a = body.announcements[i];
    if (!a || typeof a !== 'object' || Array.isArray(a) || !safeId(a._id)) return '公告记录格式错误';
    if (ids['a:' + a._id]) return '公告 id 重复：' + a._id;
    ids['a:' + a._id] = 1;
  }
  var tombs = body.tombs || {};
  var tks = Object.keys(tombs);
  if (tks.length > MAX_RECORDS + MAX_ANNOUNCEMENTS) return '墓碑数量超过上限';
  for (i = 0; i < tks.length; i++) {
    if (!safeId(tks[i])) return '墓碑 id 非法：' + String(tks[i]).slice(0, 40);
    if (!isFinite(Number(tombs[tks[i]]))) return '墓碑时间戳非法';
  }
  return '';
}

/* 记录级合并：以服务端为基准，逐条比较 updatedAt；墓碑优先于记录。 */
function mergeList(serverList, incomingList, key, tombs) {
  var map = Object.create(null);
  serverList.forEach(function (r) { if (r && r[key] != null) map[String(r[key])] = r; });
  (incomingList || []).forEach(function (r) {
    if (!r || r[key] == null) return;
    var id = String(r[key]);
    if (!safeId(id)) return;
    if (num(tombs[id]) >= stamp(r)) return;          // 已被删除
    var cur = map[id];
    if (!cur || stamp(r) > stamp(cur) || (stamp(r) === stamp(cur) && stamp(r) > 0)) map[id] = r; // 新的覆盖旧的（同刻后到生效）
  });
  Object.keys(map).forEach(function (id) {
    if (num(tombs[id]) >= stamp(map[id])) delete map[id];
  });
  return Object.keys(map).map(function (k) { return map[k]; });
}

function mergeState(server, body) {
  /* 数据保留原则：记录与墓碑均不按时间自动淘汰，只有人工显式删除才移除。
   * 墓碑一旦生成即长期保留，确保已删记录不会被旧设备回灌"复活"。 */
  var tombs = Object.create(null), now = Date.now();
  Object.keys(server.tombs).forEach(function (k) { if (safeId(k)) tombs[k] = num(server.tombs[k]); });
  Object.keys(body.tombs || {}).forEach(function (k) {
    if (!safeId(k)) return;
    var t = clampStamp(body.tombs[k], now);
    if (t > num(tombs[k])) tombs[k] = t;
  });
  var records = (body.records || []).map(function (r) {
    if (r && typeof r === 'object') {
      if (r.updatedAt != null) r.updatedAt = clampStamp(r.updatedAt, now);
      if (r.createdAt != null) r.createdAt = clampStamp(r.createdAt, now);
    }
    return r;
  });
  return {
    rev: server.rev + 1,
    /* 不再按演示 ID 自动过滤：任何已入库数据都只能由人工删除 */
    records: mergeList(server.records, records, 'id', tombs),
    announcements: mergeList(server.announcements, body.announcements, '_id', tombs),
    tombs: tombs,
    updatedAt: now
  };
}

function json(res, code, obj, extra) {
  var buf = Buffer.from(JSON.stringify(obj), 'utf8');
  var head = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store'
  };
  if (extra) Object.keys(extra).forEach(function (k) { head[k] = extra[k]; });
  head['X-Content-Type-Options'] = head['X-Content-Type-Options'] || 'nosniff';
  head['Referrer-Policy'] = head['Referrer-Policy'] || 'strict-origin-when-cross-origin';
  res.writeHead(code, head);
  res.end(buf);
}

/* ---------- 管理员会话：名称 + 密钥双摘要校验，令牌不落盘 ---------- */
function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s == null ? '' : s), 'utf8').digest('hex');
}
/* 常量时间比较 SHA-256 摘要，避免逐字节比较带来的计时侧信道。 */
function hashEqual(input, expectHex) {
  var a = Buffer.from(sha256hex(input), 'hex');
  var b = Buffer.from(String(expectHex || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/* 限流来源标识：默认只认 TCP 对端地址；仅当 TRUST_PROXY=1 时才采信反向代理写入的
 * X-Forwarded-For 第一个地址，避免客户端自行伪造该头轮换 IP 绕过登录防爆破。 */
function clientKey(req) {
  if (TRUST_PROXY) {
    var xff = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return (req && req.socket && req.socket.remoteAddress) || 'unknown';
}
function adminBlocked(req) {
  var rec = adminFails[clientKey(req)];
  if (!rec) return false;
  if (Date.now() - rec.first > ADMIN_FAIL_WINDOW) { delete adminFails[clientKey(req)]; return false; }
  return rec.count >= ADMIN_FAIL_MAX;
}
function adminMarkFail(req) {
  var k = clientKey(req), rec = adminFails[k], now = Date.now();
  if (!rec || now - rec.first > ADMIN_FAIL_WINDOW) rec = adminFails[k] = { count: 0, first: now };
  rec.count++;
  Object.keys(adminFails).forEach(function (ip) { if (now - adminFails[ip].first > ADMIN_FAIL_WINDOW) delete adminFails[ip]; });
}
function cookieMap(req) {
  var out = {}, raw = String((req && req.headers && req.headers.cookie) || '');
  raw.split(';').forEach(function (part) {
    var i = part.indexOf('=');
    if (i < 1) return;
    var k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
  });
  return out;
}
function adminOk(req) {
  var t = cookieMap(req)[ADMIN_COOKIE];
  if (!t || !/^[a-f0-9]{48}$/.test(t)) return false;
  var exp = adminTokens[t];
  if (!exp || exp <= Date.now()) { delete adminTokens[t]; return false; }
  return true;
}
/* 签发管理员会话 Cookie（管理员登录与最高管理密钥换票共用） */
function issueAdmin(res, name) {
  var token = crypto.randomBytes(24).toString('hex');
  var now = Date.now();
  /* 顺带清理已过期令牌，避免长期运行时内存只增不减。 */
  Object.keys(adminTokens).forEach(function (t) { if (adminTokens[t] <= now) delete adminTokens[t]; });
  adminTokens[token] = Date.now() + ADMIN_TTL;
  return json(res, 200, { ok: true, admin: true, name: name }, {
    'Set-Cookie': ADMIN_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
      Math.floor(ADMIN_TTL / 1000)
  });
}
/* ---------- v45 · 管理员密码凭据（初始摘要 / 重置后的加盐摘要） ---------- */
function normalizeAdminSecret(v) {
  var s = String(v == null ? '' : v).trim();
  try { return s.normalize('NFC'); } catch (e) { return s; }
}
function validAdminCredRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  return rec.version === 1 && rec.kdf === 'scrypt' &&
    rec.N === ADMIN_SCRYPT.N && rec.r === ADMIN_SCRYPT.r && rec.p === ADMIN_SCRYPT.p &&
    typeof rec.salt === 'string' && /^[a-f0-9]{32}$/.test(rec.salt) &&
    typeof rec.hash === 'string' && /^[a-f0-9]{128}$/.test(rec.hash);
}
/* 文件不存在 = 尚未重置，沿用内置初始摘要；文件存在但损坏/不可读 = 失败关闭，
 * 绝不悄悄回退到初始密码，避免删坏文件就重新打开默认凭据。 */
function adminCredentialState() {
  if (adminCredState.loaded) return adminCredState;
  adminCredState.loaded = true;
  var raw;
  try {
    raw = fs.readFileSync(ADMIN_CRED_FILE, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      adminCredState.missing = true; adminCredState.rec = null; adminCredState.error = '';
    } else {
      adminCredState.missing = false; adminCredState.rec = null; adminCredState.error = '凭据文件不可读';
    }
    return adminCredState;
  }
  try {
    var rec = JSON.parse(raw);
    if (!validAdminCredRecord(rec)) throw new Error('bad credential format');
    adminCredState.missing = false; adminCredState.rec = rec; adminCredState.error = '';
  } catch (e) {
    adminCredState.missing = false; adminCredState.rec = null; adminCredState.error = '凭据文件损坏';
  }
  return adminCredState;
}
function adminPasswordMatches(input) {
  var s = normalizeAdminSecret(input), st = adminCredentialState();
  if (st.missing) return hashEqual(s, ADMIN_KEY_HASH);
  if (st.error || !st.rec) return false;
  return verifyScryptCredential(st.rec, s);
}
function verifyScryptCredential(rec, s) {
  if (!validAdminCredRecord(rec)) return false;
  try {
    var want = Buffer.from(rec.hash, 'hex');
    var got = crypto.scryptSync(s, Buffer.from(rec.salt, 'hex'), ADMIN_SCRYPT.keylen, {
      N: rec.N, r: rec.r, p: rec.p, maxmem: ADMIN_SCRYPT.maxmem
    });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch (e) { return false; }
}
/* 其他三把访问密钥共用一个原子文件。任一记录损坏都视为整个库损坏（失败关闭）。 */
function accessCredentialState() {
  if (accessCredState.loaded) return accessCredState;
  accessCredState.loaded = true;
  var raw;
  try { raw = fs.readFileSync(ACCESS_CRED_FILE, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') {
      accessCredState.missing = true; accessCredState.records = Object.create(null); accessCredState.error = '';
    } else {
      accessCredState.missing = false; accessCredState.records = null; accessCredState.error = '访问凭据文件不可读';
    }
    return accessCredState;
  }
  try {
    var j = JSON.parse(raw), recs = Object.create(null);
    if (!j || j.version !== 1 || !j.records || typeof j.records !== 'object' || Array.isArray(j.records)) throw new Error('bad access credentials');
    Object.keys(j.records).forEach(function (id) {
      if (!Object.prototype.hasOwnProperty.call(ACCESS_BUILTINS, id) || !validAdminCredRecord(j.records[id])) throw new Error('bad credential record');
      recs[id] = j.records[id];
    });
    accessCredState.missing = false; accessCredState.records = recs; accessCredState.error = '';
  } catch (e) {
    accessCredState.missing = false; accessCredState.records = null; accessCredState.error = '访问凭据文件损坏';
  }
  return accessCredState;
}
function normalizedCredentialValue(id, v) {
  var s = String(v == null ? '' : v);
  return (id === 'admin' || id === 'role') ? normalizeAdminSecret(s) : s;
}
function accessCredentialMatches(id, input) {
  if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(ACCESS_BUILTINS, id)) return false;
  var st = accessCredentialState();
  if (st.error) return false;
  var s = normalizedCredentialValue(id, input), rec = st.records && st.records[id];
  if (rec) return verifyScryptCredential(rec, s);
  return hashEqual(s, ACCESS_BUILTINS[id]);
}
function roleKeyMatches(input) { return accessCredentialMatches('role', input); }
function credentialMatchesActive(s) {
  return adminPasswordMatches(s) || accessCredentialMatches('role', s) ||
    accessCredentialMatches('calendar', s) || accessCredentialMatches('service', s);
}
/* 敏感操作再验证：当前管理员密码，或用于解锁全部功能的最高管理密钥。 */
function adminProofValid(input) {
  var s = normalizeAdminSecret(input);
  var byPassword = adminPasswordMatches(s);
  var byRoleKey = roleKeyMatches(s);
  return byPassword || byRoleKey;
}
function credentialPolicy(id, raw) {
  if (!Object.prototype.hasOwnProperty.call(CREDENTIAL_LABELS, id)) return '未知凭据';
  if (typeof raw !== 'string' || raw !== raw.trim()) return '新密码首尾不能包含空格';
  var s = normalizedCredentialValue(id, raw), chars = Array.from(s);
  if (chars.length < ADMIN_PWD_MIN) return '新密码至少需要 ' + ADMIN_PWD_MIN + ' 个字符';
  if (chars.length > ADMIN_PWD_MAX) return '新密码最多 ' + ADMIN_PWD_MAX + ' 个字符';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(s)) return '新密码不能包含控制字符';
  if (chars.length < 16) {
    var kinds = 0;
    if (/[a-z]/.test(s)) kinds++;
    if (/[A-Z]/.test(s)) kinds++;
    if (/[0-9]/.test(s)) kinds++;
    if (/[^A-Za-z0-9]/.test(s)) kinds++;
    if (kinds < 2) return '新密码不足 16 个字符时，请混合字母、数字或符号中的至少两类（或使用至少 16 个字符的长口令）';
  }
  if (credentialMatchesActive(s) || hashEqual(s, ADMIN_KEY_HASH) || hashEqual(s, ROLE_ADMIN_HASH) ||
      hashEqual(s, CAL_HASH) || hashEqual(s, SERVICE_HASH)) {
    return '新密码不能与任何初始或当前的密码/密钥相同';
  }
  return '';
}
function adminPasswordPolicy(raw) { return credentialPolicy('admin', raw); }
function makeAdminCredential(password) {
  var salt = crypto.randomBytes(16);
  var hash = crypto.scryptSync(normalizeAdminSecret(password), salt, ADMIN_SCRYPT.keylen, {
    N: ADMIN_SCRYPT.N, r: ADMIN_SCRYPT.r, p: ADMIN_SCRYPT.p, maxmem: ADMIN_SCRYPT.maxmem
  });
  return {
    version: 1, kdf: 'scrypt', N: ADMIN_SCRYPT.N, r: ADMIN_SCRYPT.r, p: ADMIN_SCRYPT.p,
    salt: salt.toString('hex'), hash: hash.toString('hex'), updatedAt: Date.now()
  };
}
function writeAdminCredential(rec) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  var tmp = ADMIN_CRED_FILE + '.' + process.pid + '.tmp';
  var fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(rec) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, ADMIN_CRED_FILE); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (ignored) { } throw e; }
  try { fs.chmodSync(ADMIN_CRED_FILE, 0o600); } catch (e) { }
}
function writeAccessCredentials(records) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  var tmp = ACCESS_CRED_FILE + '.' + process.pid + '.tmp';
  var fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ version: 1, updatedAt: Date.now(), records: records }) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, ACCESS_CRED_FILE); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (ignored) { } throw e; }
  try { fs.chmodSync(ACCESS_CRED_FILE, 0o600); } catch (e) { }
}
function resetAdminPassword(body, res, req) {
  /* 重置属于高危操作：必须已有真实管理员会话，并再次证明持有当前密码或最高管理密钥。 */
  if (!adminOk(req)) {
    return json(res, 403, { ok: false, code: 'SESSION_REQUIRED', msg: '管理员会话已失效，请重新登录后再重置' });
  }
  if (adminBlocked(req)) return json(res, 429, { ok: false, msg: '尝试次数过多，请 15 分钟后再试' });
  var proof = normalizeAdminSecret(body && body.proof);
  var nextRaw = body && typeof body.newPassword === 'string' ? body.newPassword : '';
  if (!proof) return json(res, 400, { ok: false, code: 'PROOF_REQUIRED', msg: '请输入当前管理员密码或最高管理解锁密钥' });
  var policyError = adminPasswordPolicy(nextRaw);
  if (policyError) return json(res, 400, { ok: false, code: 'WEAK_PASSWORD', msg: policyError });
  if (!adminProofValid(proof)) {
    adminMarkFail(req);
    return json(res, 403, { ok: false, code: 'PROOF_INVALID', msg: '当前管理员密码或最高管理解锁密钥不正确' });
  }
  var rec;
  try {
    rec = makeAdminCredential(normalizeAdminSecret(nextRaw));
    writeAdminCredential(rec);
  } catch (e) {
    console.error('[cy-web] admin credential write failed: ' + (e && e.code || 'EIO'));
    return json(res, 500, { ok: false, code: 'CRED_WRITE_FAILED', msg: '新密码保存失败，原密码仍然有效' });
  }
  adminCredState.loaded = true; adminCredState.missing = false; adminCredState.rec = rec; adminCredState.error = '';
  /* 所有已签发的管理员会话（含当前浏览器）立即失效；本机角色密钥不等同于此密码，保持不变。 */
  Object.keys(adminTokens).forEach(function (t) { delete adminTokens[t]; });
  delete adminFails[clientKey(req)];
  return json(res, 200, { ok: true, reset: true, msg: '管理员密码已重置，请重新登录' }, {
    'Set-Cookie': ADMIN_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
  });
}
function credentialStatusOverview() {
  var access = accessCredentialState(), admin = adminCredentialState();
  return ['admin', 'role', 'calendar', 'service'].map(function (id) {
    var custom;
    if (id === 'admin') custom = !admin.missing && !admin.error && !!admin.rec;
    else custom = !access.error && !!(access.records && access.records[id]);
    return { id: id, label: CREDENTIAL_LABELS[id], custom: custom, error: id === 'admin' ? !!admin.error : !!access.error };
  });
}
function rotateCredential(body, res, req) {
  if (!adminOk(req)) {
    return json(res, 403, { ok: false, code: 'SESSION_REQUIRED', msg: '管理员会话已失效，请重新登录后再修改凭据' });
  }
  if (adminBlocked(req)) return json(res, 429, { ok: false, msg: '尝试次数过多，请 15 分钟后再试' });
  var id = String((body && body.credential) || '');
  if (!Object.prototype.hasOwnProperty.call(CREDENTIAL_LABELS, id)) {
    return json(res, 400, { ok: false, code: 'UNKNOWN_CREDENTIAL', msg: '未知的凭据类型' });
  }
  var proof = normalizeAdminSecret(body && body.proof);
  if (!proof) return json(res, 400, { ok: false, code: 'PROOF_REQUIRED', msg: '请输入当前管理员密码或最高管理解锁密钥' });
  var access = accessCredentialState();
  if (access.error) {
    return json(res, 500, { ok: false, code: 'CRED_READ_FAILED', msg: '访问凭据存储异常，未修改任何凭据；请先由维护者检查数据文件' });
  }
  var raw = body && typeof body.newValue === 'string' ? body.newValue : '';
  var policyError = credentialPolicy(id, raw);
  if (policyError) return json(res, 400, { ok: false, code: 'WEAK_PASSWORD', msg: policyError });
  if (!adminProofValid(proof)) {
    adminMarkFail(req);
    return json(res, 403, { ok: false, code: 'PROOF_INVALID', msg: '当前管理员密码或最高管理解锁密钥不正确' });
  }
  var normalized = normalizedCredentialValue(id, raw), rec;
  try {
    rec = makeAdminCredential(normalized);
    if (id === 'admin') {
      writeAdminCredential(rec);
      adminCredState.loaded = true; adminCredState.missing = false; adminCredState.rec = rec; adminCredState.error = '';
    } else {
      var next = Object.create(null);
      Object.keys(access.records || {}).forEach(function (key) { next[key] = access.records[key]; });
      next[id] = rec;
      writeAccessCredentials(next);
      accessCredState.loaded = true; accessCredState.missing = false; accessCredState.error = ''; accessCredState.records = next;
    }
  } catch (e) {
    console.error('[cy-web] credential write failed: ' + (e && e.code || 'EIO'));
    return json(res, 500, { ok: false, code: 'CRED_WRITE_FAILED', msg: '新密码保存失败，原密码仍然有效' });
  }
  var revoke = id === 'admin' || id === 'role';
  if (revoke) Object.keys(adminTokens).forEach(function (t) { delete adminTokens[t]; });
  delete adminFails[clientKey(req)];
  var messages = {
    admin: '管理员登录密码已修改，请重新登录',
    role: '最高管理解锁密钥已修改，请重新解锁',
    calendar: '行事历审核密钥已修改，旧密钥立即失效',
    service: '客服密钥已修改，旧密钥立即失效'
  };
  var out = { ok: true, credential: id, sessionsRevoked: revoke, msg: messages[id] };
  if (revoke) return json(res, 200, out, { 'Set-Cookie': ADMIN_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  return json(res, 200, out);
}
function handleAdmin(body, res, req) {
  var action = String((body && body.action) || '');
  if (action === 'status') {
    var on = adminOk(req);
    return json(res, 200, { ok: true, admin: on, name: on ? ADMIN_NAME : '' });
  }
  if (action === 'logout') {
    var old = cookieMap(req)[ADMIN_COOKIE];
    if (old) delete adminTokens[old];
    return json(res, 200, { ok: true, admin: false }, {
      'Set-Cookie': ADMIN_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
    });
  }
  if (action === 'resetPassword') return resetAdminPassword(body, res, req);
  if (action === 'rotateCredential') return rotateCredential(body, res, req);
  if (action === 'credentialStatus') {
    if (!adminOk(req)) return json(res, 403, { ok: false, code: 'SESSION_REQUIRED', msg: '请先登录管理员' });
    return json(res, 200, { ok: true, items: credentialStatusOverview() });
  }
  if (action === 'login') {
    if (adminBlocked(req)) return json(res, 429, { ok: false, msg: '尝试次数过多，请 15 分钟后再试' });
    var n = String((body && body.name) || '').trim();
    var k = normalizeAdminSecret(body && body.key);
    /* 名称与密钥必须同时正确；不区分哪一项出错，避免账号枚举。 */
    if (!hashEqual(n, ADMIN_NAME_HASH) || !adminPasswordMatches(k)) {
      adminMarkFail(req);
      return json(res, 403, { ok: false, msg: '管理员名称或密钥不正确' });
    }
    delete adminFails[clientKey(req)];
    return issueAdmin(res, ADMIN_NAME);
  }
  /* 本机最高管理密钥换发管理员会话：与管理员登录等价，但只需一把最高管理密钥。
   * 用于「最高管理一次解锁、全部功能可用」（行事历审核 / 客服 / 公屏管理等）。 */
  if (action === 'loginWithRoleKey') {
    if (adminBlocked(req)) return json(res, 429, { ok: false, msg: '尝试次数过多，请 15 分钟后再试' });
    var rk = normalizeAdminSecret(body && body.key);
    if (!roleKeyMatches(rk)) {
      adminMarkFail(req);
      return json(res, 403, { ok: false, msg: '最高管理密钥不正确' });
    }
    delete adminFails[clientKey(req)];
    return issueAdmin(res, '最高管理');
  }
  return json(res, 400, { ok: false, msg: '未知操作' });
}

function text(res, code, msg) {
  var buf = Buffer.from(msg, 'utf8');
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
}

function readBody(req, cb, limit) {
  limit = Number(limit) > 0 ? Number(limit) : MAX_BODY;
  var chunks = [], size = 0, tooBig = false;
  req.on('data', function (c) {
    size += c.length;
    if (size > limit) tooBig = true; else chunks.push(c);
  });
  req.on('end', function () {
    if (tooBig) { var e1 = new Error('请求体过大（上限 ' + Math.max(1, Math.round(limit / 1024 / 1024)) + ' MB）'); e1.status = 413; return cb(e1); }
    try {
      var v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!v || typeof v !== 'object' || Array.isArray(v)) { var e2 = new Error('请求体必须是 JSON 对象'); e2.status = 400; return cb(e2); }
      cb(null, v);
    } catch (e) { var e3 = new Error('JSON 解析失败'); e3.status = 400; cb(e3); }
  });
  req.on('error', function (e) { cb(e); });
}

/* ---------- 通用 JSON 文件读写（原子写，与 state.json 同策略） ---------- */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJson(file, obj) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { }
  var tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);
}

/* ---------- 客服反馈 ---------- */
function serviceOk(key) {
  try {
    return accessCredentialMatches('service', key == null ? '' : key);
  } catch (e) { return false; }
}
function feedbackItems() {
  var j = readJson(FEEDBACK_FILE, { items: [] });
  return (j && Array.isArray(j.items)) ? j.items : [];
}
function handleFeedback(body, res, req) {
  var action = String((body && body.action) || 'submit');
  var items = feedbackItems();
  if (action === 'submit') {
    var text = String((body && body.text) || '').trim().slice(0, 1000);
    if (!text) return json(res, 400, { ok: false, msg: '反馈内容不能为空' });
    var item = {
      id: 'F' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      text: text,
      contact: String((body && body.contact) || '').trim().slice(0, 80),
      from: String((body && body.from) || '匿名').slice(0, 40),
      at: Date.now(), status: 'open'
    };
    items.push(item);
    /* 数据保留原则：反馈不按条数自动淘汰，仅人工删除可移除 */
    try { writeJson(FEEDBACK_FILE, { items: items }); }
    catch (e) { return json(res, 500, { ok: false, msg: '反馈写入失败' }); }
    return json(res, 200, { ok: true, item: item });
  }
  if (!adminOk(req) && !serviceOk(body && body.key)) return json(res, 403, { ok: false, msg: '客服校验未通过' });
  if (action === 'list') return json(res, 200, { ok: true, items: items });
  if (action === 'status') {
    var f = items.filter(function (x) { return x && x.id === body.id; })[0];
    if (!f) return json(res, 404, { ok: false, msg: '反馈不存在' });
    f.status = body.status === 'done' ? 'done' : 'open';
    try { writeJson(FEEDBACK_FILE, { items: items }); }
    catch (e) { return json(res, 500, { ok: false, msg: '反馈写入失败' }); }
    return json(res, 200, { ok: true, item: f });
  }
  return json(res, 400, { ok: false, msg: '未知操作' });
}

/* ---------- 项目组会议 ---------- */
function roomMap() {
  var j = readJson(ROOMS_FILE, { rooms: {} });
  return (j && j.rooms && typeof j.rooms === 'object') ? j.rooms : {};
}
/* 0000 为长期房间，始终存在且不参与号池。
 * 数据保留原则：房间不再按空闲时间自动回收，仅会议发起人人工关闭（close）才释放。 */
function sweepRooms(rooms) {
  var now = Date.now(), changed = false;
  if (!rooms[PERMANENT_ROOM]) {
    rooms[PERMANENT_ROOM] = {
      no: PERMANENT_ROOM, owner: '', permanent: true,
      createdAt: now, lastAt: now, seq: 0, messages: []
    };
    changed = true;
  }
  return changed;
}
function freeRoomNos(rooms) {
  var out = [];
  for (var i = 1; i <= 9999; i++) {
    var no = ('000' + i).slice(-4);
    if (!rooms[no]) out.push(no);
  }
  return out;
}
function roomPublic(r) {
  return {
    no: r.no, owner: r.owner || '', permanent: !!r.permanent,
    seq: num(r.seq), createdAt: num(r.createdAt), lastAt: num(r.lastAt),
    messages: Array.isArray(r.messages) ? r.messages : []
  };
}
function validRoomNo(v) { return /^\d{4}$/.test(String(v || '')); }
function handleRoom(body, res) {
  var rooms = roomMap(), now = Date.now();
  if (sweepRooms(rooms)) writeJson(ROOMS_FILE, { rooms: rooms });
  var action = String((body && body.action) || '');
  var no = String((body && body.no) || '');

  if (action === 'list') {
    var list = Object.keys(rooms).map(function (k) {
      return { no: k, permanent: !!rooms[k].permanent, lastAt: num(rooms[k].lastAt) };
    }).sort(function (a, b) { return a.no.localeCompare(b.no); });
    return json(res, 200, { ok: true, rooms: list, free: freeRoomNos(rooms).length });
  }
  if (action === 'create') {
    if (String(body.mode || '') === 'random') {
      var pool = freeRoomNos(rooms);
      if (!pool.length) return json(res, 409, { ok: false, msg: '房间号已用完，请稍后再试' });
      no = pool[Math.floor(Math.random() * pool.length)];
    }
    if (!validRoomNo(no)) return json(res, 400, { ok: false, msg: '房间号必须是 4 位数字' });
    if (rooms[no]) return json(res, 409, { ok: false, msg: '该房间号已被使用，请换一个或直接加入' });
    rooms[no] = {
      no: no, owner: String(body.owner || ''), permanent: false,
      createdAt: now, lastAt: now, seq: 0, messages: []
    };
    writeJson(ROOMS_FILE, { rooms: rooms });
    return json(res, 200, { ok: true, room: roomPublic(rooms[no]), free: freeRoomNos(rooms).length });
  }
  if (action === 'join' || action === 'pull' || action === 'send' || action === 'close') {
    if (!validRoomNo(no)) return json(res, 400, { ok: false, msg: '房间号必须是 4 位数字' });
    var r = rooms[no];
    if (!r) return json(res, 404, { ok: false, msg: '房间不存在或会议已结束' });
    if (action === 'join') return json(res, 200, { ok: true, room: roomPublic(r) });
    if (action === 'pull') {
      r.lastAt = now;                       // 心跳：表示该房间仍有人在使用
      var since = num(body.since);
      var msgs = (r.messages || []).filter(function (m) { return num(m.seq) > since; });
      writeJson(ROOMS_FILE, { rooms: rooms });
      return json(res, 200, { ok: true, seq: num(r.seq), messages: msgs, alive: true });
    }
    if (action === 'send') {
      var type = body.type === 'file' ? 'file' : 'text';
      var m = {
        seq: num(r.seq) + 1, at: now,
        from: String(body.from || '成员').slice(0, 40),
        cid: String(body.cid || '').slice(0, 40),
        type: type
      };
      if (type === 'file') {
        m.file = {
          key: String(body.key || '').slice(0, 80),
          name: String(body.name || '文件').slice(0, 120),
          size: num(body.size)
        };
        if (!KEY_RE.test(m.file.key)) return json(res, 400, { ok: false, msg: '非法文件 key' });
      } else {
        m.text = String(body.text || '').slice(0, 2000);
        if (!m.text.trim()) return json(res, 400, { ok: false, msg: '消息不能为空' });
      }
      r.seq = m.seq; r.lastAt = now;
      r.messages = (r.messages || []).concat([m]);
      writeJson(ROOMS_FILE, { rooms: rooms });
      return json(res, 200, { ok: true, message: m });
    }
    if (action === 'close') {
      if (r.permanent) return json(res, 403, { ok: false, msg: '0000 为长期房间，不能关闭' });
      if (!r.owner || String(body.owner || '') !== r.owner) {
        return json(res, 403, { ok: false, msg: '仅会议发起人可关闭房间' });
      }
      delete rooms[no];
      writeJson(ROOMS_FILE, { rooms: rooms });
      return json(res, 200, { ok: true, released: no, free: freeRoomNos(rooms).length });
    }
  }
  return json(res, 400, { ok: false, msg: '未知操作' });
}

/* ---------- 世界公屏：所有人可见的公共频道 ----------
 * 独立 world.json，与报销数据、会议室数据完全隔离。
 * 文件本体仍存 data/files/，消息里只保存 key / name / size / mime。 */
var WORLD_TYPES = { text: 1, image: 1, video: 1, file: 1, sticker: 1 };
function worldData() {
  var j = readJson(WORLD_FILE, { seq: 0, messages: [] });
  return {
    seq: num(j && j.seq),
    messages: (j && Array.isArray(j.messages)) ? j.messages : [],
    /* 删除墓碑：被删消息 seq → 删除事件 seq（与消息共用单调递增时钟），
     * 让所有设备通过增量 pull 感知删除，与报销 tombs 同一思路。 */
    tombs: (j && j.tombs && typeof j.tombs === 'object' && !Array.isArray(j.tombs)) ? j.tombs : {}
  };
}
function handleWorld(body, res, req) {
  var action = String((body && body.action) || '');
  var d = worldData();
  if (action === 'pull') {
    var since = num(body && body.since);
    var removed = Object.keys(d.tombs).filter(function (k) {
      return num(d.tombs[k]) > since;
    }).map(Number);
    return json(res, 200, {
      ok: true, seq: d.seq, total: d.messages.length, removed: removed,
      messages: d.messages.filter(function (m) { return num(m && m.seq) > since; })
    });
  }
  if (action === 'remove') {
    if (!adminOk(req)) return json(res, 403, { ok: false, msg: '仅管理员可删除公屏内容' });
    var raw = Array.isArray(body && body.seqs) ? body.seqs : [];
    var set = {};
    raw.forEach(function (x) { var s = num(x); if (s > 0) set[s] = 1; });
    var wanted = Object.keys(set).map(Number);
    if (!wanted.length) return json(res, 400, { ok: false, msg: '未指定要删除的消息' });
    if (wanted.length > 300) return json(res, 400, { ok: false, msg: '单次最多删除 300 条' });
    var hit = d.messages.filter(function (m) { return set[num(m && m.seq)]; });
    if (!hit.length) return json(res, 404, { ok: false, msg: '消息不存在或已被删除' });
    d.seq += 1;                                   // 删除事件推进全局时钟
    hit.forEach(function (m) { d.tombs[String(num(m.seq))] = d.seq; });
    d.messages = d.messages.filter(function (m) { return !set[num(m && m.seq)]; });
    /* 数据保留原则：删除墓碑不再按数量淘汰，长期保留以确保各端同步删除状态 */
    try { writeJson(WORLD_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '删除写入失败' }); }
    /* 仅清理不再被任何消息引用的公屏附件本体，绝不触碰报销材料与行事历附件 */
    var used = {};
    d.messages.forEach(function (m) { if (m && m.file && m.file.key) used[m.file.key] = 1; });
    hit.forEach(function (m) {
      var k = m && m.file && m.file.key;
      if (k && /^wm[A-Za-z0-9_-]+$/.test(k) && !used[k]) {
        try { fs.unlinkSync(path.join(FILES_DIR, k + '.bin')); } catch (e) { }
      }
    });
    return json(res, 200, { ok: true, removed: hit.length, seq: d.seq });
  }
  if (action === 'send') {
    var type = String((body && body.type) || 'text');
    if (!WORLD_TYPES[type]) return json(res, 400, { ok: false, msg: '不支持的消息类型' });
    var m = {
      seq: d.seq + 1, at: Date.now(),
      from: String((body && body.from) || '游客').slice(0, 40),
      cid: String((body && body.cid) || '').slice(0, 40),
      type: type
    };
    var f = (body && body.file) || {};
    var hasFile = !!f.key;
    if (type === 'text' || (type === 'sticker' && !hasFile)) {
      m.text = String((body && body.text) || '').slice(0, 2000);
      if (!m.text.trim()) return json(res, 400, { ok: false, msg: '消息不能为空' });
    } else {
      var key = String(f.key || '');
      if (!KEY_RE.test(key)) return json(res, 400, { ok: false, msg: '非法文件 key' });
      var mime = String(f.mime || 'application/octet-stream').slice(0, 80);
      m.file = {
        key: key, name: String(f.name || '文件').slice(0, 120),
        size: num(f.size), mime: ALLOW_MIME.test(mime) ? mime : 'application/octet-stream'
      };
      if (body && body.text) m.text = String(body.text).slice(0, 2000);
    }
    d.seq = m.seq;
    d.messages = d.messages.concat([m]);
    try { writeJson(WORLD_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '消息写入失败' }); }
    return json(res, 200, { ok: true, message: m });
  }
  return json(res, 400, { ok: false, msg: '未知操作' });
}

/* ---------- 行事历：提交 / 审核（与报销完全独立的数据域） ----------
 * 流程：待受理(pending) → 通过(approved) 或 驳回(rejected)，驳回必须附理由。
 * 附件独立存 data/calendar-files/，不进入报销材料仓库。
 * 删除仅允许已通过 / 已驳回的项目，且必须凭审核密钥。 */
function calOk(key) {
  try {
    return accessCredentialMatches('calendar', key == null ? '' : key);
  } catch (e) { return false; }
}
function calData() {
  var j = readJson(CAL_FILE, { rev: 0, items: [] });
  return {
    rev: num(j && j.rev),
    items: (j && Array.isArray(j.items)) ? j.items : []
  };
}
function calFind(d, id) {
  return d.items.filter(function (x) { return x && String(x.id) === String(id); })[0];
}
/* ============================================================
 * 学生会行事历配套材料：分片上传 → 规范校验 → 原样落盘 → 汇总 / 批量导出
 * 权限：list / chunk / commit / abort 对所有负责人开放；
 *       remove / exportAll 需行事历审核密钥或管理员会话。
 * ============================================================ */
var CRC_TABLE = (function () {
  var t = new Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crcUpdate(crc, buf) {
  for (var i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return crc >>> 0;
}
function crcBuf(buf) { return (crcUpdate(0xFFFFFFFF, buf) ^ 0xFFFFFFFF) >>> 0; }
/* 合法 DOS 时间戳：2020-01-01 00:00:00。
 * 旧实现未写 time/date 字段（全 0），即 1980-00-00 —— 月/日非法，违反 APPNOTE，
 * 导致 Windows 资源管理器 / WinRAR 严格模式 / 手机解压判定「压缩包损坏、打不开」。 */
var ZIP_DOS_TIME = 0;                          // 00:00:00
var ZIP_DOS_DATE = (40 << 9) | (1 << 5) | 1;   // 2020-01-01
function zipIsDir(name) { return /\/$/.test(String(name || '')); }
function zipLocalHead(nameBuf, crc, size) {
  var b = Buffer.alloc(30 + nameBuf.length);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4);            // version needed
  b.writeUInt16LE(0x0800, 6);        // flags: UTF-8 文件名
  b.writeUInt16LE(0, 8);             // method: 0 = store
  b.writeUInt16LE(ZIP_DOS_TIME, 10); // mod time（合法值）
  b.writeUInt16LE(ZIP_DOS_DATE, 12); // mod date（合法值）
  b.writeUInt32LE(crc >>> 0, 14); b.writeUInt32LE(size >>> 0, 18); b.writeUInt32LE(size >>> 0, 22);
  b.writeUInt16LE(nameBuf.length, 26); b.writeUInt16LE(0, 28); nameBuf.copy(b, 30);
  return b;
}
function zipCentralHead(nameBuf, crc, size, offset) {
  var b = Buffer.alloc(46 + nameBuf.length);
  var isDir = zipIsDir(nameBuf.toString('utf8'));
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(20, 4);            // version made by
  b.writeUInt16LE(20, 6);            // version needed
  b.writeUInt16LE(0x0800, 8);        // flags: UTF-8 文件名
  b.writeUInt16LE(0, 10);            // method: 0 = store
  b.writeUInt16LE(ZIP_DOS_TIME, 12); // mod time（合法值）
  b.writeUInt16LE(ZIP_DOS_DATE, 14); // mod date（合法值）
  b.writeUInt32LE(crc >>> 0, 16); b.writeUInt32LE(size >>> 0, 20); b.writeUInt32LE(size >>> 0, 24);
  b.writeUInt16LE(nameBuf.length, 28);
  b.writeUInt16LE(0, 30);            // extra len
  b.writeUInt16LE(0, 32);            // comment len
  b.writeUInt16LE(0, 34);            // disk number start
  b.writeUInt16LE(0, 36);            // internal attrs
  b.writeUInt32LE(isDir ? 0x41ED0010 : 0x81A40000, 38); // 外部属性：目录 0755+DIR / 文件 0644
  b.writeUInt32LE(offset >>> 0, 42); nameBuf.copy(b, 46);
  return b;
}
function zipEnd(count, cdSize, cdStart) {
  var b = Buffer.alloc(22);
  b.writeUInt32LE(0x06054b50, 0);
  b.writeUInt16LE(count, 8); b.writeUInt16LE(count, 10);
  b.writeUInt32LE(cdSize >>> 0, 12); b.writeUInt32LE(cdStart >>> 0, 16);
  return b;
}
function calMatData() {
  var j = readJson(CAL_MAT_FILE, { rev: 0, items: [] });
  return { rev: num(j && j.rev), items: (j && Array.isArray(j.items)) ? j.items : [] };
}
function calMatAllowed(req, key) { return adminOk(req) || calOk(key); }
function calMatSafe(v, n) {
  return String(v == null ? '' : v).replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/^\.+/, '').slice(0, n || 60) || '未命名';
}
function calMatFilePath(key) { return path.join(CAL_MAT_DIR, key + '.bin'); }
function calMatPartPath(up) { return path.join(CAL_MAT_PART_DIR, up + '.part'); }
function calMatMetaPath(up) { return path.join(CAL_MAT_PART_DIR, up + '.json'); }
function calMatClean(up) {
  [calMatPartPath(up), calMatMetaPath(up)].forEach(function (p) {
    try { fs.unlinkSync(p); } catch (e) { }
  });
}
function calMatStamp(t) {
  var d = new Date(Number(t) || Date.now());
  function p(n) { return n < 10 ? '0' + n : String(n); }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* 学期末批量导出：仅导出材料本体（图片/文件），按「提交部门（项目）」分组，部门内再按四类分别归档。
 * dept 为空 → 一个总 ZIP，顶层按部门分文件夹，部门内按「人员名单 / 活动照片 / 策划案 / 其他」分文件夹；
 * dept 指定 → 只导出该部门的一个 ZIP（各部门可单独导出）。
 * ZIP 内不附带任何清单 / 说明文本文件，只保留分类文件夹与上传的原始文件。
 * 预检阶段逐份重算 CRC 与 SHA-256，全部与上传时一致才开始写 ZIP，绝不产出残缺包。 */
async function calMatExport(res, items, dept) {
  var wantDept = String(dept || '').trim();
  var picked = wantDept
    ? items.filter(function (it) { return (String(it.dept || '').trim() || '未填写') === wantDept; })
    : items.slice();
  if (!picked.length) {
    return json(res, 409, {
      ok: false,
      msg: wantDept ? ('「' + wantDept + '」暂无已收集的材料，无法导出') : '暂无已收集的配套材料，无法导出'
    });
  }
  var root = wantDept ? (calMatSafe(wantDept, 30) + '_配套材料_学期末导出/') : '行事历配套材料_学期末导出/';
  var entries = [], dirs = {}, bad = [], folderNo = 0;
  dirs[root] = 1;

  for (var i = 0; i < picked.length; i++) {
    var it = picked[i] || {}, key = String(it.key || '');
    var label = SPEC.exportName(it);
    if (!CAL_MAT_KEY_RE.test(key)) { bad.push('第 ' + (i + 1) + ' 份记录的文件标识不合法'); continue; }
    var file = calMatFilePath(key), st;
    try { st = fs.statSync(file); }
    catch (e) { bad.push('第 ' + (i + 1) + ' 份「' + (it.name || '') + '」的文件本体缺失'); continue; }
    if (st.size !== num(it.size)) {
      bad.push('第 ' + (i + 1) + ' 份「' + (it.name || '') + '」大小与记录不符（记录 ' + it.size + ' / 实际 ' + st.size + '）');
      continue;
    }
    var crc = 0xFFFFFFFF, hash = crypto.createHash('sha256'), read = 0;
    try {
      for await (var chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) {
        crc = crcUpdate(crc, chunk); hash.update(chunk); read += chunk.length;
      }
    } catch (e) { bad.push('第 ' + (i + 1) + ' 份「' + (it.name || '') + '」读取失败'); continue; }
    crc = (crc ^ 0xFFFFFFFF) >>> 0;
    var sha = hash.digest('hex');
    if (read !== st.size) { bad.push('第 ' + (i + 1) + ' 份「' + (it.name || '') + '」读取长度不足'); continue; }
    if (it.sha256 && sha !== it.sha256) {
      bad.push('第 ' + (i + 1) + ' 份「' + (it.name || '') + '」校验值不匹配（文件可能已损坏）');
      continue;
    }
    folderNo++;
    var idx = folderNo < 10 ? '0' + folderNo : String(folderNo);
    var deptSafe = calMatSafe(String(it.dept || '').trim() || '未填写', 24);
    var catFolder = label + '/';
    var deptFolder = wantDept ? '' : (root + deptSafe + '/');
    if (deptFolder && !dirs[deptFolder]) { dirs[deptFolder] = 1; entries.push({ name: deptFolder, data: Buffer.alloc(0), size: 0, crc: 0 }); }
    var bucket = (wantDept ? root : deptFolder) + catFolder;
    if (!dirs[bucket]) { dirs[bucket] = 1; entries.push({ name: bucket, data: Buffer.alloc(0), size: 0, crc: 0 }); }
    var folder = bucket + idx + '_' + calMatSafe(it.from || '未登记', 32) + '_' + calMatSafe(it.id || key, 24) + '/';
    var outName = folder + calMatSafe(it.name || '材料', 120);
    entries.push({ name: folder, data: Buffer.alloc(0), size: 0, crc: 0 });
    entries.push({ name: outName, file: file, size: st.size, crc: crc });
  }
  if (bad.length) {
    return json(res, 409, { ok: false, msg: '导出已中止（避免产出不完整压缩包）：' + bad.slice(0, 5).join('；') });
  }
  // 仅导出材料本体（图片/文件），按「部门 → 四类」分文件夹；不附带任何清单/说明文本。
  var all = [{ name: root, data: Buffer.alloc(0), size: 0, crc: 0 }].concat(entries);

  var d = new Date(), mm = d.getMonth() + 1, dd = d.getDate();
  var stamp = '' + d.getFullYear() + (mm < 10 ? '0' + mm : mm) + (dd < 10 ? '0' + dd : dd);
  var fname = (wantDept ? calMatSafe(wantDept, 30) + '_配套材料' : '行事历配套材料') + '_学期末_' + stamp + '_' + picked.length + '份.zip';
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  var off = 0, cd = [];
  for (var n = 0; n < all.length; n++) {
    var e = all[n], nb = Buffer.from(e.name, 'utf8'), start = off;
    res.write(zipLocalHead(nb, e.crc, e.size)); off += 30 + nb.length;
    if (e.data) { res.write(e.data); off += e.data.length; }
    else if (e.file) {
      try {
        for await (var part of fs.createReadStream(e.file, { highWaterMark: 256 * 1024 })) {
          if (!res.write(part)) await new Promise(function (r) { res.once('drain', r); });
        }
      } catch (err) { res.end(); return; }
      off += e.size;
    }
    cd.push(zipCentralHead(nb, e.crc, e.size, start));
  }
  var cdSize = 0;
  for (var c = 0; c < cd.length; c++) { res.write(cd[c]); cdSize += cd[c].length; }
  res.write(zipEnd(cd.length, cdSize, off));
  res.end();
}

function handleCalendarMaterial(body, res, req) {
  var action = String((body && body.action) || '');
  var now = Date.now();

  if (action === 'list') {
    var d0 = calMatData();
    return json(res, 200, { ok: true, rev: d0.rev, items: d0.items });
  }
  if (action === 'chunk') {
    var up = String((body && body.uploadId) || '');
    if (!CAL_MAT_UP_RE.test(up)) return json(res, 400, { ok: false, msg: '非法上传标识' });
    var idx = num(body && body.index);
    var raw;
    try { raw = Buffer.from(String((body && body.data) || ''), 'base64'); }
    catch (e) { return json(res, 400, { ok: false, msg: '分片数据解码失败' }); }
    if (!raw.length || raw.length > CAL_MAT_PART_MAX) return json(res, 400, { ok: false, msg: '分片大小不合法' });
    try { fs.mkdirSync(CAL_MAT_PART_DIR, { recursive: true }); }
    catch (e) { return json(res, 500, { ok: false, msg: '创建上传目录失败' }); }
    var meta = readJson(calMatMetaPath(up), { next: 0, size: 0, createdAt: now });
    if (num(meta.next) !== idx) {
      calMatClean(up);
      return json(res, 409, { ok: false, msg: '分片序号不连续，请重新上传' });
    }
    if (num(meta.size) + raw.length > CAL_MAT_FILE_MAX) {
      calMatClean(up);
      return json(res, 400, { ok: false, msg: '单个文件超过 300 MB 上限' });
    }
    try { fs.appendFileSync(calMatPartPath(up), raw); }
    catch (e) { return json(res, 500, { ok: false, msg: '分片写入失败' }); }
    meta.next = idx + 1; meta.size = num(meta.size) + raw.length; meta.createdAt = now;
    try { writeJson(calMatMetaPath(up), meta); }
    catch (e) { calMatClean(up); return json(res, 500, { ok: false, msg: '分片状态写入失败' }); }
    return json(res, 200, { ok: true, next: meta.next, size: meta.size });
  }
  if (action === 'abort') {
    var ab = String((body && body.uploadId) || '');
    if (CAL_MAT_UP_RE.test(ab)) calMatClean(ab);
    return json(res, 200, { ok: true });
  }
  if (action === 'commit') {
    var cid = String((body && body.uploadId) || '');
    if (!CAL_MAT_UP_RE.test(cid)) return json(res, 400, { ok: false, msg: '非法上传标识' });
    var mt = readJson(calMatMetaPath(cid), null);
    if (!mt || num(mt.next) < 1) return json(res, 409, { ok: false, msg: '上传数据不完整，请重新上传' });
    var name = String((body && body.name) || '').slice(0, 160);
    var category = String((body && body.category) || '');
    var planType = String((body && body.planType) || '').slice(0, 20);
    var full;
    try { full = fs.readFileSync(calMatPartPath(cid)); }
    catch (e) { calMatClean(cid); return json(res, 409, { ok: false, msg: '上传数据已丢失，请重新上传' }); }
    if (full.length !== num(body && body.size) || full.length !== num(mt.size)) {
      calMatClean(cid);
      return json(res, 400, { ok: false, msg: '文件长度与上传记录不一致，请重新上传' });
    }
    /* 服务端权威校验：类别、策划案三选一、扩展名、空文件、上限、ZIP 文件头 */
    var chk = SPEC.checkOne(category, planType, name, full.length, full);
    if (!chk.ok) { calMatClean(cid); return json(res, 400, chk); }
    var key = 'cm' + now.toString(36) + crypto.randomBytes(4).toString('hex');
    try {
      fs.mkdirSync(CAL_MAT_DIR, { recursive: true });
      fs.renameSync(calMatPartPath(cid), calMatFilePath(key));
    } catch (e) { calMatClean(cid); return json(res, 500, { ok: false, msg: '材料落盘失败' }); }
    var d = calMatData();
    var item = {
      id: 'CM' + now.toString(36) + Math.random().toString(36).slice(2, 8),
      key: key, name: name, size: full.length,
      category: chk.category, planType: category === 'plan' ? planType : '',
      from: String((body && body.from) || '').trim().slice(0, 40) || '未登记',
      dept: String((body && body.dept) || '').trim().slice(0, 40),
      cid: String((body && body.clientId) || '').slice(0, 40),
      sha256: crypto.createHash('sha256').update(full).digest('hex'),
      createdAt: now
    };
    d.items.push(item);
    /* 数据保留原则：配套材料不按条数自动淘汰，仅人工删除可移除 */
    d.rev += 1;
    try { writeJson(CAL_MAT_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '汇总数据写入失败' }); }
    try { fs.unlinkSync(calMatMetaPath(cid)); } catch (e) { }
    return json(res, 200, { ok: true, rev: d.rev, item: item });
  }
  if (action === 'remove') {
    if (!calMatAllowed(req, body && body.key)) return json(res, 403, { ok: false, msg: '行事历审核密钥不正确' });
    var ids = Array.isArray(body && body.ids) ? body.ids.map(String) : [];
    if (!ids.length) return json(res, 400, { ok: false, msg: '未指定要删除的材料' });
    var d2 = calMatData(), removed = 0, gone = [];
    d2.items = d2.items.filter(function (it) {
      if (ids.indexOf(String(it.id)) < 0) return true;
      if (CAL_MAT_KEY_RE.test(String(it.key))) gone.push(it.key);
      removed++; return false;
    });
    if (!removed) return json(res, 404, { ok: false, msg: '没有找到对应的材料' });
    d2.rev += 1;
    try { writeJson(CAL_MAT_FILE, d2); }
    catch (e) { return json(res, 500, { ok: false, msg: '删除结果写入失败' }); }
    gone.forEach(function (k) {
      var p = calMatFilePath(k);
      try {
        /* Windows 上文件可能刚被扫描/读取占用，带重试删除，避免留下孤儿本体 */
        if (fs.rmSync) fs.rmSync(p, { force: true, maxRetries: 4, retryDelay: 120 });
        else fs.unlinkSync(p);
      } catch (e) {
        try { fs.unlinkSync(p); }
        catch (e2) {
          console.warn('[matrm] 材料本体删除失败：' + p + ' | rm=' + (e && e.code) + ':' + (e && e.message) +
            ' | unlink=' + (e2 && e2.code) + ':' + (e2 && e2.message));
        }
      }
    });
    return json(res, 200, { ok: true, rev: d2.rev, removed: removed });
  }
  if (action === 'exportAll') {
    if (!calMatAllowed(req, body && body.key)) return json(res, 403, { ok: false, msg: '行事历审核密钥不正确' });
    return calMatExport(res, calMatData().items, String((body && body.dept) || ''));
  }
  return json(res, 400, { ok: false, msg: '未知配套材料操作' });
}

function handleCalendar(body, res, req) {
  var action = String((body && body.action) || '');
  var d = calData(), now = Date.now();

  if (action === 'list') {
    return json(res, 200, { ok: true, rev: d.rev, items: d.items });
  }
  if (action === 'verify') {
    if (!adminOk(req) && !calOk(body && body.key)) return json(res, 403, { ok: false, msg: '行事历审核密钥不正确' });
    return json(res, 200, { ok: true });
  }
  if (action === 'putFile') {
    var key = String((body && body.key) || '');
    if (!CAL_KEY_RE.test(key)) return json(res, 400, { ok: false, msg: '非法行事历附件 key' });
    var raw;
    try { raw = Buffer.from(String((body && body.data) || ''), 'base64'); }
    catch (e) { return json(res, 400, { ok: false, msg: '附件数据解码失败' }); }
    if (!raw.length || raw.length > CAL_FILE_MAX) {
      return json(res, 400, { ok: false, msg: '附件为空或超过 15 MB 上限' });
    }
    try { fs.mkdirSync(CAL_FILES_DIR, { recursive: true }); }
    catch (e) { return json(res, 500, { ok: false, msg: '创建行事历附件目录失败' }); }
    var target = path.join(CAL_FILES_DIR, key + '.bin'), tmp = target + '.tmp';
    return fs.writeFile(tmp, raw, function (we) {
      if (we) return json(res, 500, { ok: false, msg: '附件写入失败' });
      fs.rename(tmp, target, function (re) {
        if (re) return json(res, 500, { ok: false, msg: '附件落盘失败' });
        json(res, 200, { ok: true, key: key, size: raw.length });
      });
    });
  }
  if (action === 'create') {
    var reason = String((body && body.reason) || '').trim().slice(0, 500);
    var need = String((body && body.need) || '').trim().slice(0, 1000);
    if (!reason) return json(res, 400, { ok: false, msg: '事由不能为空' });
    if (!need) return json(res, 400, { ok: false, msg: '需要不能为空' });
    var rawFiles = Array.isArray(body && body.files) ? body.files : [];
    if (rawFiles.length > 30) return json(res, 400, { ok: false, msg: '附件最多 30 份' });
    var files = [];
    for (var i = 0; i < rawFiles.length; i++) {
      var f = rawFiles[i] || {};
      if (!CAL_KEY_RE.test(String(f.key || ''))) return json(res, 400, { ok: false, msg: '非法附件 key' });
      files.push({
        key: String(f.key), name: String(f.name || '附件').slice(0, 120),
        size: num(f.size), mime: String(f.mime || '').slice(0, 80)
      });
    }
    var item = {
      id: 'C' + now.toString(36) + Math.random().toString(36).slice(2, 8),
      reason: reason, need: need,
      from: String((body && body.from) || '未登记').trim().slice(0, 40),
      dept: String((body && body.dept) || '').trim().slice(0, 40),
      cid: String((body && body.cid) || '').slice(0, 40),
      files: files,
      status: 'pending', rejectReason: '',
      createdAt: now, updatedAt: now, decidedAt: 0
    };
    d.items.push(item);
    /* 数据保留原则：行事历项目不按条数自动淘汰，仅人工删除可移除 */
    d.rev += 1;
    try { writeJson(CAL_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '行事历写入失败' }); }
    return json(res, 200, { ok: true, rev: d.rev, item: item });
  }
  if (action === 'decide') {
    if (!adminOk(req) && !calOk(body && body.key)) return json(res, 403, { ok: false, msg: '行事历审核密钥不正确' });
    var it = calFind(d, body && body.id);
    if (!it) return json(res, 404, { ok: false, msg: '项目不存在' });
    if (it.status !== 'pending') return json(res, 409, { ok: false, msg: '仅「待受理」项目可审核' });
    var dec = String((body && body.decision) || '');
    if (dec !== 'approve' && dec !== 'reject') return json(res, 400, { ok: false, msg: '未知审核操作' });
    var rr = String((body && body.reason) || '').trim().slice(0, 500);
    if (dec === 'reject' && !rr) return json(res, 400, { ok: false, msg: '驳回必须填写理由' });
    it.status = dec === 'approve' ? 'approved' : 'rejected';
    it.rejectReason = dec === 'reject' ? rr : '';
    it.decidedAt = now; it.updatedAt = now;
    d.rev += 1;
    try { writeJson(CAL_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '审核结果写入失败' }); }
    return json(res, 200, { ok: true, rev: d.rev, item: it });
  }
  /* 批量审核：对一组「待受理」项目统一通过或驳回，复用与单条相同的规则与留痕。
   * 单条 decide 保持原样，批量接口单独校验 ids（上限 200）与统一理由。 */
  if (action === 'batchDecide') {
    if (!adminOk(req) && !calOk(body && body.key)) return json(res, 403, { ok: false, msg: '行事历审核密钥不正确' });
    var bids = Array.isArray(body && body.ids) ? body.ids.map(String) : [];
    if (!bids.length) return json(res, 400, { ok: false, msg: '未指定要审核的项目' });
    if (bids.length > 200) return json(res, 400, { ok: false, msg: '单次最多审核 200 项' });
    var bdec = String((body && body.decision) || '');
    if (bdec !== 'approve' && bdec !== 'reject') return json(res, 400, { ok: false, msg: '未知审核操作' });
    var brr = String((body && body.reason) || '').trim().slice(0, 500);
    if (bdec === 'reject' && !brr) return json(res, 400, { ok: false, msg: '驳回必须填写理由' });
    var changed = 0, skipped = 0;
    for (var bi = 0; bi < bids.length; bi++) {
      var bit = calFind(d, bids[bi]);
      if (!bit || bit.status !== 'pending') { skipped++; continue; }
      bit.status = bdec === 'approve' ? 'approved' : 'rejected';
      bit.rejectReason = bdec === 'reject' ? brr : '';
      bit.decidedAt = now; bit.updatedAt = now;
      changed++;
    }
    if (!changed) return json(res, 409, { ok: false, msg: '所选项目均不可审核（仅待受理项目可审核）' });
    d.rev += 1;
    try { writeJson(CAL_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '批量审核写入失败' }); }
    return json(res, 200, { ok: true, rev: d.rev, changed: changed, skipped: skipped });
  }
  if (action === 'remove') {
    if (!adminOk(req) && !calOk(body && body.key)) return json(res, 403, { ok: false, msg: '行事历审核密钥不正确' });
    var ids = Array.isArray(body && body.ids) ? body.ids.map(String) : [];
    if (!ids.length) return json(res, 400, { ok: false, msg: '未指定要删除的项目' });
    if (ids.length > 200) return json(res, 400, { ok: false, msg: '单次最多删除 200 项' });
    var removed = 0, keys = [];
    for (var k = 0; k < ids.length; k++) {
      var x = calFind(d, ids[k]);
      if (!x || x.status === 'pending') continue;   // 待受理项目不可删除
      (x.files || []).forEach(function (f) { if (f && CAL_KEY_RE.test(String(f.key))) keys.push(f.key); });
      d.items = d.items.filter(function (y) { return String(y.id) !== ids[k]; });
      removed++;
    }
    if (!removed) return json(res, 409, { ok: false, msg: '只能删除「通过」或「已驳回」的项目' });
    d.rev += 1;
    try { writeJson(CAL_FILE, d); }
    catch (e) { return json(res, 500, { ok: false, msg: '删除结果写入失败' }); }
    keys.forEach(function (key) {
      try { fs.unlinkSync(path.join(CAL_FILES_DIR, key + '.bin')); } catch (e) { }
    });
    return json(res, 200, { ok: true, rev: d.rev, removed: removed });
  }
  return json(res, 400, { ok: false, msg: '未知行事历操作' });
}

/* ---------- 静态资源：gzip 压缩缓存 + ETag 协商缓存 ----------
 * 文本类资源（HTML/JS/CSS/JSON/SVG/webmanifest）≥1 KB 时按 Accept-Encoding 返回 gzip，
 * 首次打开可省约 70% 流量；压缩结果按「文件 + ETag」缓存在进程内，只压一次。
 * 所有静态响应带 ETag，浏览器再次打开时带 If-None-Match，未变化则返回 304 空响应。 */
var GZIP_MIN = 1024;
var GZIP_TYPES = /^(text\/|application\/(javascript|json|manifest|xml))/i;
var gzCache = Object.create(null);             // file -> { etag, gz }

function serveStatic(pathname, res, req) {
  var rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  var norm = rel.replace(/\\/g, '/');
  if (/^data\//.test(norm) || /(^|\/)\./.test(norm) || norm.indexOf('node_modules') >= 0) {
    return text(res, 403, '禁止访问');
  }
  var file = path.resolve(ROOT, rel);
  if (file !== ROOT && file.indexOf(ROOT + path.sep) !== 0) return text(res, 403, '禁止访问');
  fs.stat(file, function (serr, st) {
    if (serr || !st.isFile()) return text(res, 404, '文件不存在：' + pathname);
    fs.readFile(file, function (err, buf) {
      if (err) return text(res, 404, '文件不存在：' + pathname);
      var ctype = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      var etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
      var head = {
        'Content-Type': ctype,
        'Cache-Control': 'no-cache',
        'ETag': etag,
        'Vary': 'Accept-Encoding',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      };
      var inm = String((req && req.headers && req.headers['if-none-match']) || '');
      if (inm && inm.split(/\s*,\s*/).indexOf(etag) >= 0) {
        res.writeHead(304, head);
        return res.end();
      }
      var wantGz = /\bgzip\b/.test(String((req && req.headers && req.headers['accept-encoding']) || ''));
      if (wantGz && buf.length >= GZIP_MIN && GZIP_TYPES.test(ctype)) {
        var c = gzCache[file];
        if (!c || c.etag !== etag) {
          c = gzCache[file] = { etag: etag, gz: zlib.gzipSync(buf, { level: 6 }) };
        }
        head['Content-Encoding'] = 'gzip';
        head['Content-Length'] = c.gz.length;
        res.writeHead(200, head);
        return res.end(req.method === 'HEAD' ? undefined : c.gz);
      }
      head['Content-Length'] = buf.length;
      res.writeHead(200, head);
      res.end(req.method === 'HEAD' ? undefined : buf);
    });
  });
}

/* ---------- 写入限流与幂等：防止脚本刷写 / 网络重试重复产生修订 ---------- */
var WRITE_MAX = 90, WRITE_WINDOW = 10 * 1000;
var writeHits = Object.create(null);
var opCache = Object.create(null), OP_TTL = 10 * 60 * 1000, OP_MAX = 300;
function writeLimited(req) {
  var k = clientKey(req), now = Date.now(), r = writeHits[k];
  if (!r || now - r.first > WRITE_WINDOW) r = writeHits[k] = { first: now, count: 0 };
  r.count++;
  if (r.count % 100 === 0) {
    Object.keys(writeHits).forEach(function (x) { if (now - writeHits[x].first > WRITE_WINDOW) delete writeHits[x]; });
  }
  return r.count > WRITE_MAX;
}
function statePayload(s) {
  return { ok: true, rev: s.rev, records: s.records, announcements: s.announcements, tombs: s.tombs, updatedAt: s.updatedAt };
}
function sameOrigin(req) {
  var o = req.headers && req.headers.origin;
  if (!o || o === 'null') return !o;                // curl / 同源旧浏览器不发 Origin；null 来源拒绝
  try {
    var u = new URL(o), host = String(req.headers.host || '');
    if (!/^https?:$/.test(u.protocol)) return false;
    if (u.host === host) return true;
    /* 托管网关可能把上游 Host 改成容器内网地址。只信任本应用部署的明确公开来源，
     * 不信任客户端可自行附加的 X-Forwarded-Host。下面常量与 WorkBuddy 分享域名一致。 */
    var publicOrigins = String(process.env.CY_PUBLIC_ORIGINS || 'https://reimburse-workbench-68980.app.workbuddy.host')
      .split(',').map(function (s) { return s.trim().replace(/\/$/, ''); }).filter(Boolean);
    for (var i = 0; i < publicOrigins.length; i++) {
      try { if (new URL(publicOrigins[i]).origin === u.origin) return true; } catch (e) { }
    }
    return false;
  } catch (e) { return false; }
}

var server = http.createServer(function (req, res) {
  var pathname;
  try { pathname = decodeURIComponent(urlLib.parse(req.url).pathname || '/'); }
  catch (e) { pathname = '/'; }

  if (req.method === 'POST' && !sameOrigin(req)) {
    return json(res, 403, { ok: false, msg: '拒绝跨站写入请求' });
  }
  if (pathname.indexOf('/api/') === 0) {
    if (req.method === 'OPTIONS') return json(res, 200, { ok: true });
    if (pathname === '/api/ping') {
      var pr = readStateStrict();
      if (!pr.ok) return json(res, 503, { ok: false, msg: '服务端数据暂不可读，请联系管理员' });
      return json(res, 200, { ok: true, mode: 'shared', rev: pr.state.rev, time: Date.now() });
    }
    /* 材料 / 公屏文件本体：按 key 存取原始二进制。文件名固定 <key>.bin。
     * 展示型媒体可附带白名单内的 mime；支持 Range 以便公屏视频拖动进度。 */
    if (pathname === '/api/file' && req.method === 'GET') {
      var q = {};
      try { q = urlLib.parse(req.url, true).query || {}; } catch (e) { q = {}; }
      var fkey = String(q.key || '');
      if (!KEY_RE.test(fkey)) return json(res, 400, { ok: false, msg: '非法文件 key' });
      var want = String(q.mime || '');
      var ct = ALLOW_MIME.test(want) ? want : 'application/octet-stream';
      return fs.readFile(path.join(FILES_DIR, fkey + '.bin'), function (err, buf) {
        if (err) return json(res, 404, { ok: false, msg: '文件不存在' });
        var head = {
          'Content-Type': ct,
          'Cache-Control': 'no-store',
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer'
        };
        var rg = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
        if (rg) {
          var st = Number(rg[1]), en = rg[2] ? Number(rg[2]) : buf.length - 1;
          if (st >= buf.length) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + buf.length, 'Access-Control-Allow-Origin': '*' });
            return res.end();
          }
          en = Math.min(en, buf.length - 1);
          var part = buf.subarray(st, en + 1);
          head['Content-Length'] = part.length;
          head['Content-Range'] = 'bytes ' + st + '-' + en + '/' + buf.length;
          res.writeHead(206, head);
          return res.end(part);
        }
        head['Content-Length'] = buf.length;
        res.writeHead(200, head);
        res.end(buf);
      });
    }
    if (pathname === '/api/file' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        var key = body && body.key, data = body && body.data;
        if (!KEY_RE.test(key || '')) return json(res, 400, { ok: false, msg: '非法文件 key' });
        var raw;
        try { raw = Buffer.from(String(data || ''), 'base64'); }
        catch (e) { return json(res, 400, { ok: false, msg: '文件数据解码失败' }); }
        if (!raw.length || raw.length > MAX_FILE) {
          return json(res, 400, { ok: false, msg: '文件为空或超过 ' + Math.round(MAX_FILE / 1024 / 1024) + ' MB 上限' });
        }
        try { fs.mkdirSync(FILES_DIR, { recursive: true }); }
        catch (e) { return json(res, 500, { ok: false, msg: '创建文件目录失败' }); }
        var target = path.join(FILES_DIR, key + '.bin'), tmp = target + '.tmp';
        return fs.writeFile(tmp, raw, function (we) {
          if (we) return json(res, 500, { ok: false, msg: '文件写入失败' });
          fs.rename(tmp, target, function (re) {
            if (re) return json(res, 500, { ok: false, msg: '文件落盘失败' });
            json(res, 200, { ok: true, key: key, size: raw.length });
          });
        });
      });
    }
    if (pathname === '/api/admin' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        try { return handleAdmin(body, res, req); }
        catch (e) { return json(res, 500, { ok: false, msg: '管理员服务异常：' + e.message }); }
      });
    }
    if (pathname === '/api/feedback' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        try { return handleFeedback(body, res, req); }
        catch (e) { return json(res, 500, { ok: false, msg: '反馈服务异常：' + e.message }); }
      });
    }
    if (pathname === '/api/room' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        try { return handleRoom(body, res); }
        catch (e) { return json(res, 500, { ok: false, msg: '会议服务异常：' + e.message }); }
      });
    }
    if (pathname === '/api/world' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        try { return handleWorld(body, res, req); }
        catch (e) { return json(res, 500, { ok: false, msg: '世界公屏服务异常：' + e.message }); }
      });
    }
    /* 行事历附件：独立目录，白名单 MIME 展示，dl=1 时强制下载 */
    if (pathname === '/api/calendar/file' && req.method === 'GET') {
      var cq = {};
      try { cq = urlLib.parse(req.url, true).query || {}; } catch (e) { cq = {}; }
      var ckey = String(cq.key || '');
      if (!CAL_KEY_RE.test(ckey)) return json(res, 400, { ok: false, msg: '非法行事历附件 key' });
      return fs.readFile(path.join(CAL_FILES_DIR, ckey + '.bin'), function (err, buf) {
        if (err) return json(res, 404, { ok: false, msg: '附件不存在' });
        var cm = String(cq.mime || '');
        var head = {
          'Content-Type': ALLOW_MIME.test(cm) ? cm : 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*'
        };
        if (cq.dl) head['Content-Disposition'] = 'attachment';
        res.writeHead(200, head);
        res.end(buf);
      });
    }
    /* 学生会行事历配套材料：单份原文件取回（独立目录，绝不复用报销材料目录） */
    if (pathname === '/api/calendar/material/file' && req.method === 'GET') {
      var mq = {};
      try { mq = urlLib.parse(req.url, true).query || {}; } catch (e) { mq = {}; }
      var mk = String(mq.key || '');
      if (!CAL_MAT_KEY_RE.test(mk)) return json(res, 400, { ok: false, msg: '非法材料 key' });
      return fs.readFile(calMatFilePath(mk), function (err, buf) {
        if (err) return json(res, 404, { ok: false, msg: '材料不存在' });
        var rec = calMatData().items.filter(function (x) { return String(x && x.key) === mk; })[0] || {};
        var fn = String(rec.name || '材料');
        var ct = MIME[path.extname(fn).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': ct,
          'Content-Length': buf.length,
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fn),
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(buf);
      });
    }
    /* 学生会行事历配套材料：分片上传 / 规范校验 / 汇总 / 学期末批量导出
     * exportAll 返回二进制 ZIP，其余返回 JSON。 */
    if (pathname === '/api/calendar/material' && req.method === 'POST') {
      return readBody(req, function (err, mbody) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        Promise.resolve().then(function () { return handleCalendarMaterial(mbody, res, req); })
          .catch(function (e) {
            /* 批量导出是流式响应：一旦开始写 ZIP 就不能再改 HTTP 头 */
            if (res.headersSent) { try { res.end(); } catch (x) { } return; }
            return json(res, 500, { ok: false, msg: '配套材料服务异常：' + e.message });
          });
      });
    }
    if (pathname === '/api/calendar' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        try { return handleCalendar(body, res, req); }
        catch (e) { return json(res, 500, { ok: false, msg: '行事历服务异常：' + e.message }); }
      });
    }
    if (pathname === '/api/state' && req.method === 'GET') {
      var sr = readStateStrict();
      if (!sr.ok) return json(res, 503, { ok: false, msg: '服务端数据暂不可读，请联系管理员' });
      var s = sr.state;
      /* 轻量轮询：客户端带上自己已有的 rev，若服务端未变化只回 {unchanged:true}，
       * 不再每次把整份单据/公告重复传一遍，显著省流量、省电。不带 rev 时行为不变。 */
      var qrev = null;
      try { qrev = urlLib.parse(req.url, true).query.rev; } catch (e2) { qrev = null; }
      if (qrev !== undefined && qrev !== null && qrev !== '' && Number(qrev) === s.rev) {
        return json(res, 200, { ok: true, rev: s.rev, unchanged: true });
      }
      return json(res, 200, statePayload(s));
    }
    if (pathname === '/api/state' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, err.status || 400, { ok: false, msg: err.message });
        if (writeLimited(req)) return json(res, 429, { ok: false, msg: '操作过于频繁，请稍后再试' }, { 'Retry-After': '10' });
        var verr = validateStateBody(body);
        if (verr) return json(res, 400, { ok: false, msg: verr });
        var opId = String((req.headers['idempotency-key'] == null ? (body.opId == null ? '' : body.opId) : req.headers['idempotency-key']) || '');
        if (opId && !/^[A-Za-z0-9_.:-]{8,80}$/.test(opId)) return json(res, 400, { ok: false, msg: '幂等键格式非法' });
        var nowOp = Date.now();
        if (opId && opCache[opId] && nowOp - opCache[opId].at < OP_TTL) {
          return json(res, 200, opCache[opId].payload);
        }
        var sr2 = readStateStrict();
        if (!sr2.ok) return json(res, 503, { ok: false, msg: '服务端数据暂不可读，本次写入已取消，请联系管理员' });
        var cur = sr2.state;
        if (body.baseRev != null && Math.floor(Number(body.baseRev)) !== cur.rev) {
          return json(res, 409, Object.assign({ ok: false, conflict: true, msg: '数据已被其他设备更新，请先合并再提交' }, statePayload(cur)));
        }
        var merged;
        try { merged = mergeState(cur, body); writeState(merged); }
        catch (e2) {
          console.error('[cy-web] state write failed: ' + e2.message);
          return json(res, 500, { ok: false, msg: '服务端写入失败，原数据未被改动，请稍后重试' });
        }
        var payload = statePayload(merged);
        if (opId) {
          opCache[opId] = { at: nowOp, payload: payload };
          var ks = Object.keys(opCache);
          if (ks.length > OP_MAX) ks.sort(function (a, b) { return opCache[a].at - opCache[b].at; }).slice(0, ks.length - OP_MAX).forEach(function (k) { delete opCache[k]; });
        }
        return json(res, 200, payload);
      }, MAX_STATE_BODY);
    }
    return json(res, 404, { ok: false, msg: '未知接口' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method Not Allowed');
  serveStatic(pathname, res, req);
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('[cy-web] shared workspace listening on 0.0.0.0:' + PORT);
});
