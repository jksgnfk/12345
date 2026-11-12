/* ============================================================
 * 日程表 · LOCAL SCHEDULE（隐私隔离模块）
 * ------------------------------------------------------------
 * 隐私契约（务必保持）：
 *  1. 唯一数据源 localStorage['cy_local_schedule_v1']，只在本机浏览器；
 *  2. 本文件不含任何 fetch / XMLHttpRequest / WebSocket / 表单提交，
 *     也不调用主程序 saveState()，因此绝不会进入 /api/state 多端同步；
 *  3. 日程对象不挂在 state 上，故导出 JSON、完整快照 ZIP、公告同步、
 *     清空全部数据都不会携带日程内容；
 *  4. 导入 / 导出只操作本机文件；到点提醒只用浏览器 Notification API。
 *  5. 清除浏览器站点数据会删除日程，请用户自行导出备份。
 * ============================================================ */
(function () {
  'use strict';

  var KEY = 'cy_local_schedule_v1';
  var CATS = {
    meeting:   { name: '会议', color: '#4aa8d8' },
    reimburse: { name: '报销', color: '#e8b93b' },
    activity:  { name: '活动', color: '#e5484d' },
    personal:  { name: '个人', color: '#a78bfa' },
    study:     { name: '学习', color: '#39c987' },
    other:     { name: '其他', color: '#8592a0' }
  };
  var PRIOS = { high: '高', mid: '中', low: '低' };
  var REPEATS = { none: '不重复', daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年' };
  var REMINDS = [
    { v: 0, t: '不提醒' }, { v: 1, t: '准时提醒' }, { v: 5, t: '提前 5 分钟' },
    { v: 15, t: '提前 15 分钟' }, { v: 60, t: '提前 1 小时' }, { v: 1440, t: '提前 1 天' }
  ];

  var events = [];
  var viewY = 0, viewM = 0, selectedDay = '', editingId = null;
  var notifyTimer = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(y, m, d) { return y + '-' + pad(m + 1) + '-' + pad(d); }
  function parseYmd(s) {
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(s || ''));
    if (!m) return null;
    return { y: +m[1], m: +m[2] - 1, d: +m[3] };
  }
  function todayStr() { var d = new Date(); return ymd(d.getFullYear(), d.getMonth(), d.getDate()); }
  function uid() { return 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function tip(msg) {
    if (window.CyToast) { window.CyToast(msg); return; }
    console.log('[日程] ' + msg);
  }
  function catOf(k) { return CATS[k] || CATS.other; }

  /* ---------- 本地存储：唯一入口，绝不外发 ---------- */
  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
      events = Array.isArray(arr) ? arr.filter(function (x) { return x && x.id && x.title; }) : [];
    } catch (e) { events = []; }
    events.forEach(function (e) { if (!e._notified || typeof e._notified !== 'object') e._notified = {}; });
  }
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(events));
      return true;
    } catch (e) {
      tip('本机存储写入失败：' + (e && e.message ? e.message : '容量不足'));
      return false;
    }
  }
  function bytes() {
    try { return new Blob([localStorage.getItem(KEY) || '']).size; } catch (e) { return 0; }
  }

  /* ---------- 重复规则展开 ---------- */
  function occursOn(ev, y, m, d) {
    var b = parseYmd(ev.date);
    if (!b) return false;
    var base = new Date(b.y, b.m, b.d, 0, 0, 0, 0);
    var target = new Date(y, m, d, 0, 0, 0, 0);
    if (target < base) return false;
    switch (ev.repeat) {
      case 'daily': return true;
      case 'weekly': return target.getDay() === base.getDay();
      case 'monthly': return d === b.d;
      case 'yearly': return m === b.m && d === b.d;
      default: return y === b.y && m === b.m && d === b.d;
    }
  }
  function onDay(ds) {
    var p = parseYmd(ds);
    if (!p) return [];
    return events.filter(function (e) { return occursOn(e, p.y, p.m, p.d); })
      .sort(function (a, b) {
        if (!!a.allDay !== !!b.allDay) return a.allDay ? -1 : 1;
        return String(a.start || '').localeCompare(String(b.start || ''));
      });
  }
  function timeText(e) {
    if (e.allDay) return '全天';
    return (e.start || '00:00') + (e.end ? ' – ' + e.end : '');
  }
  function dateText(ds) {
    var p = parseYmd(ds);
    if (!p) return ds || '';
    var w = ['日', '一', '二', '三', '四', '五', '六'][new Date(p.y, p.m, p.d).getDay()];
    return (p.m + 1) + ' 月 ' + p.d + ' 日 · 周' + w;
  }

  /* ---------- 统计 ---------- */
  function renderStats() {
    var box = $('schStats'); if (!box) return;
    var monthCount = 0;
    var dim = new Date(viewY, viewM + 1, 0).getDate();
    for (var d = 1; d <= dim; d++) monthCount += onDay(ymd(viewY, viewM, d)).length;
    var todos = events.filter(function (e) { return !e.done; }).length;
    var todayN = onDay(todayStr()).length;
    box.innerHTML =
      '<div class="stat"><div class="k">本月日程</div><div class="v c">' + monthCount + '</div></div>' +
      '<div class="stat"><div class="k">今日安排</div><div class="v">' + todayN + '</div></div>' +
      '<div class="stat"><div class="k">待办事项</div><div class="v">' + todos + '</div></div>' +
      '<div class="stat"><div class="k">已完成</div><div class="v">' + events.filter(function (e) { return e.done; }).length + '</div></div>';
  }

  /* ---------- 月历 ---------- */
  function renderCalendar() {
    var grid = $('schGrid'); if (!grid) return;
    var title = $('schMonth');
    if (title) title.textContent = viewY + ' / ' + pad(viewM + 1);
    var first = (new Date(viewY, viewM, 1).getDay() + 6) % 7;   // 周一开头
    var dim = new Date(viewY, viewM + 1, 0).getDate();
    var prevDim = new Date(viewY, viewM, 0).getDate();
    var tstr = todayStr(), html = '';
    for (var i = 0; i < 42; i++) {
      var y = viewY, m = viewM, d, out = false;
      if (i < first) { d = prevDim - first + 1 + i; out = true; m = viewM - 1; }
      else if (i >= first + dim) { d = i - first - dim + 1; out = true; m = viewM + 1; }
      else d = i - first + 1;
      if (m < 0) { m = 11; y--; } else if (m > 11) { m = 0; y++; }
      var ds = ymd(y, m, d);
      var list = onDay(ds);
      var cls = 'sch-cell' + (out ? ' out' : '') + (ds === tstr ? ' today' : '') + (ds === selectedDay ? ' sel' : '');
      html += '<div class="' + cls + '" data-sch="pickDay" data-day="' + ds + '">' +
        '<div class="sch-cell-hd"><span class="sch-dnum">' + d + '</span>' +
        (ds === tstr ? '<span class="sch-today-tag">TODAY</span>' : '') + '</div>' +
        '<div class="sch-cell-evs">' + list.slice(0, 3).map(function (e) {
          return '<button type="button" class="sch-ev' + (e.done ? ' done' : '') + '" data-sch="edit" data-id="' + esc(e.id) + '" ' +
            'style="--evc:' + catOf(e.cat).color + '" title="' + esc(e.title) + '">' +
            '<i></i><span>' + esc(e.title) + '</span></button>';
        }).join('') + (list.length > 3 ? '<div class="sch-more">+' + (list.length - 3) + ' 项</div>' : '') +
        '</div></div>';
    }
    grid.innerHTML = html;
  }

  function renderDayList() {
    var box = $('schDayList'), t = $('schDayTitle'), c = $('schDayCount');
    if (!box) return;
    var ds = selectedDay || todayStr();
    if (t) t.textContent = dateText(ds);
    var list = onDay(ds);
    if (c) c.textContent = list.length + ' 项';
    if (!list.length) {
      box.innerHTML = '<div class="empty">这一天还没有安排<br><button type="button" class="btn primary sm" style="margin-top:12px" data-sch="add">+ 新建日程</button></div>';
      return;
    }
    box.innerHTML = list.map(function (e) {
      var col = catOf(e.cat).color;
      return '<div class="sch-item' + (e.done ? ' done' : '') + '" style="--evc:' + col + '">' +
        '<div class="sch-item-bar"></div><div class="sch-item-main">' +
        '<div class="sch-item-hd"><span class="sch-item-title">' + esc(e.title) + '</span>' +
        '<span class="sch-cat" style="color:' + col + ';border-color:' + col + '">' + esc(catOf(e.cat).name) + '</span></div>' +
        '<div class="sch-item-meta">' + esc(timeText(e)) +
        (e.place ? ' · ' + esc(e.place) : '') +
        (e.repeat && e.repeat !== 'none' ? ' · ' + REPEATS[e.repeat] : '') +
        (e.priority === 'high' ? ' · 高优先级' : '') + '</div>' +
        (e.note ? '<div class="sch-item-note">' + esc(e.note) + '</div>' : '') +
        '</div><div class="sch-item-ops">' +
        '<button type="button" class="btn ghost sm" data-sch="done" data-id="' + esc(e.id) + '">' + (e.done ? '恢复' : '完成') + '</button>' +
        '<button type="button" class="btn ghost sm" data-sch="edit" data-id="' + esc(e.id) + '">编辑</button>' +
        '</div></div>';
    }).join('');
  }

  function renderList() {
    var box = $('schList'); if (!box) return;
    var q = (($('schSearch') && $('schSearch').value) || '').trim().toLowerCase();
    var f = (($('schFilter') && $('schFilter').value) || 'all');
    var list = events.slice().sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date)) || String(a.start || '').localeCompare(String(b.start || ''));
    });
    list = list.filter(function (e) {
      if (f === 'todo' && e.done) return false;
      if (f === 'done' && !e.done) return false;
      if (f === 'high' && e.priority !== 'high') return false;
      if (f === 'reimburse' && e.cat !== 'reimburse') return false;
      if (!q) return true;
      return [e.title, e.place, e.note, catOf(e.cat).name].join(' ').toLowerCase().indexOf(q) >= 0;
    });
    if (!list.length) {
      box.innerHTML = '<div class="empty">没有符合条件的日程</div>'; return;
    }
    box.innerHTML = list.map(function (e) {
      var col = catOf(e.cat).color;
      return '<div class="sch-row' + (e.done ? ' done' : '') + '" style="--evc:' + col + '">' +
        '<div class="sch-row-date"><b>' + esc(String(e.date).slice(5).replace('-', '.')) + '</b><span>' + esc(REPEATS[e.repeat] || '不重复') + '</span></div>' +
        '<div class="sch-row-main"><div class="sch-row-title">' + esc(e.title) +
        (e.priority === 'high' ? '<span class="sch-high">HIGH</span>' : '') + '</div>' +
        '<div class="sch-item-meta">' + esc(timeText(e)) +
        (e.place ? ' · ' + esc(e.place) : '') + ' · ' + esc(catOf(e.cat).name) +
        (e.remind ? ' · ' + esc((REMINDS.filter(function (r) { return r.v === Number(e.remind); })[0] || {}).t || '提醒') : '') +
        '</div></div>' +
        '<div class="sch-row-ops">' +
        '<button type="button" class="btn ghost sm" data-sch="done" data-id="' + esc(e.id) + '">' + (e.done ? '恢复' : '完成') + '</button>' +
        '<button type="button" class="btn ghost sm" data-sch="edit" data-id="' + esc(e.id) + '">编辑</button>' +
        '</div></div>';
    }).join('');
  }

  function renderStoreInfo() {
    var el = $('schStoreInfo'); if (!el) return;
    var kb = (bytes() / 1024).toFixed(1);
    el.textContent = '本机日程 ' + events.length + ' 条 · 占用 ' + kb + ' KB · 存储键 ' + KEY +
      ' · 状态：仅本机（无网络上传、无多端同步、不进入任何数据库与快照）';
  }

  function render() {
    if (!$('schGrid')) return;
    renderStats(); renderCalendar(); renderDayList(); renderList(); renderStoreInfo();
  }

  /* ---------- 编辑弹窗 ---------- */
  function openEditor(id, presetDay) {
    var e = id ? events.find(function (x) { return x.id === id; }) : null;
    editingId = e ? e.id : null;
    var d = e ? e.date : (presetDay || selectedDay || todayStr());
    var p = parseYmd(d) || { y: viewY, m: viewM, d: new Date().getDate() };
    var iso = ymd(p.y, p.m, p.d);
    $('schModalTitle').textContent = e ? '编辑日程' : '新建日程';
    $('schModalBody').innerHTML =
      '<div class="frow"><label class="req">日程标题</label><input class="fin" id="sfTitle" maxlength="80" value="' + esc(e ? e.title : '') + '" placeholder="如：提交 11 月报销材料"></div>' +
      '<div class="frow"><label class="req">日期</label><input class="fin" id="sfDate" type="date" value="' + esc(iso) + '"></div>' +
      '<div class="frow"><label>时间</label><div class="sf-time">' +
        '<input class="fin" id="sfStart" type="time" value="' + esc(e ? (e.start || '09:00') : '09:00') + '">' +
        '<span>至</span><input class="fin" id="sfEnd" type="time" value="' + esc(e ? (e.end || '10:00') : '10:00') + '">' +
        '<label class="chk"><input type="checkbox" id="sfAllDay" ' + (e && e.allDay ? 'checked' : '') + '> 全天</label></div></div>' +
      '<div class="frow"><label>分类</label><select class="fin" id="sfCat">' + Object.keys(CATS).map(function (k) {
        return '<option value="' + k + '" ' + (e && e.cat === k ? 'selected' : (!e && k === 'meeting' ? 'selected' : '')) + '>' + CATS[k].name + '</option>';
      }).join('') + '</select></div>' +
      '<div class="frow"><label>优先级</label><select class="fin" id="sfPriority">' + Object.keys(PRIOS).map(function (k) {
        return '<option value="' + k + '" ' + (e && e.priority === k ? 'selected' : (!e && k === 'mid' ? 'selected' : '')) + '>' + PRIOS[k] + '</option>';
      }).join('') + '</select></div>' +
      '<div class="frow"><label>重复</label><select class="fin" id="sfRepeat">' + Object.keys(REPEATS).map(function (k) {
        return '<option value="' + k + '" ' + (e && e.repeat === k ? 'selected' : '') + '>' + REPEATS[k] + '</option>';
      }).join('') + '</select></div>' +
      '<div class="frow"><label>到点提醒</label><select class="fin" id="sfRemind">' + REMINDS.map(function (r) {
        return '<option value="' + r.v + '" ' + (e && Number(e.remind) === r.v ? 'selected' : '') + '>' + r.t + '</option>';
      }).join('') + '</select></div>' +
      '<div class="frow"><label>地点</label><input class="fin" id="sfPlace" maxlength="80" value="' + esc(e ? e.place : '') + '" placeholder="选填"></div>' +
      '<div class="frow"><label>备注</label><textarea class="fin" id="sfNote" maxlength="500" placeholder="选填">' + esc(e ? e.note : '') + '</textarea></div>' +
      '<p class="hint" style="margin-top:12px">⛨ 本表单内容提交后只写入本机浏览器，不会发送到任何服务器。</p>';
    $('schModalFoot').innerHTML =
      (e ? '<button class="btn danger" data-sch="del">删除</button>' : '') +
      '<button class="btn ghost" data-sch="cancel">取消</button>' +
      '<button class="btn primary" data-sch="save">保存到本机</button>';
    $('schMask').hidden = false; $('schModal').hidden = false;
    var t = $('sfTitle'); if (t) setTimeout(function () { t.focus(); }, 30);
  }
  function closeEditor() {
    $('schMask').hidden = true; $('schModal').hidden = true; editingId = null;
  }
  function saveEditor() {
    var title = (($('sfTitle') && $('sfTitle').value) || '').trim();
    var date = ($('sfDate') && $('sfDate').value) || todayStr();
    if (!title) { tip('请填写日程标题'); return; }
    if (!parseYmd(date)) { tip('日期格式不正确'); return; }
    var start = ($('sfStart') && $('sfStart').value) || '09:00';
    var end = ($('sfEnd') && $('sfEnd').value) || '';
    if (end && end < start) { tip('结束时间不能早于开始时间'); return; }
    var data = {
      title: title, date: date, start: start, end: end,
      allDay: !!( $('sfAllDay') && $('sfAllDay').checked),
      cat: ($('sfCat') && $('sfCat').value) || 'other',
      priority: ($('sfPriority') && $('sfPriority').value) || 'mid',
      repeat: ($('sfRepeat') && $('sfRepeat').value) || 'none',
      remind: Number(($('sfRemind') && $('sfRemind').value) || 0),
      place: (($('sfPlace') && $('sfPlace').value) || '').trim(),
      note: (($('sfNote') && $('sfNote').value) || '').trim(),
      updatedAt: Date.now()
    };
    if (editingId) {
      var e = events.find(function (x) { return x.id === editingId; });
      if (e) Object.assign(e, data);
    } else {
      data.id = uid(); data.done = false; data.createdAt = Date.now(); data._notified = {};
      events.push(data);
    }
    save(); selectedDay = date;
    var p = parseYmd(date); if (p) { viewY = p.y; viewM = p.m; }
    closeEditor(); render(); tip('日程已保存到本机');
  }

  /* ---------- 二次确认（独立弹窗，不复用主程序 modal） ---------- */
  function confirmBox(title, msg, buttons) {
    var box = document.createElement('div');
    box.className = 'sch-confirm-mask';
    box.innerHTML = '<div class="sch-confirm"><h3>' + esc(title) + '</h3><p>' + esc(msg) + '</p><div class="sch-confirm-ops">' +
      buttons.map(function (b, i) {
        return '<button type="button" class="btn ' + (b.danger ? 'danger' : (b.primary ? 'primary' : 'ghost')) + ' sm" data-cf="' + i + '">' + esc(b.text) + '</button>';
      }).join('') + '<button type="button" class="btn ghost sm" data-cf="cancel">取消</button></div></div>';
    box.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-cf]');
      if (!b) { if (ev.target === box) box.remove(); return; }
      var k = b.dataset.cf;
      box.remove();
      if (k !== 'cancel' && buttons[Number(k)] && buttons[Number(k)].run) buttons[Number(k)].run();
    });
    document.body.appendChild(box);
  }

  /* ---------- 本地备份 ---------- */
  function exportLocal() {
    var payload = {
      app: '宸阳书院报销系统-本地日程', version: 1, localOnly: true,
      exportedAt: Date.now(), events: events
    };
    var buf = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    var d = new Date(), name = '本地日程备份-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
    if (window.CyAppDownload) window.CyAppDownload(buf, name, 'application/json');
    else {
      var url = URL.createObjectURL(new Blob([buf], { type: 'application/json' }));
      var a = document.createElement('a'); a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    }
    tip('已导出 ' + events.length + ' 条本地日程（仅生成文件，不上传）');
  }
  function importLocal(file) {
    file.text().then(function (txt) {
      var j = JSON.parse(txt);
      var arr = Array.isArray(j) ? j : (j.events || []);
      if (!Array.isArray(arr)) throw new Error('文件不含日程数据');
      var next = arr.filter(function (x) { return x && x.title && parseYmd(x.date); }).map(function (x) {
        return {
          id: x.id || uid(), title: String(x.title).slice(0, 80), date: x.date,
          start: x.start || '09:00', end: x.end || '', allDay: !!x.allDay,
          cat: CATS[x.cat] ? x.cat : 'other', priority: PRIOS[x.priority] ? x.priority : 'mid',
          repeat: REPEATS[x.repeat] ? x.repeat : 'none', remind: Number(x.remind) || 0,
          place: String(x.place || '').slice(0, 80), note: String(x.note || '').slice(0, 500),
          done: !!x.done, createdAt: Number(x.createdAt) || Date.now(),
          updatedAt: Number(x.updatedAt) || Date.now(), _notified: {}
        };
      });
      if (!next.length) throw new Error('未解析到有效日程');
      confirmBox('导入本地日程', '文件中共 ' + next.length + ' 条日程。选择覆盖当前数据，或按 ID 合并保留双方内容。', [
        { text: '覆盖本机日程', danger: true, run: function () { events = next; save(); render(); tip('已覆盖导入 ' + next.length + ' 条'); } },
        { text: '合并（保留双方）', primary: true, run: function () {
          var ids = {}; events.forEach(function (e) { ids[e.id] = 1; });
          var add = next.filter(function (e) { return !ids[e.id]; });
          events = events.concat(add); save(); render(); tip('已合并新增 ' + add.length + ' 条');
        } }
      ]);
    }).catch(function (e) { tip('导入失败：' + (e && e.message ? e.message : '格式错误')); });
  }

  /* ---------- 到点提醒：只用浏览器本地通知，无任何网络请求 ---------- */
  function enableNotify() {
    if (!('Notification' in window)) { tip('当前浏览器不支持通知，日程仍会在页面内高亮'); return; }
    if (Notification.permission === 'granted') { tip('到点提醒已启用（页面需保持打开）'); startNotify(); return; }
    if (Notification.permission === 'denied') { tip('通知权限已被拒绝，请在浏览器地址栏站点设置中允许'); return; }
    Notification.requestPermission().then(function (p) {
      if (p === 'granted') { startNotify(); tip('到点提醒已启用（页面需保持打开）'); }
      else tip('未获得通知权限，日程仍可正常使用');
    });
  }
  function checkNotify() {
    var now = Date.now(), t = todayStr(), changed = false;
    events.forEach(function (e) {
      if (e.done || !e.remind) return;
      if (!occursOn(e, Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 1, Number(t.slice(8, 10)))) return;
      var p = parseYmd(t);
      var base = new Date(p.y, p.m, p.d, 0, 0, 0, 0).getTime();
      var hm = /^(\d{1,2}):(\d{2})$/.exec(e.start || '09:00');
      var lead = Number(e.remind) === 1 ? 0 : Number(e.remind);   // v=1 表示「准时」
      var due = base + ((Number(hm ? hm[1] : 9) * 60) + Number(hm ? hm[2] : 0) - lead) * 60000;
      if (now < due || now > due + 90 * 60000) return;
      if (e._notified[t]) return;
      e._notified[t] = 1; changed = true;
      try {
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('日程提醒 · ' + timeText(e), { body: e.title + (e.place ? ' @ ' + e.place : '') });
        }
      } catch (err) { }
      tip('日程提醒：' + e.title + '（' + timeText(e) + '）');
    });
    if (changed) save();
  }
  function startNotify() {
    if (notifyTimer) return;
    checkNotify();
    notifyTimer = setInterval(checkNotify, 30000);
  }

  /* ---------- 事件 ---------- */
  document.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-sch]');
    if (!el) {
      if (e.target.id === 'schMask') closeEditor();
      return;
    }
    var act = el.dataset.sch, id = el.dataset.id;
    switch (act) {
      case 'prev': viewM--; if (viewM < 0) { viewM = 11; viewY--; } renderCalendar(); renderStats(); break;
      case 'next': viewM++; if (viewM > 11) { viewM = 0; viewY++; } renderCalendar(); renderStats(); break;
      case 'today': {
        var d = new Date(); viewY = d.getFullYear(); viewM = d.getMonth();
        selectedDay = todayStr(); render(); break;
      }
      case 'pickDay': selectedDay = el.dataset.day; renderCalendar(); renderDayList(); break;
      case 'add': openEditor(null, selectedDay); break;
      case 'edit': openEditor(id); break;
      case 'done': {
        var ev = events.find(function (x) { return x.id === id; });
        if (ev) { ev.done = !ev.done; ev.updatedAt = Date.now(); save(); render(); tip(ev.done ? '已标记完成' : '已恢复为待办'); }
        break;
      }
      case 'save': saveEditor(); break;
      case 'cancel': case 'close': closeEditor(); break;
      case 'del': {
        if (!editingId) break;
        var target = editingId;
        confirmBox('删除日程', '确认从本机删除这条日程？此操作不可恢复。', [
          { text: '确认删除', danger: true, run: function () {
            events = events.filter(function (x) { return x.id !== target; });
            save(); closeEditor(); render(); tip('已从本机删除');
          } }
        ]);
        break;
      }
      case 'export': exportLocal(); break;
      case 'import': if ($('schImportFile')) $('schImportFile').click(); break;
      case 'notify': enableNotify(); break;
      case 'clear': confirmBox('清空本机日程', '将删除本设备保存的全部 ' + events.length + ' 条日程，不可恢复。建议先导出备份。', [
        { text: '确认清空', danger: true, run: function () { events = []; save(); render(); tip('本机日程已清空'); } }
      ]); break;
    }
  });
  document.addEventListener('change', function (e) {
    if (e.target.id === 'schFilter') renderList();
    else if (e.target.id === 'schImportFile' && e.target.files && e.target.files[0]) {
      importLocal(e.target.files[0]); e.target.value = '';
    }
  });
  document.addEventListener('input', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.target.id === 'schSearch') renderList();
  });
  document.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && $('schModal') && !$('schModal').hidden) closeEditor();
  });

  function init() {
    load();
    var d = new Date(); viewY = d.getFullYear(); viewM = d.getMonth();
    selectedDay = todayStr();
    render();
    /* 仅在用户已授权通知时启动本地定时检查；未授权不会弹出任何提醒或请求 */
    if ('Notification' in window && Notification.permission === 'granted') startNotify();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.CySchedule = { render: render, count: function () { return events.length; } };
})();
