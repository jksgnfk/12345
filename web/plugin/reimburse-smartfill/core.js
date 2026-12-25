/*
 * 报销智填 · 纯本地规则核心（无网络、无依赖）
 * 供浏览器 content script 与 Node 单元测试共用。
 * OCR 只负责“把图片读成文字”；分类、金额和字段提取都在这里透明完成。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CySmartFillCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MAT_LABELS = {
    invoice: '发票', plan: '策划案（附预算表）', pay: '支付截图',
    purchase: '商品购买截图', proof: '证明材料', claim: '领用清单', other: '其他（备用）'
  };
  var TYPE_LABELS = ['活动', '采购', '差旅', '培训', '其他'];
  var PAY_LABELS = ['学生付款', '老师工资卡付款', '老师公务卡', '老师对公卡付款', '学校对公账户付款'];

  // 词条权重：命中文件名后再加权，避免票面里顺带出现的“购买”压过“发票”。
  var CATEGORY_RULES = {
    invoice: [
      ['增值税专用发票', 8], ['增值税普通发票', 8], ['电子发票', 7], ['发票号码', 7],
      ['发票代码', 7], ['价税合计', 7], ['销售方名称', 5], ['购买方名称', 4], ['纳税人识别号', 4],
      ['发票', 5], ['票据', 3], ['invoice', 5], ['fapiao', 5], ['invoice no', 4]
    ],
    plan: [
      ['活动策划', 7], ['策划方案', 7], ['策划案', 7], ['策划书', 6], ['活动方案', 6],
      ['预算表', 6], ['经费预算', 6], ['预算明细', 6], ['红头文件', 5], ['会议议程', 4],
      ['活动流程', 4], ['实施方案', 5], ['策划', 4], ['预算', 3], ['方案', 2],
      ['proposal', 4], ['budget', 3], ['plan', 2]
    ],
    pay: [
      ['支付成功', 8], ['付款成功', 8], ['支付截图', 7], ['付款截图', 7], ['支付凭证', 6],
      ['付款凭证', 6], ['交易记录', 5], ['支付记录', 5], ['微信支付', 5], ['支付宝', 5],
      ['付款金额', 5], ['支付金额', 5], ['实付', 4], ['转账', 4], ['汇款', 4],
      ['付款', 3], ['支付', 3], ['账单', 3], ['收款方', 3], ['余额宝', 2], ['花呗', 2],
      ['零钱', 2], ['payment', 4], ['transfer', 3], ['alipay', 5], ['wechat pay', 5]
    ],
    purchase: [
      ['商品购买截图', 8], ['购买截图', 7], ['订单详情', 7], ['订单截图', 7], ['确认订单', 6],
      ['商品名称', 4], ['订单编号', 4], ['订单号', 4], ['收货人', 3], ['快递', 3],
      ['物流', 3], ['购买', 4], ['商品', 3], ['订单', 4], ['采购', 3], ['下单', 3],
      ['淘宝', 3], ['京东', 3], ['拼多多', 3], ['purchase', 4], ['order', 3], ['goods', 2]
    ],
    proof: [
      ['证明材料', 8], ['情况说明', 7], ['活动证明', 7], ['签到表', 7], ['签到记录', 7],
      ['现场照片', 5], ['活动照片', 5], ['合影', 4], ['获奖证书', 6], ['荣誉证书', 6],
      ['验收报告', 5], ['验收单', 5], ['合同', 3], ['协议', 3], ['收据', 3],
      ['证明', 4], ['照片', 3], ['证书', 3], ['proof', 4], ['evidence', 4], ['certificate', 4]
    ],
    claim: [
      ['领用清单', 8], ['物资领用', 8], ['服装领用', 8], ['领用登记', 7], ['发放清单', 7],
      ['领用表', 6], ['出库单', 5], ['领用', 5], ['清单', 3], ['checklist', 4], ['claim', 3]
    ]
  };

  var TYPE_RULES = {
    '活动': [
      ['迎新', 5], ['晚会', 5], ['文艺', 4], ['演出', 4], ['社团', 4], ['比赛', 4],
      ['竞赛', 4], ['志愿服务', 4], ['志愿者', 4], ['纳新', 4], ['招新', 4], ['嘉年华', 4],
      ['运动会', 3], ['联欢', 3], ['庆典', 3], ['展览', 3], ['展演', 3], ['活动', 3],
      ['宣传', 2], ['布置', 2], ['礼品', 2], ['奖品', 2], ['演出服', 3], ['道具', 2]
    ],
    '采购': [
      ['办公用品', 5], ['办公设备', 5], ['设备采购', 5], ['物资采购', 5], ['采购', 3],
      ['购买', 3], ['订单', 2], ['商品', 2], ['物资', 2], ['耗材', 3], ['文具', 3],
      ['打印机', 2], ['电脑', 2], ['器材', 2], ['材料', 1], ['供货', 2], ['sku', 2]
    ],
    '差旅': [
      ['差旅费', 7], ['差旅', 6], ['出差', 6], ['火车票', 6], ['高铁票', 6], ['动车票', 6],
      ['机票', 6], ['航空运输', 5], ['住宿费', 6], ['酒店', 5], ['宾馆', 5], ['民宿', 4],
      ['车票', 4], ['交通费', 4], ['打车', 3], ['出租车', 3], ['网约车', 3], ['行程单', 5],
      ['旅客运输', 5], ['客运', 3], ['燃油附加费', 4], ['民航发展基金', 4]
    ],
    '培训': [
      ['培训费', 7], ['培训', 6], ['讲师费', 6], ['授课费', 6], ['专家费', 5], ['授课', 5],
      ['讲座', 4], ['课程', 4], ['教务', 3], ['集训', 4], ['研学', 4], ['工作坊', 4],
      ['继续教育', 5], ['考试费', 4], ['教材', 3], ['资料费', 3]
    ],
    '其他': [
      ['其他费用', 5], ['其它费用', 5], ['杂费', 4], ['杂项', 4], ['维修费', 4],
      ['快递费', 3], ['邮寄费', 3], ['印刷费', 3], ['版面费', 4]
    ]
  };

  var PAY_RULES = [
    ['老师对公卡付款', [['对公卡', 8], ['教师对公卡', 8], ['老师对公卡', 8]]],
    ['老师公务卡', [['公务卡', 8], ['教师公务卡', 8], ['老师公务卡', 8]]],
    ['老师工资卡付款', [['工资卡', 8], ['教师工资卡', 8], ['老师工资卡', 8]]],
    ['学校对公账户付款', [['学校对公', 8], ['学校账户', 6], ['学校账户', 6], ['单位账户', 6], ['对公账户', 7], ['对公转账', 6], ['学校转账', 5], ['单位转账', 5]]],
    ['学生付款', [['学生付款', 8], ['学生垫付', 7], ['同学付款', 6], ['同学垫付', 6], ['班费', 5], ['学生', 3]]]
  ];

  function arrayFrom(x) { return Array.prototype.slice.call(x || []); }
  function normalize(s) {
    return String(s == null ? '' : s)
      .replace(/\r\n?/g, '\n')
      .replace(/[\uFF10-\uFF19]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/[\uFF21-\uFF3A\uFF41-\uFF5A]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/[\uFF0B-\uFF5E]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/[￥]/g, '¥').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
  }
  function lower(s) { return normalize(s).toLowerCase(); }
  // OCR 对中文常逐字或逐词夹空格（“价 税 合 计”）。只在匹配时压缩汉字之间的空白，
  // 不改原文、不跨换行合并，避免金额与事由丢掉原有分段。
  function compactCjk(s) {
    return String(s == null ? '' : s).replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, '$1');
  }
  function countOccurrences(hay, needle) {
    if (!hay || !needle) return 0;
    var n = 0, at = 0;
    while ((at = hay.indexOf(needle, at)) !== -1) { n++; at += needle.length; if (n >= 8) break; }
    return n;
  }
  function uniq(a) {
    var seen = {}, out = [];
    a.forEach(function (x) { if (x != null && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }

  function scoreRules(rules, fileName, text) {
    var name = compactCjk(lower(fileName)), body = compactCjk(lower(text)), scores = {}, ev = {};
    Object.keys(rules).forEach(function (key) {
      var score = 0, hits = [];
      rules[key].forEach(function (pair) {
        var term = pair[0].toLowerCase(), weight = pair[1];
        var inName = countOccurrences(name, term), inBody = countOccurrences(body, term);
        if (inName || inBody) {
          hits.push(pair[0]);
          // 文件名是用户/系统的明确命名；正文只对重复出现做有限加权。
          score += weight * (inName ? 2.2 : 0) + weight * Math.min(inBody, 3) * (inName ? 0.55 : 1);
        }
      });
      scores[key] = score; ev[key] = hits;
    });
    return { scores: scores, evidence: ev };
  }

  function ranked(scores, tieOrder) {
    return Object.keys(scores).sort(function (a, b) {
      return (scores[b] - scores[a]) || (tieOrder.indexOf(a) - tieOrder.indexOf(b));
    });
  }

  function classifyCategory(fileName, text) {
    var order = ['invoice', 'pay', 'plan', 'purchase', 'proof', 'claim'];
    var result = scoreRules(CATEGORY_RULES, fileName, text);
    var scores = result.scores;
    // 防止票面里的“购买方/商品/采购”等泛词把发票分到购买截图。
    var nameLower = compactCjk(lower(fileName)), bodyLower = compactCjk(lower(text));
    var invoiceHeader = /(增值税专用发票|增值税普通发票|电子发票|发票号码|发票代码|价税合计)/i.test(nameLower + '\n' + bodyLower);
    if (invoiceHeader && scores.invoice > 0) scores.invoice += 7;
    if (!nameLower && !bodyLower) return { key: 'other', label: MAT_LABELS.other, score: 0, confidence: 'low', evidence: [] };
    var order2 = ranked(scores, order);
    var topKey = order2[0], top = scores[topKey] || 0, second = scores[order2[1]] || 0;
    if (top <= 0) topKey = 'other';
    var confidence = top <= 0 ? 'low' : (top >= 6 && top >= second * 1.35 ? 'high' : (top >= 3 && top >= second * 0.92 ? 'medium' : 'low'));
    var proof = (result.evidence[topKey] || []).slice(0, 4);
    return { key: topKey, label: MAT_LABELS[topKey], score: Math.round(top * 10) / 10, confidence: confidence, evidence: proof };
  }

  function inferType(fileName, text) {
    var result = scoreRules(TYPE_RULES, fileName, text), scores = result.scores;
    var order = TYPE_LABELS.slice().sort(function (a, b) { return (scores[b] - scores[a]); });
    var top = order[0], topScore = scores[top], secondScore = scores[order[1]] || 0;
    if (!topScore || topScore <= 0) return { value: null, score: 0, confidence: 'low', evidence: [] };
    // “活动物资采购”这种同时像活动和采购的名称，按活动意图优先，用户仍可在面板改正。
    if (top === '采购' && scores['活动'] >= topScore * 0.75) top = '活动';
    var confidence = topScore >= 5 && topScore >= secondScore * 1.4 ? 'high' : (topScore >= 3 ? 'medium' : 'low');
    return { value: top, score: Math.round(topScore * 10) / 10, confidence: confidence, evidence: (result.evidence[top] || []).slice(0, 4) };
  }

  function inferPay(fileName, text) {
    var combined = compactCjk(lower(fileName + '\n' + text)), best = null;
    PAY_RULES.forEach(function (rule) {
      var score = 0, hits = [];
      rule[1].forEach(function (p) {
        var c = countOccurrences(combined, p[0]);
        if (c) { score += p[1] * Math.min(c, 2); hits.push(p[0]); }
      });
      if (score && (!best || score > best.score)) best = { value: rule[0], score: score, hits: hits };
    });
    if (!best) return { value: null, confidence: 'low', evidence: [] };
    return { value: best.value, confidence: best.score >= 6 ? 'high' : 'medium', evidence: best.hits.slice(0, 3) };
  }

  function compactAmountText(s) {
    var t = normalize(s);
    // 扫描件/截图的 OCR 有时把小数位拆开，例如“¥ 1 2 8 . 0 0”。
    for (var i = 0; i < 4; i++) {
      t = t.replace(/(\d)[ \t]+(?=[\d.,])/g, '$1').replace(/([.,])[ \t]+(?=\d)/g, '$1');
    }
    t = t.replace(/([¥])[ \t]+(?=\d)/g, '$1');
    return t;
  }

  function toMoney(raw) {
    if (!raw) return NaN;
    var s = String(raw).replace(/[−–—]/g, '-').replace(/[¥￥,，\s]/g, '');
    s = s.replace(/^[+]/g, '').replace(/^-/, '');
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return NaN;
    var v = parseFloat(s);
    return isFinite(v) && v > 0 && v <= 99999999 ? Math.round(v * 100) / 100 : NaN;
  }

  function extractAmount(text) {
    var raw = normalize(text), compact = compactAmountText(compactCjk(raw)), found = [];
    function scan(source, regex, score, kind) {
      var m;
      regex.lastIndex = 0;
      while ((m = regex.exec(source))) {
        var money = toMoney(m[1]);
        if (isFinite(money)) {
          var around = source.slice(Math.max(0, m.index - 6), Math.min(source.length, m.index + m[0].length + 8)).replace(/\n/g, ' ').trim();
          found.push({ value: money, score: score, raw: m[0].trim().slice(0, 64), kind: kind, excerpt: around, index: m.index });
        }
        if (m.index === regex.lastIndex) regex.lastIndex++;
      }
    }
    var num = '([+-]?[0-9][0-9,，]*(?:\\.[0-9]{1,2})?)';
    // 价税合计（小写）与带“小写”的票面是最强的金额证据。
    scan(compact, new RegExp('价税合计\\s*[（(]?\\s*小写\\s*[）)]?\\s*[:：]?\\s*[¥]?\\s*' + num, 'gi'), 150, 'priceTax');
    scan(compact, new RegExp('(?:小写金额?|金额小写)\\s*[）)]?\\s*[:：]?\\s*[¥]?\\s*' + num, 'gi'), 135, 'lower');
    scan(compact, new RegExp('(?:实付金额?|实付款|付款金额|支付金额|交易金额|订单金额|订单总额|应付金额?|应收金额?|报销金额|总金额|总计|总额|价税合计|合计金额|金额合计|合计)\\s*[（(]?[^\\n0-9¥]{0,10}[）)]?\\s*[:：]?\\s*(?:人民币|RMB|CNY)?\\s*[¥]?\\s*' + num, 'gi'), 105, 'label');
    scan(compact, new RegExp('(?:grand\\s+total|total\\s+amount|amount\\s+paid|amount\\s+due|total)\\s*[:：]?\\s*(?:RMB|CNY|USD)?\\s*[¥$]?\\s*' + num, 'gi'), 100, 'english');
    scan(compact, new RegExp('[¥]\\s*' + num, 'g'), 58, 'currency');
    // 支付 App 的交易详情常把阿拉伯数字单独成行（带负号或两位小数）。
    scan(compact, new RegExp('(?:^|[\\s:：])[-−]?\\s*' + num + '(?=\\s*(?:元|CNY|RMB)?(?:\\s|$|\\n))', 'gm'), 24, 'decimal');
    if (!found.length) return null;
    found.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (b.value !== a.value) return b.value - a.value;
      return a.index - b.index;
    });
    // 同一证据可能被多条正则命中；优先分高者，并记录重复支持。
    var best = found[0], same = found.filter(function (x) { return Math.abs(x.value - best.value) < 0.005; });
    best.support = same.length;
    // 排除法：如果只有弱小数证据且像年份/日期，不采用。
    if (best.score < 40 && best.value > 1900 && best.value < 2100 && Math.abs(best.value - Math.round(best.value)) < 0.001) return null;
    return { value: best.value, score: best.score + Math.min(same.length - 1, 3) * 4, kind: best.kind, excerpt: best.excerpt, raw: best.raw };
  }

  function cleanReason(v) {
    if (!v) return '';
    v = normalize(v).split('\n')[0]
      .replace(/^[\s:：*#>·\-—]+/, '').replace(/[\s*#<]+$/, '')
      .replace(/\*[^*]{1,16}\*/g, '')
      .replace(/^(?:人民币|现金|转账|付款|支付)\s+/, '')
      .replace(/[，,；;。．.]+$/, '')
      .replace(/\s{2,}/g, ' ').trim();
    // 常见表头误读不当作事由。
    if (!v || /^(无|详见|货物或应税劳务|规格型号|单位|数量|单价|金额|税率|税额|备注|合计)/.test(v)) return '';
    if (/规格型号|数量\s*单价|税率\s*税额|纳税人识别号/.test(v)) return '';
    if (v.length > 32) v = v.slice(0, 32).replace(/[，,、；;：:\s]+$/, '');
    if (v.length < 2 || /^[\d\s._-]+$/.test(v)) return '';
    return v;
  }

  function reasonFromFileName(name) {
    var s = String(name || '').replace(/\.[^.]+$/, '');
    s = s.replace(/(?:19|20)\d{2}[-_.年]?\d{1,2}[-_.月]?\d{1,2}日?/g, ' ')
      .replace(/\b(?:19|20)\d{6,}\b/g, ' ')
      .replace(/\b(?:mmexport|wx_camera_|VID_|IMG_|DSC_|image|photo|screenshot|screen_shot)[-_ ]?\d*\b/gi, ' ')
      .replace(/\b(?:19|20)\d{6,}\b/g, ' ');
    var noise = [
      '商品购买截图', '支付凭证', '付款凭证', '微信支付截图', '支付宝截图', '微信截图', '手机截图', '电脑截图',
      '电子发票', '增值税专用发票', '增值税普通发票', '普通发票', '电子普通发票', '发票', '支付截图', '付款截图',
      '购买截图', '订单截图', '交易截图', '账单截图', '收据', '证明材料', '订单详情', '订单', '截图', '凭证',
      '支付宝账单', '微信支付账单', '支付宝支付账单', '微信支付凭证', '支付账单', '付款账单',
      'invoicescreenshot', 'invoicescan', 'payment', 'invoice', 'receipt', 'screenshot', 'screen shot', 'order'
    ];
    noise.forEach(function (w) { s = s.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' '); });
    s = s.replace(/微信图片|微信截图|屏幕截图|截屏/g, ' ')
      .replace(/[（(]\s*[1-9]\d?\s*[）)]\s*$/g, ' ')
      .replace(/\bcopy\b|副本/g, ' ')
      .replace(/[_\-.]+/g, ' ')
      .replace(/[（(【\[{]+|[）)】\]}]+/g, ' ')
      .replace(/\s{2,}/g, ' ').trim();
    var cleaned = cleanReason(s);
    if (/^(?:scan|doc|file|photo|picture|new|untitled|image)[ _-]*\d*$/i.test(cleaned) || /^(?:扫描件?|新建|未命名|图片|照片)\s*\d*$/.test(cleaned)) return '';
    return cleaned;
  }

  function extractReason(text, fileName) {
    var source = normalize(text);
    var packed = compactCjk(source);
    var labels = [
      '报销事由', '费用事由', '申请事由', '事由说明', '事由', '费用说明', '用途说明', '用途',
      '交易说明', '转账说明', '付款说明', '商品说明',
      '项目名称', '项目内容', '商品标题', '商品名称', '购买商品', '订单商品', '服务名称',
      '货物或应税劳务、服务名称', '货物或应税劳务,服务名称', '货物或应税劳务服务名称'
    ];
    var candidates = [];
    labels.forEach(function (label, idx) {
      // 使用压缩字间空白的副本定位字段，OCR 的“商 品 说 明 培 训 资 料”也能识别。
      var re = new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(?:[：:]\\s*)?([^\\n]{2,120})', 'gi'), m;
      while ((m = re.exec(packed))) {
        // 同一行还可能有规格、数量、金额、收款方等下一列，只取当前字段值。
        var rawValue = m[1].split(/(?:规格型号|规格|型号|数量|单价|单位|金额|税率|税额|价税合计|合计|备注|销售方|购买方|开票日期|发票号码|收款方|付款方|付款方式|支付方式|交易时间|创建时间|当前状态|订单号|商品说明|商品名称|项目名称)/)[0];
        var value = cleanReason(rawValue);
        if (value) candidates.push({ value: value, source: '票面字段', priority: 100 - idx, excerpt: m[0].slice(0, 80) });
        if (m.index === re.lastIndex) re.lastIndex++;
      }
    });
    candidates.sort(function (a, b) { return b.priority - a.priority; });
    var fromText = candidates[0];
    var fromName = reasonFromFileName(fileName);
    if (fromText) return { value: fromText.value, source: '票面字段', confidence: 'high', excerpt: fromText.excerpt };
    if (fromName) return { value: fromName, source: '文件名', confidence: 'medium', excerpt: fromName };
    return { value: '', source: 'none', confidence: 'low', excerpt: '' };
  }

  function suggestsClothing(fileName, text) {
    return /(领用清单|服装领用|领用登记|服装发放|演出服|服装费|服装采购)/i.test(normalize(fileName + '\n' + text));
  }

  /**
   * Analyze already-extracted text. Browser passes OCR/readText output; tests can call directly.
   * @param {{name:string,text?:string,ocrUsed?:boolean}} file
   */
  function analyzeText(file) {
    var name = String(file && file.name || ''), text = normalize(file && file.text || '');
    var category = classifyCategory(name, text);
    var type = inferType(name, text);
    var pay = inferPay(name, text);
    // 只有实际票据/支付/订单金额才适合作为报销总额；领用清单的件数、
    // 策划案里的预算、活动照片中的数字都不能冒充实际支出。
    var actualVoucher = /^(invoice|pay|purchase)$/.test(category.key);
    var amount = actualVoucher ? extractAmount(text) : null;
    var reason = actualVoucher ? extractReason(text, name) : { value: '', source: 'none', confidence: 'low', excerpt: '' };
    return {
      name: name, text: text, ocrUsed: !!(file && file.ocrUsed), category: category, type: type,
      pay: pay, amount: amount, reason: reason, clothing: suggestsClothing(name, text)
    };
  }

  function confidenceLabel(c) {
    return c === 'high' ? '较高' : (c === 'medium' ? '一般' : '待确认');
  }

  var OCR_REVIEW_CONFIDENCE = 60;
  var IMAGE_NAME_RE = /\.(png|jpe?g|webp|bmp|gif|avif)$/i;
  var TEXT_NAME_RE = /\.(txt|md|markdown|csv|json|html?|xml|log)$/i;

  /**
   * 找出“不能放心自动提交”的材料。只负责列问题，不替用户确认。
   * 图片必须真正完成 OCR，文本必须读到正文，其他格式一律按“内容未读取”处理。
   */
  function reviewIssues(result) {
    var r = result || {}, issues = [];
    if (!r.name && !r.category) return issues;
    var name = String(r.name || '');
    var text = String(r.text || '').trim();
    var ext;
    if (IMAGE_NAME_RE.test(name)) ext = 'image';
    else if (TEXT_NAME_RE.test(name)) ext = 'text';
    else ext = 'other';
    if (ext === 'image') {
      if (!r.ocrUsed) {
        issues.push({ key: 'ocr-not-run', label: '图片内容未能识别，目前仅按文件名判断' });
      } else if (!text) {
        issues.push({ key: 'ocr-empty', label: '未从图片中读到文字，目前仅按文件名判断' });
      } else if (Number(r.ocrConfidence) > 0 && Number(r.ocrConfidence) < OCR_REVIEW_CONFIDENCE) {
        issues.push({ key: 'ocr-low-confidence', label: '图片文字识别置信度较低（约' + Math.round(Number(r.ocrConfidence)) + '%），请对照原图核对' });
      }
    } else if (ext === 'text') {
      if (!text) issues.push({ key: 'text-empty', label: '文件没有可读正文（内容为空或读取失败），未能识别内容' });
    } else {
      issues.push({ key: 'format-unsupported', label: '该文件格式的内容未在本机识别，目前仅按文件名判断' });
    }
    if (r.category && r.category.confidence === 'low' && !r.manualCategory) {
      issues.push({ key: 'category-low', label: '材料分类依据不足，请人工确认分类' });
    }
    var voucher = r.category && /^(invoice|pay|purchase)$/.test(r.category.key);
    if (voucher && (!r.amount || !(Number(r.amount.value) > 0))) {
      issues.push({ key: 'amount-missing', label: '这是一份报销凭证，但未识别到有效金额，请核对原件' });
    }
    return issues;
  }

  function aggregate(results) {
    var list = arrayFrom(results);
    var typeVotes = {}, payVotes = {}, amounts = [], reasons = [], clothing = false;
    list.forEach(function (r) {
      if (r.type && r.type.value) {
        var tw = r.type.score || 1;
        typeVotes[r.type.value] = (typeVotes[r.type.value] || 0) + tw;
      }
      if (r.pay && r.pay.value) {
        var pw = (r.pay.confidence === 'high' ? 5 : 3);
        payVotes[r.pay.value] = (payVotes[r.pay.value] || 0) + pw;
      }
      if (r.amount && isFinite(r.amount.value) && r.category.key !== 'claim') {
        amounts.push({ value: r.amount.value, weight: r.amount.score + (r.category.key === 'invoice' && r.amount.kind !== 'decimal' ? 15 : 0), category: r.category.key });
      }
      if (r.reason && r.reason.value) {
        reasons.push({ value: r.reason.value, weight: (r.reason.source === '票面字段' ? 20 : 10) + (r.reason.confidence === 'high' ? 3 : 0), source: r.reason.source });
      }
      if (r.clothing) clothing = true;
    });
    function topVote(o) {
      return Object.keys(o).sort(function (a, b) { return o[b] - o[a]; })[0] || null;
    }
    var type = topVote(typeVotes), pay = topVote(payVotes);
    var amountGroups = [];
    amounts.forEach(function (a) {
      var g = amountGroups.find(function (x) { return Math.abs(x.value - a.value) < 0.005; });
      if (!g) amountGroups.push({ value: a.value, weight: 0, count: 0 });
      g = amountGroups.find(function (x) { return Math.abs(x.value - a.value) < 0.005; });
      // 多份材料相互印证的金额优先，其次看单份证据强度。
      g.weight += a.weight; g.count += 1;
    });
    amountGroups.sort(function (a, b) { return (b.weight + b.count * 18) - (a.weight + a.count * 18); });
    var amount = amountGroups.length ? amountGroups[0].value : null;
    var reasonGroups = [];
    reasons.forEach(function (x) {
      var g = reasonGroups.find(function (h) { return h.value === x.value; });
      if (!g) { g = { value: x.value, weight: 0, count: 0 }; reasonGroups.push(g); }
      g.weight += x.weight; g.count += 1;
    });
    reasonGroups.sort(function (a, b) { return (b.weight + b.count * 12) - (a.weight + a.count * 12); });
    var reason = reasonGroups.length ? reasonGroups[0].value : '';
    return {
      type: type, payMethod: pay, total: amount, reason: reason, clothing: clothing,
      counts: list.reduce(function (o, r) { var k = r.category.key; o[k] = (o[k] || 0) + 1; return o; }, {})
    };
  }

  return {
    MAT_LABELS: MAT_LABELS, TYPE_LABELS: TYPE_LABELS, PAY_LABELS: PAY_LABELS,
    CATEGORY_RULES: CATEGORY_RULES, TYPE_RULES: TYPE_RULES, PAY_RULES: PAY_RULES,
    normalize: normalize, classifyCategory: classifyCategory, inferType: inferType, inferPay: inferPay,
    extractAmount: extractAmount, extractReason: extractReason, reasonFromFileName: reasonFromFileName,
    suggestsClothing: suggestsClothing, analyzeText: analyzeText, reviewIssues: reviewIssues,
    aggregate: aggregate, confidenceLabel: confidenceLabel, OCR_REVIEW_CONFIDENCE: OCR_REVIEW_CONFIDENCE
  };
});
