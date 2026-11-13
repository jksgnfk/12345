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

var ROOT = __dirname;
var DATA_DIR = path.join(ROOT, 'data');
var STATE_FILE = path.join(DATA_DIR, 'state.json');
var FILES_DIR = path.join(DATA_DIR, 'files');   // 材料文件本体（跨设备按需取回）
var PORT = Number(process.env.PORT) || 3000;
var MAX_BODY = 48 * 1024 * 1024;                // 请求体上限（世界公屏视频以 base64 传输）
var MAX_FILE = 32 * 1024 * 1024;                // 单份原始字节上限
var TOMB_TTL = 120 * 24 * 3600 * 1000;
var KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
/* /api/file 允许回传的展示型媒体类型；其余一律按二进制下载，避免内联脚本风险 */
var ALLOW_MIME = /^(image\/(png|jpeg|jpg|gif|webp|bmp|avif)|video\/(mp4|webm|ogg|quicktime|x-matroska)|audio\/(mpeg|mp4|ogg|wav)|application\/(pdf|octet-stream|zip))$/i;

/* 客服反馈与项目组会议：独立的数据文件，不改动 state.json 的同步语义。
 * 服务端只保存客服密钥的 SHA-256 摘要，明文不落任何网页文件。 */
var crypto = require('crypto');
var FEEDBACK_FILE = path.join(DATA_DIR, 'feedbacks.json');
var ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
var WORLD_FILE = path.join(DATA_DIR, 'world.json');   // 世界公屏：全局唯一公共频道
var WORLD_MSG_MAX = 300;                              // 公屏保留的最新消息数
/* 行事历：独立数据文件 + 独立附件目录，绝不读写 state.json / data/files/，
 * 与报销单据、公告、墓碑等数据完全隔离，双方互不影响。
 * 审核密钥只保存 SHA-256 摘要，明文不写入任何网页文件。 */
var CAL_FILE = path.join(DATA_DIR, 'calendar.json');
var CAL_FILES_DIR = path.join(DATA_DIR, 'calendar-files');
var CAL_HASH = '2a3a51b2033e772999d6993454029f24462b9b01777d443998707c9b3fb664d8';
var CAL_KEY_RE = /^cal[A-Za-z0-9_-]{1,68}$/;
var CAL_FILE_MAX = 15 * 1024 * 1024;                  // 行事历单份附件 15 MB
var CAL_ITEM_MAX = 2000;
var SERVICE_HASH = '1de3c76bbeaa58c760fd07f1e9e48d4ca3d8e05a769a5b8984e591010a51e22d';
/* 管理员：名称与密钥只保存 SHA-256 摘要，明文不落任何网页文件、不下发浏览器。
 * 登录成功后签发 HttpOnly 会话 Cookie（令牌仅存服务端内存、仅当前浏览器有效），
 * 该会话不写入 state.json / world.json / 任何导出或同步数据。 */
var ADMIN_NAME = '雷德';
var ADMIN_NAME_HASH = 'd05eca3800a03075a54d59b00a8b481832f8122b29183fce3ca8e69ff0f7388e';
var ADMIN_KEY_HASH = 'ccfbed4b0e947875087c408415a7bd606647f3aab32720ab7c1309eaac8c49b3';
var ADMIN_COOKIE = 'cy_admin';
var ADMIN_TTL = 12 * 3600 * 1000;              // 会话有效期 12 小时
var ADMIN_TOMB_MAX = 1000;                     // 公屏删除墓碑保留上限
var adminTokens = Object.create(null);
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
var CAL_MAT_ITEM_MAX = 2000;
var PERMANENT_ROOM = '0000';
var ROOM_TTL = 6 * 3600 * 1000;      // 6 小时无活动自动释放号码
var ROOM_MSG_MAX = 200;               // 每个房间保留的最新消息数
var DEMO_REC_IDS = {
  R20261028001: 1, R20261101002: 1, R20261102003: 1,
  R20261103004: 1, R20261104005: 1, R20261105006: 1
};
function isDemoRecId(id) { return !!DEMO_REC_IDS[String(id)]; }
function isDemoAnnId(id) { return /^A_DEMO_/.test(String(id)); }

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

function readState() {
  try {
    var j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      rev: num(j.rev),
      records: Array.isArray(j.records) ? j.records : [],
      announcements: Array.isArray(j.announcements) ? j.announcements : [],
      tombs: (j.tombs && typeof j.tombs === 'object' && !Array.isArray(j.tombs)) ? j.tombs : {},
      updatedAt: num(j.updatedAt)
    };
  } catch (e) { return emptyState(); }
}

function writeState(s) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { }
  var tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

