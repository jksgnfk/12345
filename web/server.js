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
