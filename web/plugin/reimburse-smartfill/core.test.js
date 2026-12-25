/* 本地 OCR 文本分析器回归测试：node core.test.js */
var assert = require('assert');
var C = require('./core.js');
var passed = 0;
function check(name, fn) {
  try { fn(); passed++; }
  catch (e) { console.error('FAIL ' + name + '\n  ' + (e && e.message || e)); process.exitCode = 1; }
}
function text(name, value) { return C.analyzeText({ name: name, text: value, ocrUsed: true }); }

var activityInvoice = text('迎新晚会活动发票.pdf', [
  '电子发票（普通发票）', '发票号码：25442000000123456789', '开票日期：2026年12月20日',
  '购买方名称：宸阳书院', '项目名称：迎新晚会舞台布置服务',
  '规格型号：项 数量：1 单价：1200.00 金额：1200.00 税率：6% 税额：72.00',
  '价税合计（大写）壹仟贰佰柒拾贰元整 （小写）￥1272.00', '销售方名称：某某文化传播有限公司'
].join('\n'));
var trainingPay = text('支付宝账单.png', '支付宝 账单详情\n交易成功\n付款金额 3,280.00\n商品说明 教师培训课程资料费\n收款方 某某教育科技有限公司\n付款方式 工资卡');
var travelOrder = text('酒店订单截图.png', '订单详情\n酒店名称 某某宾馆\n订单金额 ¥458.00\n入住日期 2026-12-20\n离店日期 2026-12-21\n入住人 张三\n付款方式 公务卡\n事由 参加差旅会议住宿');
var wechat = text('微信支付截图.png', '微信支付\n支付成功\n付款金额 ¥68.50\n收款方 学校文印店\n支付方式 零钱\n转账说明 社团宣传海报打印\n当前状态 支付成功');
var dark = text('支付截图.png', '微 信 支 付\n支 付 成 功\n付 款 金 额 ￥ 1 2 8 . 0 0\n商 品 说 明 培 训 资 料');
var split = text('微信支付截图.png', '微 信 支 付\n支 付 成 功\n付 款 金 额 ： ￥ 6 8 . 5 0\n商 品 说 明 ： 办 公 用 品');
var clothes = text('演出服采购发票.pdf', '电子发票 项目名称：演出服 数量20套 价税合计 ¥2400.00 备注 服装采购');
var train = text('差旅发票.pdf', '电子发票（普通发票） 项目名称：旅客运输服务 价税合计（小写）¥356.00 备注：出差高铁票');
var claim = text('服装领用清单.jpg', '服装领用登记表\n领用部门：艺术团\n服装名称 演出服\n数量 12 套\n领用人 李四\n备注 元旦晚会演出使用');
var plan = text('社团活动策划案.docx', '活动策划书\n活动名称 迎新嘉年华\n经费预算明细：宣传物料 500 元，奖品 300 元，合计 800 元');
var proof = text('活动现场照片.jpg', '');
var scan = text('scan001.jpg', '');
var empty = text('photo.jpg', '');
var small = text('付款截图.png', '支付成功 实付金额：￥35.8 收款方 咖啡店');

