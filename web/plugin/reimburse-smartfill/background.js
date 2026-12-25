/* 点击工具栏上的「智填」图标：切换当前报销页右下角面板。 */
chrome.action.onClicked.addListener(function (tab) {
  if (!tab || !tab.id) return;
  var p = chrome.tabs.sendMessage(tab.id, { type: 'CY_SMARTFILL_TOGGLE' });
  if (p && typeof p.catch === 'function') p.catch(function () { /* 当前页不是报销页或需要刷新 */ });
});