/* 记录级合并：以服务端为基准，逐条比较 updatedAt；墓碑优先于记录。 */
function mergeList(serverList, incomingList, key, tombs) {
  var map = {};
  serverList.forEach(function (r) { if (r && r[key] != null) map[String(r[key])] = r; });
  (incomingList || []).forEach(function (r) {
    if (!r || r[key] == null) return;
    var id = String(r[key]);
    if (num(tombs[id]) >= stamp(r)) return;          // 已被删除
    var cur = map[id];
    if (!cur || stamp(r) >= stamp(cur)) map[id] = r; // 新的覆盖旧的
  });
  Object.keys(map).forEach(function (id) {
    if (num(tombs[id]) >= stamp(map[id])) delete map[id];
  });
  return Object.keys(map).map(function (k) { return map[k]; });
}

function mergeState(server, body) {
  var tombs = {}, cut = Date.now() - TOMB_TTL;
  Object.keys(server.tombs).forEach(function (k) { if (num(server.tombs[k]) >= cut) tombs[k] = num(server.tombs[k]); });
  Object.keys(body.tombs || {}).forEach(function (k) {
    var t = num(body.tombs[k]);
    if (t >= cut && t > num(tombs[k])) tombs[k] = t;
  });
  return {
    rev: server.rev + 1,
    /* 演示数据不再进入共享库：服务端也做一次兜底过滤，避免旧设备回灌 */
    records: mergeList(server.records, body.records, 'id', tombs)
      .filter(function (r) { return !isDemoRecId(r && r.id); }),
    announcements: mergeList(server.announcements, body.announcements, '_id', tombs)
      .filter(function (a) { return !isDemoAnnId(a && a._id); }),
    tombs: tombs,
    updatedAt: Date.now()
  };
}

function json(res, code, obj, extra) {
  var buf = Buffer.from(JSON.stringify(obj), 'utf8');
  var head = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };
  if (extra) Object.keys(extra).forEach(function (k) { head[k] = extra[k]; });
  res.writeHead(code, head);
  res.end(buf);
}

/* ---------- 管理员会话：名称 + 密钥双摘要校验，令牌不落盘 ---------- */
function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s == null ? '' : s), 'utf8').digest('hex');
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
  if (action === 'login') {
    var n = String((body && body.name) || '').trim();
    var k = String((body && body.key) || '').trim();
    /* 名称与密钥必须同时正确；不区分哪一项出错，避免账号枚举。 */
    if (sha256hex(n) !== ADMIN_NAME_HASH || sha256hex(k) !== ADMIN_KEY_HASH) {
      return json(res, 403, { ok: false, msg: '管理员名称或密钥不正确' });
    }
    var token = crypto.randomBytes(24).toString('hex');
    adminTokens[token] = Date.now() + ADMIN_TTL;
    return json(res, 200, { ok: true, admin: true, name: ADMIN_NAME }, {
      'Set-Cookie': ADMIN_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
        Math.floor(ADMIN_TTL / 1000)
    });
  }
  return json(res, 400, { ok: false, msg: '未知操作' });
}

function text(res, code, msg) {
  var buf = Buffer.from(msg, 'utf8');
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
}