check('电子发票：分类、类型、事由与金额优先级', function () {
  assert.strictEqual(activityInvoice.category.key, 'invoice');
  assert.strictEqual(activityInvoice.type.value, '活动');
  assert.strictEqual(activityInvoice.amount.value, 1272);
  assert.strictEqual(activityInvoice.amount.kind, 'currency');
  assert.strictEqual(activityInvoice.reason.value, '迎新晚会舞台布置服务');
  assert.strictEqual(activityInvoice.reason.source, '票面字段');
});
check('支付宝培训：商品说明、标签金额、付款方式', function () {
  assert.strictEqual(trainingPay.category.key, 'pay');
  assert.strictEqual(trainingPay.type.value, '培训');
  assert.strictEqual(trainingPay.pay.value, '老师工资卡付款');
  assert.strictEqual(trainingPay.amount.value, 3280);
  assert.strictEqual(trainingPay.amount.kind, 'label');
  assert.strictEqual(trainingPay.reason.value, '教师培训课程资料费');
});
check('订单：差旅类型、公务卡、订单金额与事由', function () {
  assert.strictEqual(travelOrder.category.key, 'purchase');
  assert.strictEqual(travelOrder.type.value, '差旅');
  assert.strictEqual(travelOrder.pay.value, '老师公务卡');
  assert.strictEqual(travelOrder.amount.value, 458);
  assert.strictEqual(travelOrder.reason.value, '参加差旅会议住宿');
});
check('微信：转账说明，不能把零钱猜成师生身份', function () {
  assert.strictEqual(wechat.category.key, 'pay');
  assert.strictEqual(wechat.type.value, '活动');
  assert.strictEqual(wechat.pay.value, null);
  assert.strictEqual(wechat.amount.value, 68.5);
  assert.strictEqual(wechat.reason.value, '社团宣传海报打印');
});
check('逐字空格 OCR：关键词、金额、事由仍能识别', function () {
  assert.strictEqual(dark.category.key, 'pay');
  assert.strictEqual(dark.type.value, '培训');
  assert.strictEqual(dark.amount.value, 128);
  assert.strictEqual(dark.amount.kind, 'label');
  assert.strictEqual(dark.reason.value, '培训资料');
});
check('中文与符号夹空格的支付截图', function () {
  assert.strictEqual(split.category.key, 'pay');
  assert.strictEqual(split.type.value, '采购');
  assert.strictEqual(split.amount.value, 68.5);
  assert.strictEqual(split.amount.kind, 'label');
  assert.strictEqual(split.reason.value, '办公用品');
});
check('服装发票：事由在下一列前截断，服装标记不误伤普通活动', function () {
  assert.strictEqual(clothes.reason.value, '演出服');
  assert.strictEqual(clothes.amount.value, 2400);
  assert.strictEqual(clothes.clothing, true);
  assert.strictEqual(activityInvoice.clothing, false);
});
check('差旅发票：价税合计小写优先于裸数字与备注', function () {
  assert.strictEqual(train.category.key, 'invoice');
  assert.strictEqual(train.type.value, '差旅');
  assert.strictEqual(train.amount.value, 356);
  assert.strictEqual(train.amount.kind, 'priceTax');
  assert.strictEqual(train.reason.value, '旅客运输服务');
});
check('领用清单：数量不是报销金额，保留服装标记', function () {
  assert.strictEqual(claim.category.key, 'claim');
  assert.strictEqual(claim.type.value, '活动');
  assert.strictEqual(claim.amount, null);
  assert.strictEqual(claim.clothing, true);
});
check('策划案：预算合计不冒充实际支出', function () {
  assert.strictEqual(plan.category.key, 'plan');
  assert.strictEqual(plan.type.value, '活动');
  assert.strictEqual(plan.amount, null);
  assert.strictEqual(plan.reason.value, '');
});
check('证明与无文字照片：不强猜金额/类型/事由', function () {
  assert.strictEqual(proof.category.key, 'proof');
  assert.strictEqual(proof.type.value, '活动');
  assert.strictEqual(proof.amount, null);
  assert.strictEqual(empty.category.key, 'other');
  assert.strictEqual(empty.type.value, null);
  assert.strictEqual(empty.reason.value, '');
});
check('通用扫描编号与无意义文件名不作事由', function () {
  assert.strictEqual(scan.reason.value, '');
  assert.strictEqual(C.reasonFromFileName('scan001.jpg'), '');
  assert.strictEqual(C.reasonFromFileName('支付宝账单.png'), '');
  assert.strictEqual(C.reasonFromFileName('IMG_20261225_123456.jpg'), '');
  assert.strictEqual(C.reasonFromFileName('迎新晚会服装发票.pdf'), '迎新晚会服装');
});
check('小额带标签金额与全角数字规范化', function () {
  assert.strictEqual(small.amount.value, 35.8);
  assert.strictEqual(C.extractAmount('付款金额：￥１２３．４５').value, 123.45);
  assert.strictEqual(C.extractAmount('金额 ¥1,234.50').value, 1234.5);
  assert.strictEqual(C.extractAmount('日期 2026 年 12 月 25 日'), null);
});
check('多文件聚合：票面金额/事由相互印证，类型和付款多数权重', function () {
  var invoice = activityInvoice;
  var pay = text('付款截图.png', '支付成功 付款金额 ¥1272.00 转账说明 迎新晚会舞台布置服务 支付方式 公务卡');
  var extra = text('领用清单.jpg', '服装领用清单 数量 12 套 单价 20 元 合计 240 元');
  var agg = C.aggregate([extra, pay, invoice]);
  assert.strictEqual(agg.type, '活动');
  assert.strictEqual(agg.payMethod, '老师公务卡');
  assert.strictEqual(agg.total, 1272);
  assert.strictEqual(agg.reason, '迎新晚会舞台布置服务');
  assert.strictEqual(agg.clothing, true);
  assert.strictEqual(agg.counts.claim, 1);
});
check('聚合冲突时采用权重高的实际凭证金额，不把清单当现金', function () {
  var agg = C.aggregate([claim, plan, proof]);
  assert.strictEqual(agg.total, null);
  assert.strictEqual(agg.reason, '');
  assert.strictEqual(agg.payMethod, null);
});
check('收款渠道不等于付款人：微信/支付宝单独出现时不猜测付款方式', function () {
  var wechat = text('支付截图.txt', '付款方式：微信支付\n支付成功 ¥128.50');
  var alipay = text('支付截图.txt', '付款方式：支付宝\n支付成功 ¥128.50');
  assert.strictEqual(wechat.pay.value, null);
  assert.strictEqual(alipay.pay.value, null);
  assert.strictEqual(C.aggregate([wechat]).payMethod, null);
  // 只有明确写出付款人时，才允许预选付款方式。
  var explicit = text('电子发票.txt', '电子发票\n价税合计：¥88.80\n付款方式：学生付款');
  assert.strictEqual(explicit.pay.value, '学生付款');
  assert.strictEqual(C.aggregate([explicit]).payMethod, '学生付款');
});
check('异常输入安全返回空结果', function () {
  var a = C.analyzeText(null);
  assert.strictEqual(a.category.key, 'other');
  assert.strictEqual(a.amount, null);
  assert.strictEqual(a.reason.value, '');
  assert.strictEqual(C.aggregate(null).total, null);
});
function reviewKeys(r) { return C.reviewIssues(r).map(function (x) { return x.key; }); }
check('人工复核：识别充分且关键字段完整的材料不拦截', function () {
  var txt = C.analyzeText({ name: '迎新晚会发票明细.txt', ocrUsed: false, text: '电子发票 发票号码：25442000000123456789 购买方名称：宸阳书院 项目名称：迎新晚会舞台布置服务 价税合计 ￥1272.00 销售方名称：某某文化传播有限公司' });
  assert.notStrictEqual(txt.category.confidence, 'low');
  assert.strictEqual(txt.amount.value, 1272);
  assert.deepStrictEqual(reviewKeys(txt), []);
  var photo = C.analyzeText({ name: '付款截图.png', ocrUsed: true, text: '支付成功 付款金额 ¥68.50 收款方 学校文印店 转账说明 社团宣传打印' });
  photo.ocrConfidence = 86;
  assert.deepStrictEqual(reviewKeys(photo), []);
  assert.deepStrictEqual(reviewKeys(null), []);
});
check('人工复核：图片未识别、无文字或置信度低都会被标出', function () {
  var noRun = C.analyzeText({ name: '活动照片.png', ocrUsed: false, text: '' });
  assert(reviewKeys(noRun).indexOf('ocr-not-run') >= 0);
  var empty = C.analyzeText({ name: '活动照片.png', ocrUsed: true, text: '' });
  empty.ocrConfidence = 0;
  assert(reviewKeys(empty).indexOf('ocr-empty') >= 0);
  var low = C.analyzeText({ name: '付款截图.png', ocrUsed: true, text: '支付成功 付款金额 ¥68.50 收款方 学校文印店 转账说明 社团宣传打印' });
  assert.notStrictEqual(low.category.confidence, 'low');
  assert(low.amount && low.amount.value === 68.5);
  low.ocrConfidence = 42;
  assert.deepStrictEqual(reviewKeys(low), ['ocr-low-confidence']);
});
check('人工复核：空文本、未支持格式与低置信分类不会被当作已识别', function () {
  var emptyTxt = C.analyzeText({ name: '说明.txt', ocrUsed: false, text: '   ' });
  assert(reviewKeys(emptyTxt).indexOf('text-empty') >= 0);
  var unsupported = C.analyzeText({ name: '电子发票.pdf', ocrUsed: false, text: '' });
  assert(reviewKeys(unsupported).indexOf('format-unsupported') >= 0);
  var unclear = C.analyzeText({ name: '材料.txt', ocrUsed: false, text: '这是一段看不出材料属性的文字' });
  assert.strictEqual(unclear.category.confidence, 'low');
  assert(reviewKeys(unclear).indexOf('category-low') >= 0);
  unclear.manualCategory = true;
  unclear.category = { key: 'proof', label: C.MAT_LABELS.proof, confidence: 'high', evidence: ['手动指定'], score: 0 };
  assert.deepStrictEqual(reviewKeys(unclear), []);
});
check('人工复核：报销凭证缺金额会要求核对原件', function () {
  var noAmount = C.analyzeText({ name: '电子发票.txt', ocrUsed: false, text: '电子发票 购买方名称：宸阳书院 项目名称：迎新晚会舞台布置服务 销售方名称：某某文化传播有限公司' });
  assert.strictEqual(noAmount.category.key, 'invoice');
  assert.strictEqual(noAmount.amount, null);
  assert.deepStrictEqual(reviewKeys(noAmount), ['amount-missing']);
});

if (!process.exitCode) console.log('SMARTFILL-CORE ' + passed + ' suites passed');
