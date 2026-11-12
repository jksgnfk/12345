/* ============================================================
 * 界面外观 · OPERATOR ARCHIVE
 * 仅负责 8 张美术素材的展示与本机背景偏好，不接触任何业务数据。
 * 偏好键 cy_web_visual_v1 只存「选中了第几张图」这一个数字。
 * ============================================================ */
(function () {
  'use strict';

  var ARTS = [
    { file: './art/ak-01.jpg',  name: '作战记录 · 01', tag: 'EXUSIAI' },
    { file: './art/ak-02.jpg',  name: '田间档案 · 02', tag: 'SHU' },
    { file: './art/ak-03.jpg',  name: '干员档案 · 03', tag: 'LAPPLAND' },
    { file: './art/ak-04.webp', name: '炎国记事 · 04', tag: 'SUI' },
    { file: './art/ak-05.jpg',  name: '午后合同 · 05', tag: 'LEMUEN' },
    { file: './art/ak-06.webp', name: '静默回廊 · 06', tag: 'EXECUTOR' },
    { file: './art/ak-07.webp', name: '企鹅物流 · 07', tag: 'PENGUIN' },
    { file: './art/ak-08.jpg',  name: '基点档案 · 08', tag: 'BASEPOINT' }
  ];
  var K = 'cy_web_visual_v1';
  var cur = 1;                       // 默认第 02 张：远景留白多，做背景不压文字

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }
  function load() {
    try {
      var v = parseInt(localStorage.getItem(K), 10);
      if (v >= 0 && v < ARTS.length) cur = v;
    } catch (e) { }
  }
  function save() { try { localStorage.setItem(K, String(cur)); } catch (e) { } }

  function apply() {
    var a = ARTS[cur];
    var url = 'url("' + a.file + '")';
    var layer = document.querySelector('#artLayer .art-img');
    if (layer) layer.style.backgroundImage = url;
    var hero = $('heroArt');
    if (hero) hero.style.backgroundImage = url;
    var cap = $('heroArtTag');
    if (cap) cap.textContent = a.tag + ' / ' + a.name;
    document.querySelectorAll('#artPicker .art-cell').forEach(function (el) {
      el.classList.toggle('on', Number(el.dataset.idx) === cur);
    });
  }

  function renderPicker() {
    var box = $('artPicker');
    if (!box) return;
    box.innerHTML = ARTS.map(function (a, i) {
      return '<button type="button" class="art-cell' + (i === cur ? ' on' : '') + '" data-visual="pick" data-idx="' + i + '" title="' + esc(a.name) + '">' +
        '<span class="art-cell-img" style="background-image:url(\'' + a.file + '\')"></span>' +
        '<span class="art-cell-no">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="art-cell-name">' + esc(a.name) + '</span>' +
        '</button>';
    }).join('');
  }

  function lightbox(i) {
    var a = ARTS[i];
    if (!a) return;
    var box = document.createElement('div');
    box.className = 'art-lightbox';
    box.innerHTML = '<div class="art-lb-inner">' +
      '<img src="' + a.file + '" alt="' + esc(a.name) + '">' +
      '<div class="art-lb-bar"><span>[' + String(i + 1).padStart(2, '0') + ' / 08] &nbsp;' + esc(a.tag) + ' · ' + esc(a.name) + '</span>' +
      '<button type="button" class="btn ghost sm" data-visual="closeLb">关闭 ×</button></div>' +
      '</div>';
    box.addEventListener('click', function (e) {
      if (e.target === box || (e.target.closest && e.target.closest('[data-visual="closeLb"]'))) box.remove();
    });
    document.body.appendChild(box);
  }

  function clock() {
    var el = $('heroClock');
    if (!el) return;
    var d = new Date(), p = function (x) { return String(x).padStart(2, '0'); };
    var w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    el.textContent = d.getFullYear() + '.' + p(d.getMonth() + 1) + '.' + p(d.getDate()) +
      '  星期' + w + '  ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  document.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-visual]');
    if (!el) return;
    var act = el.dataset.visual;
    if (act === 'pick') {
      cur = Number(el.dataset.idx) || 0;
      save(); apply();
    } else if (act === 'preview') {
      lightbox(cur);
    } else if (act === 'reset') {
      cur = 1; save(); apply();
    }
  });

  function init() {
    load();
    renderPicker();
    apply();
    clock();
    setInterval(clock, 30000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.CyVisual = { apply: apply, current: function () { return ARTS[cur]; }, count: ARTS.length };
})();
