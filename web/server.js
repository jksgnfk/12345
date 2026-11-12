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
var SERVICE_HASH = '1de3c76bbeaa58c760fd07f1e9e48d4ca3d8e05a769a5b8984e591010a51e22d';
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

function json(res, code, obj) {
  var buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(buf);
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
function handleFeedback(body, res) {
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
  if (!serviceOk(body && body.key)) return json(res, 403, { ok: false, msg: '客服校验未通过' });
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
    messages: (j && Array.isArray(j.messages)) ? j.messages : []
  };
}
function handleWorld(body, res) {
  var action = String((body && body.action) || '');
  var d = worldData();
  if (action === 'pull') {
    var since = num(body && body.since);
    return json(res, 200, {
      ok: true, seq: d.seq, total: d.messages.length,
      messages: d.messages.filter(function (m) { return num(m && m.seq) > since; })
    });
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
    if (pathname === '/api/feedback' && req.method === 'POST') {
      return readBody(req, function (err, body) {
        if (err) return json(res, 400, { ok: false, msg: err.message });
        try { return handleFeedback(body, res); }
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
        try { return handleWorld(body, res); }
        catch (e) { return json(res, 500, { ok: false, msg: '世界公屏服务异常：' + e.message }); }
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