function readBody(req, cb) {
  var chunks = [], size = 0, tooBig = false;
  req.on('data', function (c) {
    size += c.length;
    if (size > MAX_BODY) tooBig = true; else chunks.push(c);
  });
  req.on('end', function () {
    if (tooBig) return cb(new Error('请求体过大（上限 ' + Math.round(MAX_BODY / 1024 / 1024) + ' MB）'));
    try { cb(null, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch (e) { cb(new Error('JSON 解析失败')); }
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
    return crypto.createHash('sha256').update(String(key || ''), 'utf8').digest('hex') === SERVICE_HASH;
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
    if (items.length > 500) items = items.slice(-500);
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
/* 0000 为长期房间，始终存在且不参与号池；其余房间超时自动回池 */
function sweepRooms(rooms) {
  var now = Date.now(), changed = false;
  Object.keys(rooms).forEach(function (no) {
    if (no === PERMANENT_ROOM) return;
    var r = rooms[no];
    if (!r || !r.no || now - (num(r.lastAt) || 0) > ROOM_TTL) { delete rooms[no]; changed = true; }
  });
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
      r.messages = (r.messages || []).concat([m]).slice(-ROOM_MSG_MAX);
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
    var tk = Object.keys(d.tombs);
    if (tk.length > ADMIN_TOMB_MAX) {
      tk.sort(function (a, b) { return num(d.tombs[a]) - num(d.tombs[b]); });
      tk.slice(0, tk.length - ADMIN_TOMB_MAX).forEach(function (k) { delete d.tombs[k]; });
    }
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
    d.messages = d.messages.concat([m]).slice(-WORLD_MSG_MAX);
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
    return crypto.createHash('sha256').update(String(key || ''), 'utf8').digest('hex') === CAL_HASH;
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
function zipLocalHead(nameBuf, crc, size) {
  var b = Buffer.alloc(30 + nameBuf.length);
  b.writeUInt32LE(0x04034b50, 0); b.writeUInt16LE(20, 4); b.writeUInt16LE(0x0800, 6);
  b.writeUInt32LE(crc >>> 0, 14); b.writeUInt32LE(size >>> 0, 18); b.writeUInt32LE(size >>> 0, 22);
  b.writeUInt16LE(nameBuf.length, 26); nameBuf.copy(b, 30);
  return b;
}
function zipCentralHead(nameBuf, crc, size, offset) {
  var b = Buffer.alloc(46 + nameBuf.length);
  b.writeUInt32LE(0x02014b50, 0); b.writeUInt16LE(20, 4); b.writeUInt16LE(20, 6);
  b.writeUInt16LE(0x0800, 8);
  b.writeUInt32LE(crc >>> 0, 16); b.writeUInt32LE(size >>> 0, 20); b.writeUInt32LE(size >>> 0, 24);
  b.writeUInt16LE(nameBuf.length, 28);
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

/* 学期末批量导出：先在预检阶段逐份重算 CRC 与 SHA-256，
 * 全部与上传时记录一致才开始写 ZIP，绝不产出残缺包。 */
/* 学期末批量导出：各类别的文件分别打包 / 分别归档。
 * category 为空 → 一个总 ZIP，内部按「人员名单 / 活动照片 / 策划案 / 其他」分文件夹；
 * category 指定 → 只导出该类别的一个 ZIP（四个类别可各自单独导出）。
 * 预检阶段逐份重算 CRC 与 SHA-256，全部与上传时一致才开始写 ZIP，绝不产出残缺包。 */
async function calMatExport(res, items, category) {
  var want = String(category || '');
  var cat = want ? SPEC.catOf(want) : null;
  if (want && !cat) return json(res, 400, { ok: false, msg: '未知的导出类别' });
  var picked = cat ? items.filter(function (it) { return SPEC.catKey(it) === cat.key; }) : items.slice();
  if (!picked.length) {
    return json(res, 409, {
      ok: false,
      msg: cat ? '「' + cat.label + '」暂无已收集的文件，无法导出' : '暂无已收集的配套材料，无法导出'
    });
  }
  var root = cat ? (cat.label + '_学期末导出/') : '行事历配套材料_学期末导出/';
  var entries = [], dirs = {}, lines = [], bad = [], counts = {}, folderNo = 0;
  dirs[root] = 1;
  lines.push('宸阳书院PRTS · 学生会行事历配套材料 · 学期末批量导出');
  lines.push('导出时间：' + calMatStamp(Date.now()) + '    共 ' + picked.length + ' 份文件' +
    (cat ? '（仅「' + cat.label + '」类别）' : '（按四个类别分别归档）'));
  lines.push('说明：下列文件均为负责人上传时的原始字节，未经重新压缩或改写。');
  lines.push('规范：' + SPEC.describe());
  lines.push('');
  lines.push('────────────────────────────────────────────');

  for (var i = 0; i < picked.length; i++) {
    var it = picked[i] || {}, key = String(it.key || '');
    var label = SPEC.exportName(it);
    counts[label] = (counts[label] || 0) + 1;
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
    var legacy = !SPEC.catOf(it.category);
    var bucket = (cat && !legacy) ? root : root + (cat ? '历史总包/' : label + '/');
    if (!dirs[bucket]) {
      dirs[bucket] = 1;
      entries.push({ name: bucket, data: Buffer.alloc(0), size: 0, crc: 0 });
    }
    var dept = String(it.dept || '').trim();
    var folder = bucket + idx + '_' + (dept ? calMatSafe(dept, 24) + '_' : '') +
      calMatSafe(it.from || '未登记', 32) + '_' + calMatSafe(it.id || key, 24) + '/';
    var outName = folder + calMatSafe(it.name || '材料', 120);
    entries.push({ name: folder, data: Buffer.alloc(0), size: 0, crc: 0 });
    entries.push({ name: outName, file: file, size: st.size, crc: crc });
    lines.push(idx + '. 类别：' + label + (it.planType ? '（' + it.planType + '）' : ''));
    lines.push('   提交人：' + (it.from || '未登记') + '    提交部门：' + (dept || '未填写'));
    lines.push('   原文件名：' + (it.name || ''));
    lines.push('   大小：' + st.size + ' 字节    SHA-256：' + sha);
    lines.push('   上传时间：' + calMatStamp(it.createdAt));
    lines.push('   导出位置：' + outName);
    lines.push('');
  }
  if (bad.length) {
    return json(res, 409, { ok: false, msg: '导出已中止（避免产出不完整压缩包）：' + bad.slice(0, 5).join('；') });
  }
  var countLine = Object.keys(counts).map(function (k) { return k + ' ' + counts[k] + ' 份'; }).join('　');
  lines.push('类别统计：' + countLine);
  var manifest = Buffer.from(lines.join('\r\n'), 'utf8');
  var readme = Buffer.from([
    '学生会行事历配套材料 · 四类分开提交规范', '',
    SPEC.describe(), '',
    '本导出包内：',
    cat ? '　仅包含「' + cat.label + '」一个类别的文件。'
      : '　顶层按「人员名单 / 活动照片 / 策划案 / 其他」分成独立文件夹，各类别的文件分别归档。',
    '　每个类别下再按「序号_提交部门_提交人」分文件夹（未填部门时为「序号_提交人」）。',
    '　旧版（v15）上传的总压缩包归入「历史总包」，同样保留原始字节。',
    '　每份文件都是负责人上传时的原始字节，可直接打开；清单中附有 SHA-256 供核对。',
    '需要某一类别单独的压缩包时，可在审核端点击对应类别的导出按钮。',
    '本数据域与报销单据、行事历审批项目完全独立，互不影响。'
  ].join('\r\n'), 'utf8');
  var all = [{ name: root, data: Buffer.alloc(0), size: 0, crc: 0 },
    { name: root + '导出清单.txt', data: manifest, size: manifest.length, crc: crcBuf(manifest) },
    { name: root + '提交规范说明.txt', data: readme, size: readme.length, crc: crcBuf(readme) }].concat(entries);

  var d = new Date(), mm = d.getMonth() + 1, dd = d.getDate();
  var stamp = '' + d.getFullYear() + (mm < 10 ? '0' + mm : mm) + (dd < 10 ? '0' + dd : dd);
  var fname = (cat ? cat.label : '行事历配套材料') + '_学期末_' + stamp + '_' + picked.length + '份.zip';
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
    if (d.items.length > CAL_MAT_ITEM_MAX) d.items = d.items.slice(-CAL_MAT_ITEM_MAX);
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
    return calMatExport(res, calMatData().items, String((body && body.category) || ''));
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
    if (d.items.length > CAL_ITEM_MAX) d.items = d.items.slice(-CAL_ITEM_MAX);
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

function serveStatic(pathname, res) {
  var rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  var norm = rel.replace(/\\/g, '/');
  if (/^data\//.test(norm) || /(^|\/)\./.test(norm) || norm.indexOf('node_modules') >= 0) {
    return text(res, 403, '禁止访问');
  }
  var file = path.resolve(ROOT, rel);
  if (file !== ROOT && file.indexOf(ROOT + path.sep) !== 0) return text(res, 403, '禁止访问');
  fs.readFile(file, function (err, buf) {
    if (err) return text(res, 404, '文件不存在：' + pathname);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache'
    });
    res.end(buf);
  });
}

var server = http.createServer(function (req, res) {
  var pathname;
  try { pathname = decodeURIComponent(urlLib.parse(req.url).pathname || '/'); }
  catch (e) { pathname = '/'; }

  if (pathname.indexOf('/api/') === 0) {
    if (req.method === 'OPTIONS') return json(res, 200, { ok: true });
    if (pathname === '/api/ping') {
      return json(res, 200, { ok: true, mode: 'shared', rev: readState().rev, time: Date.now() });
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
          'Access-Control-Allow-Origin': '*'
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
      var s = readState();
      return json(res, 200, { ok: true, rev: s.rev, records: s.records, announcements: s.announcements, tombs: s.tombs, updatedAt: s.updatedAt });
    }
    if (pathname === '/api/state' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        if (!body || !Array.isArray(body.records) || !Array.isArray(body.announcements)) {
          return json(res, 400, { ok: false, msg: '缺少 records / announcements 数组' });
        }
        var merged = mergeState(readState(), body);
        try { writeState(merged); }
        catch (e2) { return json(res, 500, { ok: false, msg: '服务端写入失败：' + e2.message }); }
        return json(res, 200, {
          ok: true, rev: merged.rev, records: merged.records,
          announcements: merged.announcements, tombs: merged.tombs, updatedAt: merged.updatedAt
        });
      });
    }
    return json(res, 404, { ok: false, msg: '未知接口' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method Not Allowed');
  serveStatic(pathname, res);
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('[cy-web] shared workspace listening on 0.0.0.0:' + PORT);
});
