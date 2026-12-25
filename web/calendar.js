/* ============================================================
 * 宸阳书院 · 熔炉终端 · 行事历提交 / 行事历审核
 * 独立数据域：仅通过 /api/calendar 与 data/calendar.json 交互，
 * 附件存 data/calendar-files/，与报销 state.json 完全隔离、互不干涉。
 * 审核密钥只在服务端校验（SHA-256 摘要），前端不保存任何明文。
 * ============================================================ */
(function () {
  'use strict';
  var Z = (typeof window !== 'undefined' && window.CyZip) || {};
  var MAX_FILES = 30, MAX_ONE = 15 * 1024 * 1024, POLL_MS = 6000;
  var S = {
    items: [], rev: 0, tab: '', unlocked: false, key: '', cid: '', admin: false,
    picked: [], sel: {}, filter: 'all', rejectId: '', busy: false,
    timer: null, loading: false
  };

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(m) { if (window.CyToast) window.CyToast(m); }
  /* 筛选条件记忆：本机 localStorage，模块内独立，不记忆数据只记忆取值 */
  var K_CAL_FILTER = 'cy_web_v2_cal_filters';
  var CAL_FILTER_IDS = ['calMyQ', 'calMyDept', 'calMyStatus', 'calAuditQ', 'calAuditDept', 'calFilter',
    'matMyQ', 'matMyDept', 'matMyCat', 'matAuditQ', 'matAuditDept', 'matAuditCat'];
  function calFilterState() {
    try { var s = JSON.parse(localStorage.getItem(K_CAL_FILTER) || 'null'); if (s && typeof s === 'object') return s; } catch (e) { }
    return {};
  }
  function calFilterSave(id) {
    var el = $(id); if (!el) return;
    var s = calFilterState(); s[id] = el.value;
    try { localStorage.setItem(K_CAL_FILTER, JSON.stringify(s)); } catch (e) { }
  }
  function calFilterRestore() {
    var s = calFilterState();
    CAL_FILTER_IDS.forEach(function (id) {
      var el = $(id);
      if (el && Object.prototype.hasOwnProperty.call(s, id)) {
        if (el.tagName === 'SELECT' && s[id] !== '' && !el.querySelector('option[value="' + String(s[id]).replace(/"/g, '') + '"]')) return;
        el.value = s[id];
      }
    });
    if (s.calFilter) S.filter = s.calFilter;
  }
  function calFilterClear() {
    try { localStorage.removeItem(K_CAL_FILTER); } catch (e) { }
    CAL_FILTER_IDS.forEach(function (id) { var el = $(id); if (el && el.tagName === 'INPUT') el.value = ''; });
    S.filter = 'all';
    render(); renderMat();
  }
  function cut(v, n) { return String(v == null ? '' : v).slice(0, n); }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function fmt(t) {
    var d = new Date(Number(t) || 0);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function safeName(s) {
    return String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/^\.+/, '').slice(0, 48) || '未命名';
  }
  function ext(name) {
    var m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : 'bin';
  }
  function cid() {
    var k = 'cy_cal_client_id', v = '';
    try { v = localStorage.getItem(k) || ''; } catch (e) { }
    if (!v) {
      v = 'C' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      try { localStorage.setItem(k, v); } catch (e) { }
    }
    return v;
  }
  function api(body) {
    return fetch('./api/calendar', {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = {}; try { j = JSON.parse(txt || '{}'); } catch (e) { j = {}; }
        if (!r.ok || j.ok === false) throw new Error(j.msg || ('HTTP ' + r.status));
        return j;
      });
    });
  }
  function b64(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function readAsBytes(f) {
    if (f.arrayBuffer) return f.arrayBuffer().then(function (b) { return new Uint8Array(b); });
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(new Uint8Array(fr.result)); };
      fr.onerror = function () { rej(new Error('读取文件失败')); };
      fr.readAsArrayBuffer(f);
    });
  }
  function isImage(mime, name) {
    return /^image\//.test(mime || '') || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name || '');
  }

  /* ---------------- 数据 ---------------- */
  function refresh(silent) {
    if (S.loading) return Promise.resolve();
    S.loading = true;
    return api({ action: 'list', since: S.rev }).then(function (j) {
      S.items = j.items || []; S.rev = j.rev || 0;
      render();
    }).catch(function (e) { if (!silent) toast('行事历数据加载失败：' + e.message); })
      .then(function () { S.loading = false; });
  }
  function startPoll() {
    if (S.timer) return;
    S.timer = setInterval(function () {
      if (S.tab === 'calsubmit' || S.tab === 'calaudit') { refresh(true); refreshMat(true); }
    }, POLL_MS);
  }
  function stopPoll() { if (S.timer) { clearInterval(S.timer); S.timer = null; } }

  /* ---------------- 提交页 ---------------- */
  function renderPicked() {
    var box = $('calFileList'); if (!box) return;
    if (!S.picked.length) {
      box.innerHTML = '<span class="hint">尚未选择附件。可一次选择多份图片或文件，最多 30 份、单份不超过 15 MB。</span>';
      return;
    }
    box.innerHTML = S.picked.map(function (f, i) {
      return '<span class="cal-chip">' + (isImage(f.type, f.name) ? '🖼' : '📎') + ' ' +
        esc(cut(f.name, 40)) + ' <i>' + Math.max(1, Math.round(f.size / 1024)) + ' KB</i>' +
        '<button type="button" data-cal="unpick" data-i="' + i + '" title="移除">×</button></span>';
    }).join('');
  }
  function onPick(files) {
    var add = Array.prototype.slice.call(files || []);
    var skipped = 0, big = 0;
    add.forEach(function (f) {
      if (S.picked.length >= MAX_FILES) { skipped++; return; }
      if (f.size > MAX_ONE) { big++; return; }
      S.picked.push(f);
    });
    renderPicked();
    if (skipped) toast('附件最多 30 份，已忽略 ' + skipped + ' 份');
    else if (big) toast('有 ' + big + ' 份文件超过 15 MB，已忽略');
  }
  function uploadPicked() {
    var jobs = S.picked.map(function (f) {
      var key = 'cal' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      return readAsBytes(f).then(function (u8) {
        return api({ action: 'putFile', key: key, data: b64(u8) });
      }).then(function () {
        return { key: key, name: cut(f.name, 120), size: f.size, mime: cut(f.type || '', 80) };
      });
    });
    return Promise.all(jobs);
  }
  function submit() {
    if (S.busy) return;
    var reason = ($('calReason') || {}).value || '', need = ($('calNeed') || {}).value || '';
    var from = ($('calFrom') || {}).value || '';
    var dept = inputDept('calDept');
    if (!reason.trim()) { toast('请填写事由'); return; }
    if (!need.trim()) { toast('请填写需要'); return; }
    S.busy = true;
    var btn = $('calSubmitBtn'); if (btn) btn.disabled = true;
    uploadPicked().then(function (files) {
      return api({
        action: 'create', reason: cut(reason.trim(), 500), need: cut(need.trim(), 1000),
        from: cut(from.trim(), 40) || '未登记', dept: dept, cid: cid(), files: files
      });
    }).then(function (j) {
      $('calReason').value = ''; $('calNeed').value = '';
      S.picked = []; renderPicked();
      toast('行事历已提交，当前状态：待受理');
      return refresh(true);
    }).catch(function (e) { toast('提交失败：' + e.message); })
      .then(function () { S.busy = false; if (btn) btn.disabled = false; });
  }

  /* ---------------- 状态与列表 ---------------- */
  function statusTag(it) {
    var s = it.status;
    if (s === 'approved') return '<span class="tag s4">通过</span>';
    if (s === 'rejected') return '<span class="tag rj">已驳回</span>';
    return '<span class="tag s0">待受理</span>' + staleTag(it);
  }
  /* 待受理项目滞留天数：从提交时间算起，≥7 天标红催办（只读派生） */
  function staleTag(it) {
    if (it.status !== 'pending' || !it.createdAt) return '';
    var d = Math.max(0, Math.floor((Date.now() - Number(it.createdAt)) / 86400000));
    if (!d) return '';
    return '<span class="stale' + (d >= 7 ? ' over' : '') + '">' + (d >= 7 ? '⚠ 滞留 ' + d + ' 天' : '滞留 ' + d + ' 天') + '</span>';
  }
  function fileLinks(it) {
    var fs = it.files || [];
    if (!fs.length) return '<span class="hint">无附件</span>';
    return fs.map(function (f) {
      return '<a class="cal-file" href="javascript:void(0)" data-cal="preview" data-key="' +
        esc(f.key) + '" data-name="' + esc(f.name) + '" data-mime="' + esc(f.mime) + '">' +
        (isImage(f.mime, f.name) ? '🖼 ' : '📎 ') + esc(cut(f.name, 22)) + '</a>';
    }).join('');
  }
  function mine(it) { return it.cid && it.cid === S.cid; }
  function val(id) { var el = $(id); return el ? String(el.value || '').trim() : ''; }
  function deptOf(it) { return String(it.dept || '').trim() || '未填写'; }
  function fillSelect(id, values, allLabel) {
    var el = $(id); if (!el) return;
    var cur = el.value;
    var html = '<option value="">' + esc(allLabel) + '</option>' + values.map(function (v) {
      return '<option value="' + esc(v) + '">' + esc(v) + '</option>';
    }).join('');
    if (el.innerHTML !== html) { el.innerHTML = html; el.value = cur; }
  }
  function syncFilterOptions() {
    var cd = [], md = [];
    S.items.forEach(function (x) { var d = deptOf(x); if (cd.indexOf(d) < 0) cd.push(d); });
    M.items.forEach(function (x) { var d = deptKey(x); if (md.indexOf(d) < 0) md.push(d); });
    cd.sort(); md.sort();
    fillSelect('calMyDept', cd, '全部部门');
    fillSelect('calAuditDept', cd, '全部部门');
    fillSelect('matMyDept', md, '全部部门');
    fillSelect('matAuditDept', md, '全部部门');
    if (SPEC) {
      var cats = SPEC.CATS.map(function (c) { return c.label; });
      fillSelect('matMyCat', cats, '全部类别');
      fillSelect('matAuditCat', cats, '全部类别');
    }
    calFilterRestore();
  }
  /* 行事历审核端筛选：状态 + 部门 + 关键词（仅作用于审核列表） */
  function filtered() {
    var q = val('calAuditQ').toLowerCase(), d = val('calAuditDept');
    return S.items.filter(function (x) {
      if (S.filter === 'pending' && x.status !== 'pending') return false;
      if (S.filter === 'approved' && x.status !== 'approved') return false;
      if (S.filter === 'rejected' && x.status !== 'rejected') return false;
      if (d && deptOf(x) !== d) return false;
      if (q && [x.reason, x.need, x.from, x.dept].join(' ').toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  /* 行事历提交端筛选：部门 + 状态 + 关键词（独立于审核端） */
  function myFiltered() {
    var q = val('calMyQ').toLowerCase(), d = val('calMyDept'), st = val('calMyStatus');
    return S.items.filter(function (x) {
      if (d && deptOf(x) !== d) return false;
      if (st && x.status !== st) return false;
      if (q && [x.reason, x.need, x.from, x.dept].join(' ').toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }
  /* 配套材料筛选：提交端 / 审核端各自独立，互不串扰 */
  function matFiltered(hostId) {
    var prefix = hostId === 'matMyList' ? 'matMy' : 'matAudit';
    var q = val(prefix + 'Q').toLowerCase(), d = val(prefix + 'Dept'), c = val(prefix + 'Cat');
    return M.items.filter(function (it) {
      if (d && deptKey(it) !== d) return false;
      if (c && catLabel(it) !== c) return false;
      if (q && [it.name, it.from, it.dept].join(' ').toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }
  function render() {
    var list = S.items.slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    syncFilterOptions();
    /* 提交页：按提交端自己的条件筛选；自己的行标出「我提交的」 */
    var mt = $('calMyList');
    if (mt) {
      var ml = myFiltered();
      mt.innerHTML = ml.map(function (it) {
        return '<tr>' +
          '<td><input type="checkbox" class="calchk" data-cal="sel" data-id="' + esc(it.id) + '"' +
          (S.sel[it.id] ? ' checked' : '') + '></td>' +
          '<td><b>' + esc(cut(it.reason, 40)) + '</b>' + (mine(it) ? ' <span class="cal-me">我提交的</span>' : '') +
          '<div class="cal-note">' + esc(cut(it.need, 60)) + '</div></td>' +
          '<td>' + esc(it.from || '—') + '</td>' +
          '<td>' + esc(it.dept || '—') + '</td>' +
          '<td>' + statusTag(it) + '</td>' +
          '<td>' + fileLinks(it) + '</td>' +
          '<td>' + (it.rejectReason ? '<span class="cal-rj">' + esc(cut(it.rejectReason, 40)) + '</span>' : '—') + '</td>' +
          '<td class="cal-time">' + fmt(it.createdAt) + '</td></tr>';
      }).join('');
      var me = $('calMyEmpty'); if (me) me.hidden = ml.length > 0;
      var mc = $('calMyCount'); if (mc) mc.textContent = ml.length + ' 项';
    }

    var pend = list.filter(function (x) { return x.status === 'pending'; }).length;
    var ok = list.filter(function (x) { return x.status === 'approved'; }).length;
    var rj = list.filter(function (x) { return x.status === 'rejected'; }).length;
    var st = $('calStats');
    if (st) {
      st.innerHTML = '<div class="stat"><div class="k">全部项目</div><div class="v c">' + list.length + '</div></div>' +
        '<div class="stat"><div class="k">待受理</div><div class="v">' + pend + '</div></div>' +
        '<div class="stat"><div class="k">已通过</div><div class="v">' + ok + '</div></div>' +
        '<div class="stat"><div class="k">已驳回</div><div class="v">' + rj + '</div></div>';
    }
    var at = $('calAuditList');
    if (at) {
      var f = filtered();
      at.innerHTML = f.map(function (it) {
        var canDel = it.status === 'approved' || it.status === 'rejected';
        return '<tr>' +
          '<td><input type="checkbox" class="calchk" data-cal="sel" data-id="' + esc(it.id) + '"' +
          (S.sel[it.id] ? ' checked' : '') + '></td>' +
          '<td><b>' + esc(cut(it.reason, 36)) + '</b><div class="cal-note">需要：' + esc(cut(it.need, 60)) + '</div></td>' +
          '<td>' + esc(it.from || '—') + '</td>' +
          '<td>' + esc(it.dept || '—') + '</td>' +
          '<td>' + statusTag(it) + '</td>' +
          '<td>' + fileLinks(it) + '</td>' +
          '<td>' + (it.rejectReason ? '<span class="cal-rj">' + esc(cut(it.rejectReason, 50)) + '</span>' : '—') + '</td>' +
          '<td class="cal-time">' + fmt(it.createdAt) + '</td>' +
          '<td class="cal-ops">' +
          (it.status === 'pending'
            ? '<button class="btn primary sm" type="button" data-cal="approve" data-id="' + esc(it.id) + '">通过</button>' +
              '<button class="btn ghost sm" type="button" data-cal="reject" data-id="' + esc(it.id) + '">驳回</button>'
            : '<span class="hint">已处理</span>') +
          (canDel ? '<button class="btn ghost sm danger" type="button" data-cal="del" data-id="' + esc(it.id) + '">删除</button>' : '') +
          '</td></tr>';
      }).join('');
      var ae = $('calAuditEmpty'); if (ae) ae.hidden = f.length > 0;
      var ac = $('calAuditCount'); if (ac) ac.textContent = f.length + ' 项';
    }
    syncSelAll();
  }
  function syncSelAll() {
    ['calSubmitSelAll', 'calAuditSelAll'].forEach(function (id) {
      var box = $(id); if (!box) return;
      var list = id === 'calAuditSelAll' ? filtered() : myFiltered();
      box.checked = list.length > 0 && list.every(function (x) { return !!S.sel[x.id]; });
    });
  }
  function selectedIds() {
    return Object.keys(S.sel).filter(function (k) { return S.sel[k] && S.items.some(function (x) { return x.id === k; }); });
  }

  /* ---------------- 审核操作 ---------------- */
  function unlock() {
    var key = ($('calKey') || {}).value || '';
    if (!key.trim()) { toast('请输入行事历审核密钥'); return; }
    api({ action: 'verify', key: key }).then(function () {
      S.unlocked = true; S.key = key;
      var l = $('calLock'), b = $('calBody');
      if (l) l.hidden = true; if (b) b.hidden = false;
      $('calKey').value = '';
      toast('行事历审核端已解锁');
      return refresh(true);
    }).catch(function (e) { toast('密钥校验未通过：' + e.message); });
  }
  function logout() {
    S.unlocked = false; S.key = '';
    var l = $('calLock'), b = $('calBody');
    if (l) l.hidden = false; if (b) b.hidden = true;
    toast('已退出行事历审核端');
  }
  /* 管理员会话：自动解锁审核端，操作由服务端会话放行，无需持有行事历密钥 */
  function setAdmin(on) {
    S.admin = !!on;
    var l = $('calLock'), b = $('calBody');
    if (S.admin) {
      S.unlocked = true; S.key = '';
      if (l) l.hidden = true; if (b) b.hidden = false;
      refresh(true);
    } else if (!S.key) {
      S.unlocked = false;
      if (l) l.hidden = false; if (b) b.hidden = true;
    }
  }

  function needKey() {
    if (!S.unlocked) { toast('请先解锁行事历审核端'); return false; }
    return true;
  }
  function decide(id, decision, reason) {
    if (!needKey() || S.busy) return;
    S.busy = true;
    api({ action: 'decide', key: S.key, id: id, decision: decision, reason: reason || '' })
      .then(function () {
        toast(decision === 'approve' ? '已通过' : '已驳回并附上理由');
        $('calRejectBox').hidden = true; S.rejectId = '';
        return refresh(true);
      }).catch(function (e) { toast('操作失败：' + e.message); })
      .then(function () { S.busy = false; });
  }
  function openReject(id) {
    if (!needKey()) return;
    S.rejectId = id;
    var box = $('calRejectBox');
    if (box) { box.hidden = false; var t = $('calRejectReason'); if (t) { t.value = ''; t.focus(); } }
  }
  function confirmReject() {
    if (!S.rejectId) return;
    var r = (($('calRejectReason') || {}).value || '').trim();
    if (!r) { toast('驳回必须填写理由'); return; }
    /* 批量驳回：S.rejectId 为 '__batch__' 时走批量接口 */
    if (S.rejectId === '__batch__') {
      var ids = selectedIds();
      S.rejectId = '';
      batchDecide(ids, 'reject', r);
      return;
    }
    decide(S.rejectId, 'reject', r);
  }
  /* 批量审核：对勾选的待受理项目统一通过 / 驳回，服务端按统一理由逐条留痕。
   * 非待受理项目由服务端自动跳过并在结果中反馈。 */
  function batchDecide(ids, decision, reason) {
    if (!needKey() || S.busy) return;
    if (!ids || !ids.length) { toast('请先勾选要审核的项目'); return; }
    S.busy = true;
    api({ action: 'batchDecide', key: S.key, ids: ids, decision: decision, reason: reason || '' })
      .then(function (j) {
        var msg = (decision === 'approve' ? '已批量通过 ' : '已批量驳回 ') + (j.changed || ids.length) + ' 项';
        if (j.skipped) msg += '，跳过 ' + j.skipped + ' 项';
        toast(msg);
        var box = $('calRejectBox'); if (box) box.hidden = true;
        Object.keys(S.sel).forEach(function (k) { delete S.sel[k]; });
        return refresh(true);
      }).catch(function (e) { toast('批量审核失败：' + e.message); })
      .then(function () { S.busy = false; });
  }
  function batchRejectOpen() {
    if (!needKey()) return;
    if (!selectedIds().length) { toast('请先勾选要批量驳回的项目'); return; }
    S.rejectId = '__batch__';
    var box = $('calRejectBox');
    if (box) { box.hidden = false; var t = $('calRejectReason'); if (t) { t.value = ''; t.focus(); } }
  }
  function remove(ids) {
    if (!needKey() || !ids.length) { if (!ids.length) toast('请先勾选要删除的项目'); return; }
    var bad = ids.filter(function (id) {
      var it = S.items.filter(function (x) { return x.id === id; })[0];
      return !it || it.status === 'pending';
    });
    if (bad.length) { toast('只能删除「通过」或「已驳回」的项目，待受理项目不可删除'); return; }
    if (!window.confirm('确认删除选中的 ' + ids.length + ' 项行事历项目？此操作不可撤销。')) return;
    S.busy = true;
    api({ action: 'remove', key: S.key, ids: ids }).then(function (j) {
      ids.forEach(function (id) { delete S.sel[id]; });
      toast('已删除 ' + (j.removed || ids.length) + ' 项');
      return refresh(true);
    }).catch(function (e) { toast('删除失败：' + e.message); })
      .then(function () { S.busy = false; });
  }

  /* ---------------- 多选导出 / 预览 ---------------- */
  function exportItems(ids) {
    if (!ids.length) { toast('请先勾选要导出的项目'); return; }
    if (!Z.buildZip) { toast('导出组件未就绪，请刷新页面'); return; }
    toast('正在打包 ' + ids.length + ' 项行事历…');
    var chosen = S.items.filter(function (x) { return ids.indexOf(x.id) >= 0; });
    var entries = [], lines = [];
    entries.push({ name: '行事历导出/', buffer: new Uint8Array(0) });
    lines.push('宸阳书院 · 熔炉终端 · 行事历项目导出');
    lines.push('导出时间：' + fmt(Date.now()) + '    共 ' + chosen.length + ' 项');
    lines.push('说明：本导出与报销数据完全独立，互不影响。');
    lines.push('');

    var jobs = chosen.map(function (it, idx) {
      var folder = '行事历导出/' + pad(idx + 1) + '_' + safeName(it.reason) + '_' + safeName(it.id) + '/';
      var info = [
        '事由：' + (it.reason || ''),
        '需要：' + (it.need || ''),
        '提交人：' + (it.from || ''),
        '提交部门：' + (it.dept || '未填写'),
        '状态：' + (it.status === 'approved' ? '通过' : it.status === 'rejected' ? '已驳回' : '待受理'),
        '驳回理由：' + (it.rejectReason || '—'),
        '提交时间：' + fmt(it.createdAt),
        '处理时间：' + (it.decidedAt ? fmt(it.decidedAt) : '—'),
        '附件：' + ((it.files || []).length) + ' 份',
        '', '附件清单：'
      ];
      var fs = it.files || [];
      fs.forEach(function (f, i) { info.push('  ' + (i + 1) + '. ' + f.name + '（' + f.size + ' 字节）'); });
      entries.push({ name: folder, buffer: new Uint8Array(0) });
      entries.push({ name: folder + '项目信息.txt', buffer: Z.textBuffer(info.join('\r\n')) });
      if (fs.length) {
        entries.push({ name: folder + '附件/', buffer: new Uint8Array(0) });
      }
      lines.push(pad(idx + 1) + '. [' + (it.status === 'approved' ? '通过' : it.status === 'rejected' ? '已驳回' : '待受理') + '] ' +
        it.reason + ' / ' + it.from + ' / 部门 ' + (it.dept || '未填写') + ' / 附件 ' + fs.length + ' 份');

      return Promise.all(fs.map(function (f, i) {
        return fetch('./api/calendar/file?key=' + encodeURIComponent(f.key), { cache: 'no-store' })
          .then(function (r) { if (!r.ok) throw new Error('附件读取失败'); return r.arrayBuffer(); })
          .then(function (b) {
            entries.push({
              name: folder + '附件/' + pad(i + 1) + '_' + safeName(f.name),
              buffer: new Uint8Array(b)
            });
          }).catch(function () {
            entries.push({ name: folder + '附件/' + pad(i + 1) + '_缺失.txt', buffer: Z.textBuffer('附件未能取回：' + f.name) });
          });
      }));
    });

    Promise.all(jobs).then(function () {
      entries.push({ name: '行事历导出/导出清单.txt', buffer: Z.textBuffer(lines.join('\r\n')) });
      var zip = Z.buildZip(entries);
      var d = new Date(), name = '行事历项目_' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
        '_' + chosen.length + '项.zip';
      if (window.CyAppDownload) window.CyAppDownload(zip, name, 'application/zip');
      else fallback(zip, name);
      toast('已打包 ' + chosen.length + ' 项，含全部附件');
    }).catch(function (e) { toast('导出失败：' + e.message); });
  }
  function fallback(bytes, name) {
    var url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
    var a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  }
  function preview(key, name, mime) {
    fetch('./api/calendar/file?key=' + encodeURIComponent(key) + '&mime=' + encodeURIComponent(mime || ''), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('文件不存在'); return r.blob(); })
      .then(function (b) {
        var url = URL.createObjectURL(new Blob([b], { type: mime || 'application/octet-stream' }));
        if (isImage(mime, name)) { window.open(url, '_blank', 'noopener'); }
        else {
          var a = document.createElement('a'); a.href = url; a.download = name || '附件';
          document.body.appendChild(a); a.click(); a.remove();
        }
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      }).catch(function (e) { toast('预览失败：' + e.message); });
  }

  /* ==========================================================
   * 学生会行事历配套材料：四类分开提交 → 格式校验 → 分片上传
   * → 后台按类别汇总 → 学期末按类别分别打包导出（原始字节）
   * 上传即提交：提交人取已登记身份，提交部门选填并自动带出，时间由服务端记录。
   * 数据域 /api/calendar/material 与报销、行事历审批互不相干。
   * ========================================================== */
  var MAT_API = './api/calendar/material';
  var MAT_CHUNK = 1024 * 1024;
  var MAT_MAX = 300 * 1024 * 1024;
  var M = { items: [], rev: 0, busy: false, sel: {}, loading: false, openDepts: {}, allOpen: false };
  var SPEC = (typeof window !== 'undefined' && window.CyMatSpec) || null;
  var CAT_KEYS = ['roster', 'photos', 'plan', 'other'];
  var CNT_IDS = { roster: 'matDropRoster', photos: 'matDropPhotos', plan: 'matDropPlan', other: 'matDropOther' };

  function matApi(body) {
    return fetch(MAT_API, {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = {}; try { j = JSON.parse(txt || '{}'); } catch (e) { }
        if (!r.ok || j.ok === false) throw new Error(j.msg || ('HTTP ' + r.status));
        return j;
      });
    });
  }
  function matUser() {
    try { return (window.CyAppUser && window.CyAppUser()) || ''; } catch (e) { return ''; }
  }
  function appDept() {
    try { return (window.CyAppDept && window.CyAppDept()) || ''; } catch (e) { return ''; }
  }
  function inputDept(id) {
    var el = $(id); return el ? String(el.value || '').trim().slice(0, 40) : '';
  }
  function syncDeptInputs() {
    var v = appDept();
    ['matDept', 'calDept'].forEach(function (id) {
      var el = $(id); if (!el || el.dataset.touched === '1') return;
      /* 只覆盖「仍为自动带出值」的输入框；用户手动改过后不再改写 */
      if (!el.value || el.value === (el.dataset.auto || '')) {
        el.value = v; el.dataset.auto = v;
      }
    });
  }
  function sizeText(n) {
    n = Number(n) || 0;
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }
  function matMsg(html, kind) {
    var b = $('matCheckResult'); if (!b) return;
    b.className = 'mat-check ' + (kind || '');
    b.innerHTML = html;
  }
  function matProgress(text) {
    var p = $('matProgress'); if (p) { p.textContent = text || ''; p.hidden = !text; }
  }
  function catKey(it) { return SPEC ? SPEC.catKey(it) : 'other'; }
  function catLabel(it) { return SPEC ? SPEC.labelOf(it) : '其他'; }
  /* 部门（即用户语境下的「项目」）：提交部门留空时记为「未填写」 */
  function deptKey(it) { return String(it.dept || '').trim() || '未填写'; }
  function matTag(it) {
    var legacy = !SPEC || !SPEC.catOf(it.category);
    return '<span class="mat-tag' + (legacy ? ' legacy' : '') + ' t-' + catKey(it) + '">' + esc(catLabel(it)) + '</span>';
  }
  function matNote(it) {
    if (it.planType) return '<div class="cal-note">策划案类型：' + esc(it.planType) + '</div>';
    if (it.parts && it.parts.length) return '<div class="cal-note">旧版总包：' +
      esc(it.parts.map(function (p) { return p.name; }).join(' / ')) + '</div>';
    return '';
  }
  function clearMatInputs() {
    var list = document.querySelectorAll('[data-mat-file]');
    Array.prototype.forEach.call(list, function (x) { try { x.value = ''; } catch (e) { } });
  }
  /* 把一批材料按「类别」切成子区块，渲染为部门(项目)展开后的内容 */
  function renderMatDeptBody(items, editable) {
    var buckets = {}, order = [];
    items.forEach(function (it) {
      var l = catLabel(it);
      if (!buckets[l]) { buckets[l] = []; order.push(l); }
      buckets[l].push(it);
    });
    var ordered = [];
    if (SPEC) SPEC.CATS.forEach(function (c) { if (buckets[c.label]) ordered.push(c.label); });
    if (buckets['历史总包']) ordered.push('历史总包');
    return ordered.map(function (l) {
      var fs = buckets[l];
      var rows = fs.map(function (it) {
        var chk = editable
          ? '<td><input type="checkbox" class="calchk" data-cal="matSel" data-id="' + esc(it.id) + '"' +
            (M.sel[it.id] ? ' checked' : '') + '></td>' : '';
        var ops = '<button class="btn ghost sm" type="button" data-cal="matDownload" data-key="' + esc(it.key) +
          '" data-name="' + esc(it.name) + '">下载原文件</button>' +
          (editable ? '<button class="btn ghost sm danger" type="button" data-cal="matDel" data-id="' + esc(it.id) +
            '">删除</button>' : '');
        return '<tr>' + chk + '<td>' + matTag(it) + '</td>' +
          '<td><b>' + esc(cut(it.name, 46)) + '</b>' + matNote(it) + '</td>' +
          '<td>' + esc(it.from || '—') + '</td>' +
          '<td>' + sizeText(it.size) + '</td><td class="cal-time">' + fmt(it.createdAt) + '</td>' +
          '<td class="cal-ops">' + ops + '</td></tr>';
      }).join('');
      return '<div class="mat-cat-sec"><div class="mat-cat-sec-hd">' + esc(l) + '（' + fs.length + ' 份）</div>' +
        '<div class="table-wrap"><table class="tbl"><thead><tr>' +
        (editable ? '<th style="width:34px"></th>' : '') +
        '<th>类别</th><th>文件名 / 策划案类型</th><th>提交人</th><th>大小</th><th>时间</th><th class="c-act">操作</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div></div>';
    }).join('');
  }
  /* 按「提交部门（项目）」折叠分组渲染；editable=true 时带勾选 / 删除 / 部门导出 */
  function renderMatGroups(hostId, editable) {
    var box = $(hostId); if (!box) return;
    var list = matFiltered(hostId);
    var ctrl = '<div class="mat-grp-tools">' +
      '<button class="btn ghost sm" type="button" data-cal="matToggleAll">' + (M.allOpen ? '收起全部' : '展开全部') + '</button>' +
      '<span class="hint">点击部门（项目）展开，查看其提交的各类资料</span></div>';
    if (!list.length) { box.innerHTML = ctrl + '<div class="mat-groups-empty">还没有任何已收集的配套材料</div>'; return; }
    var map = {}, order = [];
    list.forEach(function (it) {
      var d = deptKey(it);
      if (!map[d]) { map[d] = []; order.push(d); }
      map[d].push(it);
    });
    order.sort();
    var html = order.map(function (d) {
      var items = map[d], open = !!M.openDepts[d];
      var cnt = {};
      items.forEach(function (x) { var l = catLabel(x); cnt[l] = (cnt[l] || 0) + 1; });
      var badges = SPEC ? SPEC.CATS.map(function (c) { return c.no + c.label + ' ' + (cnt[c.label] || 0); }).join('　') : '';
      if (cnt['历史总包']) badges += '　历史总包 ' + cnt['历史总包'];
      var deptAll = items.length > 0 && items.every(function (x) { return !!M.sel[x.id]; });
      var selAll = editable
        ? '<input type="checkbox" class="calchk" title="全选 / 取消全选本部门" data-cal="matDeptSel" data-dept="' + esc(d) + '"' +
          (deptAll ? ' checked' : '') + '>' : '';
      var expBtn = editable
        ? '<button class="btn ghost sm" type="button" data-cal="matExportDept" data-dept="' + esc(d) + '">导出该部门</button>' : '';
      var body = open ? renderMatDeptBody(items, editable) : '';
      return '<div class="mat-group">' +
        '<div class="mat-group-hd"><span class="mat-group-toggle" data-cal="matToggle" data-dept="' + esc(d) + '">' +
        '<span class="arr">' + (open ? '▾' : '▸') + '</span><b class="mat-grp-name">' + esc(d) + '</b>' +
        '<span class="mat-grp-cnt">' + items.length + ' 份 · ' + badges + '</span></span>' +
        '<span class="spacer"></span>' + selAll + expBtn + '</div>' +
        '<div class="mat-group-body"' + (open ? '' : ' hidden') + '>' + body + '</div></div>';
    }).join('');
    box.innerHTML = ctrl + '<div class="mat-groups">' + html + '</div>';
  }
  function renderMat() {
    var list = M.items.slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    var counts = { roster: 0, photos: 0, plan: 0, other: 0 };
    var people = {}, total = 0, depts = {};
    list.forEach(function (x) {
      counts[catKey(x)] = (counts[catKey(x)] || 0) + 1;
      people[x.from || '未登记'] = 1;
      depts[deptKey(x)] = 1;
      total += Number(x.size) || 0;
    });
    CAT_KEYS.forEach(function (k) {
      var el = $(CNT_IDS[k]); if (el) el.textContent = counts[k] + ' 份';
    });
    var my = $('matMyList');
    if (my) { renderMatGroups('matMyList', false); var c = $('matMyCount'); if (c) c.textContent = matFiltered('matMyList').length + ' 份'; }
    var st = $('matStats');
    if (st) {
      st.innerHTML =
        '<div class="stat"><div class="k">提交部门(项目)</div><div class="v c">' + Object.keys(depts).length + '</div></div>' +
        '<div class="stat"><div class="k">材料总份数</div><div class="v">' + list.length + '</div></div>' +
        '<div class="stat"><div class="k">活动负责人</div><div class="v">' + Object.keys(people).length + '</div></div>' +
        '<div class="stat"><div class="k">材料总体积</div><div class="v">' + sizeText(total) + '</div></div>';
    }
    var at = $('matAuditList');
    if (at) { renderMatGroups('matAuditList', true); var ac = $('matAuditCount'); if (ac) ac.textContent = matFiltered('matAuditList').length + ' 份'; }
    var who = $('matCurrentUser');
    if (who) who.textContent = matUser() || '未登记（可在右上角「身份登记」后自动署名）';
    syncDeptInputs();
  }
  function refreshMat(silent) {
    if (M.loading) return Promise.resolve();
    M.loading = true;
    return matApi({ action: 'list' }).then(function (j) {
      M.items = j.items || []; M.rev = j.rev || 0; renderMat();
    }).catch(function (e) { if (!silent) toast('配套材料汇总加载失败：' + e.message); })
      .then(function () { M.loading = false; });
  }
  function planType() {
    var el = $('matPlanType'); return el ? String(el.value || '').trim() : '';
  }
  /* 一次拖入 / 选中的一批文件：先本地批校验，再逐份读字节并上传 */
  function onMatFiles(cat, fileList) {
    if (M.busy) { toast('正在上传上一批材料，请稍候'); return; }
    matMsg(''); matProgress('');
    var files = Array.prototype.slice.call(fileList || []);
    if (!SPEC) {
      matMsg('<b>✗ 上传失败：规范校验组件未就绪，请刷新页面重试</b>', 'bad'); return;
    }
    var c = SPEC.catOf(cat);
    if (!c) { matMsg('<b>✗ 上传失败：未找到对应的提交类别</b>', 'bad'); return; }
    var pt = cat === 'plan' ? planType() : '';
    var v = SPEC.checkBatch(cat, pt, files.map(function (f) { return { name: f.name, size: f.size }; }));
    if (!v.ok) {
      matMsg('<b>✗ ' + esc(v.msg) + '</b><div>本次文件均未被上传，请按上方规范整理后重新拖入对应类别的上传区。</div>', 'bad');
      toast('上传失败，材料未提交'); return;
    }
    uploadBatch(files, cat, pt, c.label);
  }
  function uploadOne(f, u8, cat, pt, seq, total) {
    var up = 'up' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    var chunks = Math.max(1, Math.ceil(u8.length / MAT_CHUNK)), i = 0;
    matProgress('第 ' + seq + ' / ' + total + ' 份：0 / ' + chunks + ' 分片');
    function step() {
      if (i >= chunks) {
        matProgress('第 ' + seq + ' / ' + total + ' 份：服务端最终校验并归档…');
        return matApi({
          action: 'commit', uploadId: up, name: f.name, size: u8.length,
          category: cat, planType: pt, from: matUser(),
          dept: inputDept('matDept'), clientId: cid()
        });
      }
      var slice = u8.subarray(i * MAT_CHUNK, Math.min((i + 1) * MAT_CHUNK, u8.length));
      return matApi({ action: 'chunk', uploadId: up, index: i, data: b64(slice) }).then(function () {
        i++;
        matProgress('第 ' + seq + ' / ' + total + ' 份：已上传 ' + i + ' / ' + chunks + ' 分片');
        return step();
      });
    }
    return step().catch(function (e) {
      return matApi({ action: 'abort', uploadId: up }).catch(function () { }).then(function () { throw e; });
    });
  }
  function uploadBatch(files, cat, pt, label) {
    M.busy = true;
    var done = 0;
    matMsg('<b>✓ 格式校验通过，正在上传到「' + esc(label) + '」…</b><div>共 ' + files.length +
      ' 份文件，依次上传；每份都由服务端再次校验，失败的文件不会保存。</div>', 'ok');
    function next() {
      if (done >= files.length) {
        matMsg('<b>✓ 上传成功</b><div>「' + esc(label) + '」共 ' + done +
          ' 份文件已汇入后台，审核端可按类别汇总并分别导出。</div>', 'ok');
        matProgress(''); M.busy = false; clearMatInputs();
        toast('配套材料已提交'); return refreshMat(true);
      }
      var f = files[done];
      return readAsBytes(f).then(function (u8) {
        var one = SPEC.checkOne(cat, pt, f.name, u8.length, u8);
        if (!one.ok) throw new Error(one.msg);
        return uploadOne(f, u8, cat, pt, done + 1, files.length);
      }).then(function () { done++; return next(); });
    }
    return next().catch(function (e) {
      matMsg('<b>✗ 上传失败：' + esc(e.message) + '</b><div>已完成的文件已保存，未完成的临时数据已从后台清除，可重新拖入。</div>', 'bad');
      matProgress(''); M.busy = false; toast('上传失败：' + e.message);
      return refreshMat(true);
    });
  }
  function matDownload(key, name) {
    var a = document.createElement('a');
    a.href = './api/calendar/material/file?key=' + encodeURIComponent(key) + '&dl=1';
    a.download = name || '材料';
    document.body.appendChild(a); a.click(); a.remove();
  }
  /* dept 为空 → 全部（ZIP 内按部门→类别分文件夹）；否则只导出该部门的一个 ZIP */
  function matExport(dept) {
    if (!needKey()) return;
    var wantDept = String(dept || '').trim();
    var picked = wantDept ? M.items.filter(function (x) { return deptKey(x) === wantDept; }) : M.items;
    if (!picked.length) { toast(wantDept ? ('「' + wantDept + '」暂无已收集的材料') : '暂无已收集的配套材料'); return; }
    if (M.busy) { toast('正在上传，请稍候'); return; }
    toast('正在汇总并逐份校验 ' + picked.length + ' 份文件…');
    var btns = document.querySelectorAll('[data-cal="matExportAll"],[data-cal="matExportDept"]');
    Array.prototype.forEach.call(btns, function (b) { b.disabled = true; });
    fetch(MAT_API, {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'exportAll', key: S.key, dept: wantDept })
    }).then(function (r) {
      if (r.ok) return r.blob();
      return r.text().then(function (t) {
        var j = {}; try { j = JSON.parse(t); } catch (e) { }
        throw new Error(j.msg || ('HTTP ' + r.status));
      });
    }).then(function (blob) { return blob.arrayBuffer(); })
      .then(function (ab) {
        var d = new Date();
        var fname = (wantDept ? wantDept + '_配套材料' : '行事历配套材料') + '_学期末_' + d.getFullYear() +
          pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + picked.length + '份.zip';
        var bytes = new Uint8Array(ab);
        if (window.CyAppDownload) window.CyAppDownload(bytes, fname, 'application/zip');
        else fallback(bytes, fname);
        toast('已完整导出 ' + picked.length + ' 份文件（原始字节，按部门→类别归档）');
      }).catch(function (e) { toast('导出失败：' + e.message); })
      .then(function () {
        Array.prototype.forEach.call(btns, function (b) { b.disabled = false; });
      });
  }
  function matRemove(ids) {
    if (!needKey() || !ids.length) { if (!ids.length) toast('请先勾选要删除的材料'); return; }
    if (!window.confirm('确认删除选中的 ' + ids.length + ' 份配套材料？文件本体也会一并删除，不可撤销。')) return;
    matApi({ action: 'remove', key: S.key, ids: ids }).then(function (j) {
      ids.forEach(function (x) { delete M.sel[x]; });
      toast('已删除 ' + (j.removed || ids.length) + ' 份');
      return refreshMat(true);
    }).catch(function (e) { toast('删除失败：' + e.message); });
  }
  function bindMatDrop() {
    var zones = document.querySelectorAll('[data-drop]');
    Array.prototype.forEach.call(zones, function (dz) {
      if (dz.dataset.bound) return;
      dz.dataset.bound = '1';
      ['dragenter', 'dragover'].forEach(function (t) {
        dz.addEventListener(t, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.add('over'); });
      });
      ['dragleave', 'drop'].forEach(function (t) {
        dz.addEventListener(t, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.remove('over'); });
      });
      dz.addEventListener('drop', function (e) {
        var fs = e.dataTransfer && e.dataTransfer.files;
        if (fs && fs.length) onMatFiles(dz.dataset.drop, fs);
      });
      dz.addEventListener('click', function (e) {
        if (e.target.closest('label, button, input, select')) return;
        var inp = dz.querySelector('[data-mat-file]'); if (inp) inp.click();
      });
    });
    /* 阻止浏览器把拖到页面空白处的文件直接打开 */
    ['dragover', 'drop'].forEach(function (t) {
      document.addEventListener(t, function (e) { e.preventDefault(); });
    });
  }

  /* ---------------- 事件 ---------------- */
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-cal]'); if (!t) return;
    var a = t.dataset.cal, id = t.dataset.id;
    if (a === 'submit') { e.preventDefault(); submit(); }
    else if (a === 'unpick') { S.picked.splice(Number(t.dataset.i), 1); renderPicked(); }
    else if (a === 'refresh') { refresh(); toast('已刷新'); }
    else if (a === 'unlock') unlock();
    else if (a === 'logout') logout();
    else if (a === 'approve') decide(id, 'approve');
    else if (a === 'reject') openReject(id);
    else if (a === 'batchApprove') batchDecide(selectedIds(), 'approve');
    else if (a === 'batchRejectOpen') batchRejectOpen();
    else if (a === 'rejectConfirm') confirmReject();
    else if (a === 'rejectCancel') { var b = $('calRejectBox'); if (b) b.hidden = true; S.rejectId = ''; }
    else if (a === 'del') remove([id]);
    else if (a === 'delSel') remove(selectedIds());
    else if (a === 'exportSel') exportItems(selectedIds());
    else if (a === 'preview') { e.preventDefault(); preview(t.dataset.key, t.dataset.name, t.dataset.mime); }
    else if (a === 'matDownload') matDownload(t.dataset.key, t.dataset.name);
    else if (a === 'matRefresh') { refreshMat(); toast('已刷新'); }
    else if (a === 'matExportAll') matExport('');
    else if (a === 'matExportDept') matExport(t.dataset.dept);
    else if (a === 'matToggle') { var dd = t.dataset.dept; M.openDepts[dd] = !M.openDepts[dd]; if (!M.openDepts[dd]) M.allOpen = false; renderMat(); }
    else if (a === 'matToggleAll') { M.allOpen = !M.allOpen; M.openDepts = {}; if (M.allOpen) { var dk = {}; M.items.forEach(function (x) { dk[deptKey(x)] = 1; }); Object.keys(dk).forEach(function (k) { M.openDepts[k] = 1; }); } renderMat(); }
    else if (a === 'matDel') matRemove([t.dataset.id]);
    else if (a === 'matDelSel') matRemove(Object.keys(M.sel).filter(function (k) { return M.sel[k]; }));
    else if (a === 'toggleSecret') {
      var inp = $('calKey'); if (!inp) return;
      var masked = inp.classList.toggle('secret');
      t.textContent = masked ? '显示' : '隐藏';
    }
  });
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (t && (t.id === 'matDept' || t.id === 'calDept')) t.dataset.touched = '1';
    if (!t || !t.id) return;
    /* 各模块筛选独立：只重绘所属列表，不触碰其它数据域 */
    if (t.id === 'calMyQ' || t.id === 'calAuditQ') { calFilterSave(t.id); render(); }
    else if (t.id === 'matMyQ' || t.id === 'matAuditQ') { calFilterSave(t.id); renderMat(); }
  });
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t.id === 'calFiles' && t.files && t.files.length) { onPick(t.files); t.value = ''; }
    else if (t.id === 'calCameraFile' && t.files && t.files.length) { onPick(t.files); t.value = ''; }
    else if (t.dataset && t.dataset.matFile && t.files && t.files.length) { onMatFiles(t.dataset.matFile, t.files); t.value = ''; }
    else if (t.dataset.cal === 'matSel') { M.sel[t.dataset.id] = t.checked; renderMat(); }
    else if (t.dataset.cal === 'matDeptSel') { var d3 = t.dataset.dept, on = !!t.checked; M.items.forEach(function (x) { if (deptKey(x) === d3) M.sel[x.id] = on; }); renderMat(); }
    else if (t.id === 'calFilter') { S.filter = t.value; calFilterSave(t.id); render(); }
    else if (t.id === 'calMyDept' || t.id === 'calMyStatus') { calFilterSave(t.id); render(); }
    else if (t.id === 'calAuditDept') { calFilterSave(t.id); render(); }
    else if (t.id === 'matMyDept' || t.id === 'matMyCat') { calFilterSave(t.id); renderMat(); }
    else if (t.id === 'matAuditDept' || t.id === 'matAuditCat') { calFilterSave(t.id); renderMat(); }
    else if (t.classList.contains('calchk')) { S.sel[t.dataset.id] = t.checked; syncSelAll(); }
    else if (t.id === 'calSubmitSelAll' || t.id === 'calAuditSelAll') {
      var list = t.id === 'calAuditSelAll' ? filtered() : myFiltered();
      list.forEach(function (x) { S.sel[x.id] = t.checked; });
      render();
    }
  });

  window.CyCalendar = {
    setAdmin: setAdmin,
    setActive: function (tab) {
      S.tab = tab;
      if (tab === 'calsubmit' || tab === 'calaudit') { refresh(true); refreshMat(true); startPoll(); }
      else if (tab === 'overview') { refresh(true).then(function () { if (window.CyAppOverviewRefresh) window.CyAppOverviewRefresh(); }); refreshMat(true).then(function () { if (window.CyAppOverviewRefresh) window.CyAppOverviewRefresh(); }); stopPoll(); }
      else stopPoll();
    },
    count: function () { return S.items.length; },
    refresh: refresh,
    clearFilters: calFilterClear,
    /* 只读快照：供数据看板统计，返回副本避免外部改写内部数据 */
    snapshot: function () {
      return { items: S.items.slice(), materials: M.items.slice(), cats: SPEC ? SPEC.CATS.map(function (c) { return c.label; }) : [] };
    }
  };
  function boot() { renderPicked(); refresh(true); bindMatDrop(); syncDeptInputs(); refreshMat(true); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else { boot(); }
})();
