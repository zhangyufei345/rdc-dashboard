// v592 验证：无避缺判定文案改为「加量未避缺货」；回归 v591 原因下钻/抬头/弹框链路。
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8933;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { s.writeHead(404); s.end('nf'); return; }
  s.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(s);
});

(async () => {
  await new Promise(r => server.listen(PORT, r));
  const exe = 'C:/Users/zhangyufei1/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(exe) ? exe : undefined, args: ['--no-sandbox'] });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message)));
  await page.goto(`http://127.0.0.1:${PORT}/rdc-dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, null, { timeout: 180000 });
  await page.waitForTimeout(3000);

  const enter = async () => {
    await page.evaluate(() => {
      if (typeof navigateTo === 'function') navigateTo('adjust-track');
      window._adjView = 'up';
      window._adjState.month = '2026-11';
      window._adjState.upReason = 'all';
      window._adjJumpUpDetail = false;
      if (typeof renderAdjustTrack === 'function') renderAdjustTrack();
    });
    await page.waitForFunction(() => !!document.getElementById('up-reason-tbody'), null, { timeout: 30000 });
    await page.waitForFunction(() => document.body.innerText.indexOf('加量后真实避缺 SKU') >= 0, null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1200);
  };
  const read = () => page.evaluate(() => {
    const rt = document.getElementById('up-reason-tbody');
    const table = rt ? rt.closest('table') : null;
    const heads = table ? [...table.querySelectorAll('thead th')].map(h => h.textContent.replace(/\s+/g, ' ').trim()) : [];
    const rows = rt ? [...rt.rows].map(tr => [...tr.cells].map(td => td.textContent.replace(/\s+/g, ' ').trim())) : [];
    const vt = document.getElementById('up-valid-tbody');
    const detailRows = vt ? [...vt.rows].map(tr => [...tr.cells].map(td => td.textContent.replace(/\s+/g, ' ').trim())) : [];
    const nt = document.getElementById('na-tbody');
    return {
      bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null,
      heads, rows,
      detailRows,
      reasonState: window._adjState && window._adjState.upReason,
      jumpFlag: window._adjJumpUpDetail,
      modal: !!document.getElementById('upadj-modal'),
      hasAvoidHeader: document.body.innerText.indexOf('加量后真实避缺 SKU') >= 0,
      hasNoAvoidHeader: document.body.innerText.indexOf('加量后无避缺 SKU') >= 0,
      badge: (() => { const el = document.querySelector('#up-avoid-detail .badge'); return !!el && /明细已筛选原因/.test(el.textContent); })(),
      badgeHtml: (() => { const el = document.getElementById('up-avoid-detail'); return el ? el.querySelector('.card-header').outerHTML.slice(0, 500) : ''; })(),
      noAvoidRows: nt ? nt.rows.length : 0,
      noAvoidVerdicts: nt ? [...nt.rows].map(tr => tr.cells[tr.cells.length - 1].textContent.replace(/\s+/g, ' ').trim()) : [],
      visibleText: document.body.innerText,
      detailTop: (() => { const el = document.getElementById('up-avoid-detail'); return el ? Math.round(el.getBoundingClientRect().top) : null; })()
    };
  });

  await enter();
  const a = await read();
  console.log('BUILD_VERSION:', a.bv);
  console.log('A heads:', JSON.stringify(a.heads));
  console.log('A reason rows:', JSON.stringify(a.rows));
  console.log('A detail rows:', a.detailRows.length, 'noAvoid rows:', a.noAvoidRows);
  console.log('A verdict counts:', JSON.stringify(a.noAvoidVerdicts.reduce((m, v) => { m[v] = (m[v] || 0) + 1; return m; }, {})));

  // 点「其他」原因行（11月避缺主力原因）
  await page.evaluate(() => {
    const tr = [...document.querySelectorAll('#up-reason-tbody tr')].find(r => /^其他/.test(r.cells[0].textContent.trim()));
    if (tr) tr.click();
  });
  await page.waitForFunction(() => window._adjState && window._adjState.upReason === '其他', null, { timeout: 30000 });
  await page.waitForTimeout(1200);
  const b = await read();
  console.log('B state/badge/modal/jump/top:', b.reasonState, b.badge, b.modal, b.jumpFlag, b.detailTop);
  console.log('B header html:', b.badgeHtml);
  console.log('B detail rows:', b.detailRows.length, JSON.stringify(b.detailRows.slice(0, 3)));

  // 再点同一行取消筛选
  await page.evaluate(() => {
    const tr = [...document.querySelectorAll('#up-reason-tbody tr')].find(r => /^其他/.test(r.cells[0].textContent.trim()));
    if (tr) tr.click();
  });
  await page.waitForFunction(() => window._adjState && window._adjState.upReason === 'all', null, { timeout: 30000 });
  await page.waitForTimeout(800);
  const c = await read();
  console.log('C state/badge/detail rows:', c.reasonState, c.badge, c.detailRows.length);

  // 明细行仍保留逐日推演弹框
  await page.evaluate(() => { const tr = document.querySelector('#up-valid-tbody tr'); if (tr) tr.click(); });
  await page.waitForFunction(() => !!document.getElementById('upadj-modal'), null, { timeout: 30000 }).catch(() => {});
  const d = await page.evaluate(() => ({
    modal: !!document.getElementById('upadj-modal'),
    text: document.getElementById('upadj-modal') ? document.getElementById('upadj-modal').innerText.slice(0, 120) : ''
  }));
  console.log('D modal:', d.modal, JSON.stringify(d.text));

  let pass = true;
  const check = (ok, msg) => { if (!ok) { console.log('FAIL ' + msg); pass = false; } };
  check(a.bv === 592, 'BUILD_VERSION=592');
  check(a.noAvoidRows > 0 && a.noAvoidVerdicts.includes('加量未避缺货'), 'A 无避缺判定出现「加量未避缺货」');
  check(a.noAvoidVerdicts.every(v => v === '加量未避缺货' || v === '暂无缺口·观察中'), 'A 判定值只保留两类');
  check(!/确认冗余|冗余加量/.test(a.visibleText), 'A 页面可见文案不再出现确认冗余');
  check(/闭环多由下一笔补货触发/.test(a.visibleText), 'A 说明已注明闭环不等于冗余');
  check(!a.heads.includes('性质'), 'A 增量原因表无性质列');
  check(a.hasAvoidHeader, 'A 避缺明细有抬头');
  check(a.hasNoAvoidHeader, 'A 无避缺明细抬头保留');
  check(a.detailRows.length > 0, 'A 避缺明细非空');
  check(b.reasonState === '其他', 'B 原因筛选生效');
  check(b.badge, 'B 筛选标签出现');
  check(!b.modal, 'B 点原因不应弹框');
  check(b.jumpFlag === false, 'B 跳转标志已消费');
  check(b.detailRows.length > 0 && b.detailRows.length < a.detailRows.length, 'B 明细被筛选');
  check(b.detailRows.every(r => r[4] === '其他'), 'B 明细原因均为其他');
  check(c.reasonState === 'all' && !c.badge && c.detailRows.length === a.detailRows.length, 'C 再点原因取消筛选');
  check(d.modal, 'D 明细行仍可打开逐日推演弹框');
  check(errs.length === 0, '运行时错误 ' + JSON.stringify(errs.slice(0, 3)));
  console.log(pass ? '✅ PASS' : '❌ FAIL');
  await browser.close();
  server.close();
  process.exit(pass ? 0 : 1);
})();
