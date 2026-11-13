/* ============================================================
 * 世界公屏 · WORLD CHANNEL
 * 全局唯一公共频道（QQ 群聊式）：所有打开本链接的人都能看见。
 * 支持文字、表情、表情包、图片、视频、文件；消息与文件均走本站 /api。
 * 不引入任何第三方服务，不接触报销业务数据。
 * ============================================================ */
(function () {
  'use strict';

  var API = './api/world', FILE = './api/file';
  var POLL = 2000, KEEP = 300;
  var LIMIT = {
    image: 8 * 1024 * 1024, sticker: 8 * 1024 * 1024,
    video: 20 * 1024 * 1024, file: 15 * 1024 * 1024
  };
  var EMOJI = [
    '😀', '😄', '😁', '😂', '🤣', '😊', '😍', '🥰', '😘', '😎',
    '🤔', '😳', '😭', '😡', '🥳', '😴', '🤝', '👍', '👏', '🙏',
    '💪', '🎉', '🔥', '✨', '❤️', '💔', '🌸', '🍀', '☕', '🍜',
    '✅', '❌', '⚠️', '💡', '📌', '📎', '🚀', '🎯', '🫡', '🤖'
  ];

  var active = false, msgs = [], seq = 0, timer = null, busy = false, first = true;
  var adminOn = false;   // 由主页面依据服务端会话设置；删除按钮与请求权限均以此为准
  var cid = '';

  function $(id) { return document.getElementById(id); }
  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function toast(m) { if (window.CyToast) window.CyToast(m); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function size(n) {
    n = num(n);
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function time(t) {
    var d = new Date(num(t) || Date.now());
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function color(s) {
    var h = 0;
    String(s || 'x').split('').forEach(function (c) { h = (h * 31 + c.charCodeAt(0)) % 360; });
    return 'hsl(' + h + ',42%,42%)';
  }
  function getCid() {
    var v = '';
    try { v = localStorage.getItem('cy_web_client_id') || ''; } catch (e) { }
    if (!v) {
      v = 'U' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      try { localStorage.setItem('cy_web_client_id', v); } catch (e) { }
    }
    return v;
  }
  function who() {
    if (adminOn && window.CyAdmin && window.CyAdmin.name && window.CyAdmin.name()) {
      return String(window.CyAdmin.name()).slice(0, 40);
    }
    try {
      var s = JSON.parse(localStorage.getItem('cy_web_v2_state') || '{}');
      var u = s && s.user;
      var n = u && (u.username || u.name);
      if (n) return String(n).slice(0, 40);
    } catch (e) { }
    return '游客' + cid.slice(-4).toUpperCase();
  }
  function b64(u8) {
    var out = '', CH = 0x8000;
    for (var i = 0; i < u8.length; i += CH) out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(out);
  }
  function mimeOf(f, type) {
    var t = String(f.type || '');
    if (type === 'image' || type === 'sticker') return /^image\//i.test(t) ? t : 'image/jpeg';
    if (type === 'video') return /^video\//i.test(t) ? t : 'video/mp4';
    return 'application/octet-stream';
  }
  function safeMime(m) {
    return /^(image\/(png|jpeg|jpg|gif|webp|bmp|avif)|video\/(mp4|webm|ogg|quicktime)|application\/(pdf|octet-stream))$/i.test(m || '')
      ? m : 'application/octet-stream';
  }
  function apiPost(body) {
    return fetch(API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j.ok) throw new Error(j.msg || '请求失败');
      return j;
    });
  }
  function status(t, ok) {
    var el = $('worldOnline');
    if (el) { el.textContent = t; el.className = 'badge' + (ok ? '' : ' warn'); }
  }

  /* ---------- 消息渲染 ---------- */
  function bubble(m) {
    var f = m.file || {};
    var src = f.key ? FILE + '?key=' + encodeURIComponent(f.key) + '&mime=' + encodeURIComponent(safeMime(f.mime)) : '';
    var u = esc(src);
    if (m.type === 'text') return '<div class="wm-text">' + esc(m.text) + '</div>';
    if (m.type === 'sticker' && !f.key) return '<div class="wm-emoji-big">' + esc(m.text) + '</div>';
    if (m.type === 'sticker') return '<img class="wm-sticker" src="' + u + '" alt="表情包" data-world="view" data-src="' + u + '">';
    if (m.type === 'image') return '<img class="wm-img" src="' + u + '" alt="' + esc(f.name) + '" data-world="view" data-src="' + u + '">';
    if (m.type === 'video') return '<video class="wm-video" src="' + u + '" controls preload="metadata" playsinline></video>';
    return '<a class="wm-file" href="' + u + '" download="' + esc(f.name) + '">' +
      '<b>📎</b><span>' + esc(f.name) + '<small>' + size(f.size) + ' · 点击下载</small></span></a>';
  }
  function render() {
    var box = $('worldMsgs');
    if (!box) return;
    var near = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    box.innerHTML = msgs.length ? msgs.map(function (m) {
      var me = m.cid && m.cid === cid;
      var nm = esc(m.from || '游客');
      var del = adminOn ? '<button type="button" class="wm-del" data-world="del" data-seq="' +
        num(m.seq) + '" title="删除这条消息">删除</button>' : '';
      return '<div class="wm-row ' + (me ? 'me' : 'other') + '">' +
        '<div class="wm-avatar" style="background:' + color(m.cid || m.from) + '">' + esc(String(m.from || '游').slice(0, 1)) + '</div>' +
        '<div class="wm-body"><div class="wm-meta"><span>' + nm + '</span><time>' + time(m.at) + '</time>' + del + '</div>' +
        '<div class="wm-bubble">' + bubble(m) + '</div></div></div>';
    }).join('') : '<div class="wm-empty">还没有人发言，来抢第一条消息吧 👋</div>';
    if (near || first) { box.scrollTop = box.scrollHeight; first = false; }
    var c = $('worldCount');
    if (c) c.textContent = msgs.length + ' 条消息';
  }
  function toBottom() {
    var box = $('worldMsgs');
    if (box) box.scrollTop = box.scrollHeight;
  }

  /* ---------- 收发 ---------- */
  function pull() {
    if (busy) return Promise.resolve();
    busy = true;
    return apiPost({ action: 'pull', since: seq }).then(function (j) {
      var s = num(j.seq);
      if (s < seq) { seq = 0; msgs = []; }   // 服务端数据重建：下一轮重新拉全量
      var add = (j.messages || []).filter(function (m) { return num(m.seq) > seq; });
      var gone = (j.removed || []).map(num);
      if (gone.length) msgs = msgs.filter(function (m) { return gone.indexOf(num(m.seq)) < 0; });
      if (add.length || gone.length) {
        if (add.length) msgs = msgs.concat(add).slice(-KEEP);
        seq = Math.max(seq, s);
        render();
      } else seq = Math.max(seq, s);
      status('在线 · 公共频道', true);
    }).catch(function (e) {
      status('连接失败：' + (e && e.message ? e.message : '离线'), false);
    }).then(function () { busy = false; });
  }
  function send(body) {
    return apiPost(body).then(function (j) {
      var m = j.message;
      if (m && !msgs.some(function (x) { return x.seq === m.seq; })) {
        msgs.push(m); msgs = msgs.slice(-KEEP);
        seq = Math.max(seq, num(m.seq));
      }
      render(); toBottom();
    });
  }
  function sendText() {
    var t = $('worldText');
    var v = String((t && t.value) || '').trim();
    if (!v) { toast('请输入消息内容'); return; }
    if (t) t.value = '';
    send({ action: 'send', type: 'text', text: v.slice(0, 2000), from: who(), cid: cid })
      .catch(function (e) { toast('发送失败：' + e.message); if (t) t.value = v; });
  }
  function sendFiles(list, type) {
    var arr = Array.from(list || []);
    if (!arr.length) return;
    var over = arr.filter(function (f) { return f.size > LIMIT[type]; });
    var use = arr.filter(function (f) { return f.size <= LIMIT[type]; });
    if (over.length) toast('已跳过 ' + over.length + ' 个超过 ' + (LIMIT[type] / 1024 / 1024) + ' MB 的文件');
    if (!use.length) return;
    var chain = Promise.resolve(), ok = 0;
    use.forEach(function (f) {
      chain = chain.then(function () {
        return f.arrayBuffer().then(function (buf) {
          var key = 'wm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
          return fetch(FILE, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: key, data: b64(new Uint8Array(buf)) })
          }).then(function (r) { return r.json(); }).then(function (j) {
            if (!j.ok) throw new Error(j.msg || '文件写入失败');
            return send({
              action: 'send', type: type, from: who(), cid: cid,
              file: { key: key, name: f.name, size: f.size, mime: mimeOf(f, type) }
            });
          }).then(function () { ok++; });
        });
      }).catch(function (e) { toast('发送失败：' + f.name + ' · ' + (e && e.message ? e.message : '未知错误')); });
    });
    chain.then(function () { if (ok) toast('已发送 ' + ok + ' 个文件到世界公屏'); });
  }
  function lightbox(src) {
    if (!src) return;
    var box = document.createElement('div');
    box.className = 'art-lightbox';
    box.innerHTML = '<div class="art-lb-inner"><img src="' + esc(src) + '" alt="图片">' +
      '<div class="art-lb-bar"><span>世界公屏 · 图片</span>' +
      '<button type="button" class="btn ghost sm" data-world="closeLb">关闭 ×</button></div></div>';
    box.addEventListener('click', function (e) {
      if (e.target === box || (e.target.closest && e.target.closest('[data-world="closeLb"]'))) box.remove();
    });
    document.body.appendChild(box);
  }

  /* ---------- 管理员删除（二次确认，服务端校验会话权限） ---------- */
  function delMsg(sq) {
    if (!adminOn) { toast('仅管理员可删除公屏内容'); return; }
    var m = msgs.filter(function (x) { return num(x.seq) === sq; })[0];
    var label = m ? (m.type === 'text' ? String(m.text || '').slice(0, 30) :
      ((m.file && m.file.name) || '附件')) : '该消息';
    var go = function () {
      apiPost({ action: 'remove', seqs: [sq] }).then(function (j) {
        msgs = msgs.filter(function (x) { return num(x.seq) !== sq; });
        seq = Math.max(seq, num(j.seq)); render();
        toast('已删除 1 条公屏消息');
      }).catch(function (e) { toast('删除失败：' + (e && e.message ? e.message : '未知错误')); });
    };
    if (window.CyConfirm) {
      window.CyConfirm('删除公屏消息', '确认删除「' + label + '」？删除后所有设备上的这条消息都会消失，且不可恢复。', go);
    } else if (window.confirm('确认删除这条公屏消息？此操作不可恢复。')) go();
  }
  function setAdmin(on) {
    adminOn = !!on;
    var hint = $('worldAdminHint');
    if (hint) hint.hidden = !adminOn;
    render();
  }

  /* ---------- 交互 ---------- */
  function renderEmoji() {
    var box = $('worldEmoji');
    if (!box) return;
    box.innerHTML = EMOJI.map(function (e) {
      return '<button type="button" class="wm-emoji-btn" data-world="emojiPick" data-e="' + esc(e) + '">' + e + '</button>';
    }).join('');
  }
  function setActive(on) {
    active = !!on;
    if (active) {
      if (!timer) { pull(); timer = setInterval(function () { if (active) pull(); }, POLL); }
    } else if (timer) { clearInterval(timer); timer = null; }
  }
  function init() {
    cid = getCid();
    renderEmoji(); render();
    document.addEventListener('click', function (e) {
      var el = e.target.closest && e.target.closest('[data-world]');
      if (!el) return;
      var act = el.dataset.world;
      if (act === 'send') sendText();
      else if (act === 'del') delMsg(num(el.dataset.seq));
      else if (act === 'emoji') { var p = $('worldEmoji'); if (p) p.hidden = !p.hidden; }
      else if (act === 'emojiPick') {
        var t = $('worldText');
        if (t) { t.value = String(t.value || '') + (el.dataset.e || ''); t.focus(); }
      } else if (act === 'view') lightbox(el.dataset.src);
    });
    var ta = $('worldText');
    if (ta) ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault(); sendText();
      }
    });
    [['worldImage', 'image'], ['worldSticker', 'sticker'], ['worldVideo', 'video'], ['worldFile', 'file']]
      .forEach(function (p) {
        var el = $(p[0]);
        if (el) el.addEventListener('change', function () { sendFiles(el.files, p[1]); el.value = ''; });
      });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.CyWorld = {
    setActive: setActive,
    count: function () { return msgs.length; },
    sendText: sendText,
    setAdmin: setAdmin
  };
})();
