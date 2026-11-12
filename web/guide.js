/* 新用户使用说明书弹窗 + 「日程 · 待办」内嵌页面控制
 * 纯前端：不读取任何业务数据，不发起任何网络请求。 */
(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }

  function openGuide() {
    var m = $('guideModal'), k = $('guideMask');
    if (!m || !k) return;
    k.hidden = false;
    m.hidden = false;
  }
  function closeGuide() {
    var m = $('guideModal'), k = $('guideMask');
    if (m) m.hidden = true;
    if (k) k.hidden = true;
  }

  document.addEventListener('click', function (e) {
    if (e.target.id === 'guideMask') { closeGuide(); return; }
    var el = e.target.closest && e.target.closest('[data-act]');
    if (!el) return;
    var act = el.dataset.act;
    if (act === 'openGuide') { e.preventDefault(); openGuide(); }
    else if (act === 'closeGuide') { e.preventDefault(); closeGuide(); }
    else if (act === 'todoReload') {
      e.preventDefault();
      var f = $('todoFrame');
      if (f) {
        try { f.contentWindow.location.reload(); }
        catch (err) { f.src = './todo.html?embed=1'; }
      }
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('guideModal') && !$('guideModal').hidden) closeGuide();
  });

  window.CyPlanner = {
    onShow: function () {
      var f = $('todoFrame');
      if (f && !f.getAttribute('src')) f.src = './todo.html?embed=1';
    }
  };
  window.CyGuide = { open: openGuide, close: closeGuide };
})();
