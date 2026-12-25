/* ============================================================
   宸阳书院 · 熔炉终端 — IGNITION SEQUENCE (v46)
   A「熔炉点火」：原生成视频，约 8 秒；B「高炉再燃」：纯 SVG/CSS，15 秒。
   双序列每次随机播放；静音自动播放、任意键/点击跳过；设置页可永久关闭；
   尊重「减少动态效果」；视频不可用时回退纯 CSS 炉心。
   ============================================================ */
(function () {
  'use strict';
  var KEY = 'cy_boot_sequence_v1';
  var SEQUENCES = {
    a: {
      duration: 8200,
      label: '重工启动序列 · 熔炉点火',
      code: 'BOOT SEQ // 08.04 // MK.IV',
      small: 'CHENYANG ACADEMY · OPERATIONS CORE',
      main: '熔炉终端 <em>//</em> 启动序列'
    },
    b: {
      duration: 15000,
      label: '重工启动序列 · 高炉再燃',
      code: 'COLD START // TL-07 // B-SEQ',
      small: 'FOUNDRY 07 · THERMAL HEART RE-IGNITION',
      main: '高炉再燃 <em>//</em> 炉心点火'
    }
  };
  var root = document.getElementById('cyBoot');
  if (!root) return;
  var video = document.getElementById('cyBootVideo');
  var bar = document.getElementById('cyBootBar');
  var skip = document.getElementById('cyBootSkip');
  var toggle = document.getElementById('bootToggle');
  var stateText = document.getElementById('bootStateText');
  var preview = document.getElementById('bootPreview');
  var codeText = document.getElementById('cyBootCode');
  var smallText = document.getElementById('cyBootSmall');
  var mainText = document.getElementById('cyBootMain');
  var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  var active = false;
  var autoPlay = false;
  var raf = 0;
  var hideTimer = 0;
  var startAt = 0;
  var closing = false;
  var variant = 'a';
  var lastVariant = '';

  function getPref() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function setPref(on) {
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch (e) { /* 本机存储不可用时只影响记忆 */ }
  }
  function enabled() { return getPref() !== '0'; }

  function syncSetting() {
    if (!toggle) return;
    var on = enabled();
    toggle.setAttribute('aria-checked', on ? 'true' : 'false');
    toggle.classList.toggle('is-on', on);
    if (stateText) stateText.textContent = '当前：' + (on ? '已开启 · 双序列随机' : '已关闭（仍可预览）');
  }

  /* —— 选择序列：每次进入 / 每次预览均独立随机 —— */
  function pickVariant() {
    return Math.random() < 0.5 ? 'a' : 'b';
  }

  function configure(next) {
    variant = next;
    var seq = SEQUENCES[next];
    root.classList.toggle('seq-a', next === 'a');
    root.classList.toggle('seq-b', next === 'b');
    root.setAttribute('aria-label', seq.label);
    if (codeText) codeText.textContent = seq.code;
    if (smallText) smallText.textContent = seq.small;
    if (mainText) mainText.innerHTML = seq.main;
  }

  function hideNow() {
    clearTimeout(hideTimer);
    root.hidden = true;
    root.classList.remove('is-open', 'is-leaving', 'has-video');
    document.documentElement.classList.remove('ef-booting');
    document.body.classList.remove('ef-boot-active');
  }

  function finish(byUser) {
    if (!active || closing) return;
    closing = true;
    active = false;
    cancelAnimationFrame(raf);
    try { if (video) video.pause(); } catch (e) {}
    if (bar) bar.style.transform = 'scaleX(1)';
    root.classList.remove('is-open');
    root.classList.add('is-leaving');
    document.body.classList.remove('ef-boot-active');
    document.documentElement.classList.remove('ef-booting');
    var delay = (reduce && reduce.matches) ? 0 : 440;
    hideTimer = setTimeout(function () {
      closing = false;
      hideNow();
      try {
        document.dispatchEvent(new CustomEvent('efboot:done', { detail: { skipped: !!byUser, auto: autoPlay, variant: variant } }));
      } catch (e) {}
    }, delay);
    autoPlay = false;
  }

  function loop(now) {
    if (!active) return;
    var dur = SEQUENCES[variant].duration;
    if (variant === 'a' && video && isFinite(video.duration) && video.duration > 1.5) dur = video.duration * 1000;
    var p = Math.max(0, Math.min(1, (now - startAt) / dur));
    if (bar) bar.style.transform = 'scaleX(' + p.toFixed(4) + ')';
    if (p >= 1) { finish(false); return; }
    raf = requestAnimationFrame(loop);
  }

  function open(auto, requested) {
    if (active) return;
    clearTimeout(hideTimer);
    closing = false;
    active = true;
    autoPlay = auto !== false;
    var next = requested === 'a' || requested === 'b' ? requested : pickVariant();
    lastVariant = next;
    configure(next);
    root.hidden = false;
    root.removeAttribute('aria-hidden');
    root.classList.remove('is-leaving', 'has-video');
    document.documentElement.classList.add('ef-booting');
    document.body.classList.add('ef-boot-active');
    if (bar) bar.style.transform = 'scaleX(0)';
    /* 双 rAF 确保 display 切换后过渡生效 */
    requestAnimationFrame(function () { requestAnimationFrame(function () { if (active) root.classList.add('is-open'); }); });
    if (video) {
      if (next === 'a') {
        video.muted = true;
        video.defaultMuted = true;
        try { video.currentTime = 0; } catch (e) {}
        var playPromise = null;
        try { playPromise = video.play(); } catch (e) {}
        if (playPromise && playPromise.catch) playPromise.catch(function () { /* 自动播放受限时保留纯 CSS 炉心 */ });
      } else {
        try { video.pause(); video.currentTime = 0; } catch (e) {}
        root.classList.remove('has-video');
      }
    }
    startAt = performance.now();
    raf = requestAnimationFrame(loop);
    try { if (skip) skip.focus({ preventScroll: true }); } catch (e) {}
  }

  /* —— 交互：点击任意处 / 任意键跳过 —— */
  root.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#cyBootSkip')) { finish(true); return; }
    if (active) finish(true);
  });
  root.addEventListener('pointermove', function (e) {
    if (!active) return;
    root.style.setProperty('--mx', (e.clientX || 0) + 'px');
    root.style.setProperty('--my', (e.clientY || 0) + 'px');
  }, { passive: true });
  document.addEventListener('keydown', function (e) {
    if (!active) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    finish(true);
  }, true);
  if (video) {
    video.addEventListener('playing', function () { if (active && variant === 'a') root.classList.add('has-video'); });
    video.addEventListener('ended', function () { if (active && variant === 'a') finish(false); });
    video.addEventListener('error', function () { if (active && variant === 'a') root.classList.remove('has-video'); });
  }
  window.addEventListener('pagehide', function () {
    if (active) { cancelAnimationFrame(raf); try { if (video) video.pause(); } catch (e) {} }
  }, { once: true });

  /* —— 设置页 —— */
  if (toggle) {
    toggle.addEventListener('click', function () {
      var next = !enabled();
      setPref(next);
      syncSetting();
      try {
        if (typeof window.toast === 'function') window.toast(next ? '开机动画已开启，下次进入将随机播放熔炉或高炉序列' : '开机动画已关闭，下次进入直接到工作台');
      } catch (e) {}
    });
  }
  if (preview) {
    preview.addEventListener('click', function () { open(false); });
  }
  syncSetting();

  /* —— 首次自动播放 —— */
  var startAuto = function () {
    if (enabled() && !(reduce && reduce.matches)) open(true);
    else hideNow();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startAuto, { once: true });
  else startAuto();

  /* 兼容旧浏览器：无动画能力则直接隐藏 */
  if (typeof requestAnimationFrame !== 'function') hideNow();

  window.EF_BOOT = {
    play: function (which) { open(false, which); },
    skip: function () { finish(true); },
    enabled: enabled,
    isActive: function () { return active; },
    currentVariant: function () { return variant; },
    lastVariant: function () { return lastVariant; },
    duration: function () { return SEQUENCES[variant].duration; },
    key: KEY
  };
})();
