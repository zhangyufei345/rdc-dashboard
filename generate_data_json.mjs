// 数据预转换脚本：将 xlsx 预解析为行化 JSON，网页加载时跳过 SheetJS 解压/解析，大幅提升打开速度。
// 用法（在项目根目录执行）：
//   node generate_data_json.mjs [--only=orders|inventory|transship]
// 依赖：xlsx@0.18.5（须与网页 CDN 版本一致，保证 sheet_to_json 行化结果一致）
// 产物：每个 <name>.xlsx 生成 <name>.json + manifest.json（含各源文件 sha256）
// 注意：保留原 xlsx 不删除，网页端 JSON 异常时自动回退到 xlsx。

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createRequire } from 'module';

// xlsx 安装在托管 node workspace，用绝对路径 require（ESM 不走 NODE_PATH）
const require = createRequire(import.meta.url);
const XLSX = require('C:/Users/zhangyufei1/.workbuddy/binaries/node/workspace/node_modules/xlsx');

const ROOT = process.cwd();

// v203: 删除「表头为空 且 整列全为 null/空串」的列（纯占位列）。
//   用途：基础数据 sheet 有 30 列，其中 10 列表头为空且整列全是 null，占体积 27%。
//   为什么安全：前端按**表头名**寻列（bColIdx），无名列永远查不到；硬编码索引 r[0]/r[1]
//   （产品编码/产品名称）表头非空，必然保留。任一列若有实际数据则原样保留，不丢信息。
function projectEmptyColumns(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return arr;
  const head = arr[0] || [];
  const keep = [];
  for (let c = 0; c < head.length; c++) {
    if (String(head[c] || '').trim() !== '') { keep.push(c); continue; }
    let hasData = false;
    for (let r = 1; r < arr.length; r++) {
      const v = arr[r] && arr[r][c];
      if (v !== null && v !== undefined && v !== '') { hasData = true; break; }
    }
    if (hasData) keep.push(c); // 表头空但有数据 → 保留，宁可多存也不丢信息
  }
  if (keep.length === head.length) return arr;
  return arr.map(row => keep.map(i => (row ? row[i] : null)));
}

// 与网页端 sheet_to_json 选项保持一致（raw:true 时 dateNF 无效，故一致）
const SHEET_OPTS = { header: 1, defval: null, raw: true };

// v201 阶段D: 源 xlsx 哈希记忆（.cache/source_hashes.json）—— 源未变跳过输出 JSON 写入
//   部署"只更新 8月订单"时，inventory.xlsx / transship.xlsx 等未触碰 → 不重写对应 JSON →
//   manifest 哈希不变 → 客户端无需拉取。解决"每次都全量更新"的体感问题。
//
// ============================================================================
// 🔴🔴 v382 重大修正：manifest 哈希口径 = 「输出 JSON 自身哈希」（原为「源 xlsx 哈希」）
// ============================================================================
// 【事故】2026-09-23 v381 修复了「基础数据」淘汰品列跨子表错配（数据正确性 bug），
//   代码变更 + 重生成 inventory-master.json 后，用户刷新却看不到修复生效 ——
//   09855 仍被误判为淘汰品、导出「下调预警」里华北依旧缺它。
//
// 【根因】v381 是**纯代码修复，inventory.xlsx 源文件一个字节都没动**。
//   而 manifest 里存的是 sha256(inventory.xlsx)，源没变 → 该哈希恒定不变 →
//   客户端 refreshFromManifest 逐文件比对判「无变化」→ **永不重拉 inventory-master.json**
//   → 用户 IDB 里永远是修复前的旧 productMaster。
//   实测铁证：manifest 里 inventory-core.json 与 inventory-master.json 声明**同一个哈希**
//   （6365a1be…），而两个文件内容完全不同 —— 因为那根本不是文件哈希，是 inventory.xlsx 的哈希。
//   13 个受管文件里 7 个自相矛盾（inventory×2 / data.json / data-2026-05..08）。
//
// 【代价】任何「源没变但输出 JSON 变了」的部署（代码修复、解析逻辑调整、重跑、手工修 JSON）
//   都会**静默失效**：脚本以为"无变化"，客户端也以为"无变化"，只有源数据更新才生效。
//   这是一个**只影响老用户（有 IDB 缓存）**的隐性故障，全新访问者反而正常 —— 极难发现。
//
// 【修法】manifest 一律记录 **sha256(输出 JSON 文件本身)**：
//   ✅ 源变了 → JSON 变 → 哈希变 → 客户端重拉（原行为不变）
//   ✅ 源没变但 JSON 变了 → 哈希变 → 客户端重拉（**本次修复的核心**）
//   ✅ 都不变 → 哈希不变 → 客户端走 IDB 缓存秒开（原行为不变）
//   即：口径改成「数据内容的哈希」，比「源文件的哈希」更严格且无副作用。
//
// 【注意】`--only` 与「源未变跳过」两个分支原先都写 `= currentSrcHash`（源哈希），
//   是坑的核心 —— 已一并改为对目标 JSON 重算 sha256File()。
// ============================================================================
const CACHE_DIR = path.join(ROOT, '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'source_hashes.json');
function loadHashCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch (e) {}
  return {};
}
function saveHashCache(map) {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(map, null, 2));
  } catch (e) { console.warn('⚠️ 源哈希缓存保存失败：' + e.message); }
}
const hashCache = loadHashCache();

// v201 阶段D: --only 参数，按模块选择性生成
//   --only=orders 仅重新生成 data*.xlsx 对应 JSON
//   --only=inventory 仅重新生成 inventory.xlsx 对应 JSON
//   --only=transship 仅重新生成 transship.xlsx 对应 JSON
//   不传 = 全部生成（向后兼容）
const argOnly = (process.argv.find(a => a.startsWith('--only=')) || '').split('=')[1];
const onlySet = argOnly ? new Set(argOnly.split(',').map(s => s.trim())) : null;
function sourceCategory(src) {
  if (/^data.*\.xlsx$/i.test(src)) return 'orders';
  if (/^inventory\.xlsx$/i.test(src)) return 'inventory';
  if (/^transship\.xlsx$/i.test(src)) return 'transship';
  return null;
}

// v201: 按需 fetch 的 JSON 文件不进 manifest（前端通过 ensureTransship/ensureSlowDiag/ensureInventoryExtra/ensureInventoryMaster 按页触发）
//   这是 v196 方案 B + v201 阶段 A 的设计：源数据按"用得到才拉"原则，首屏 manifest 只含必需文件
//   历史 bug：v196/v198 系列声称"transship.json 移出首屏 manifest"，但脚本从未实际修改，
//   导致每次 generate 都把它加回 manifest —— 部署链路的隐性回归（每次更新"看似全量更新"的根因之一）。
//   注：inventory-master.json 含基础数据（产品主数据源），被 v198 改为强制依赖——多数页都需要，
//       暂留 manifest（首屏加载 ~1.5MB；后续可拆为按需 ensureInventoryMaster）。inventory-plan.json 无数据时不创建。
const ON_DEMAND_FILES = new Set([
  'transship.json',          // 转储数据（ensureTransship）
  'inventory-extra.json',    // 拉回数据+5/6月库存覆盖（ensureInventoryExtra）
  'inventory-status.json',   // 5/6/7月库存状态分析（ensureSlowDiag）
  'inventory-plan.json'      // 分仓计划（v201 阶段A；plan-monitor 用；若源无此 sheet 则不创建）
]);

// 需要转换的源文件（排除备份文件）
function findSources() {
  const files = fs.readdirSync(ROOT).filter(f => {
    const lower = f.toLowerCase();
    if (lower.includes('backup')) return false;
    return /^data.*\.xlsx$/i.test(f) || /^inventory\.xlsx$/i.test(f) || /^transship\.xlsx$/i.test(f);
  });
  // v201 阶段D: --only 过滤（按模块选择性生成）
  const filtered = onlySet ? files.filter(f => onlySet.has(sourceCategory(f))) : files;
  if (onlySet && files.length !== filtered.length) {
    console.log(`   --only=${argOnly} 过滤：${files.length} → ${filtered.length} 个源文件`);
  }
  return filtered.sort();
}

function sha256File(p) {
  const buf = fs.readFileSync(p);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 读取产品主数据（产品.xlsx），构建多维度产品属性映射。
// 该文件含 4 个 sheet：
//   「产品列表」：产品编码 / ABC分类 / 品牌 / 箱规转化因子 等
//   「常规品」  ：v397 新增，产品编码 / 产品名称（**无表头**，两列）—— 名单内的 SKU 按常规品计算
//   「单价」：物料编码 / 单价
//   「淘汰品」：产品编码 / 是否为淘汰品
// 列定位统一按表头名动态查找（兼容新旧列顺序，避免硬编码列号取空）。
//
// 🔴 v397 重要背景（2026-10-11 实测）：用户自 0908 起提供的产品数据是 **36 列 SAP 全量导出格式**，
//   只含「产品列表」（+1010 起新增「常规品」），**不再带「单价」「淘汰品」两个 sheet**；
//   且新格式里的「成本价/产品单价」与旧「单价」sheet **不等价**（2027 个可比样本中仅 2 个相等），
//   「当前生命周期」整列为空（无法派生淘汰品）→ 直接覆盖会让 priceMap 9093→0、discontinuedMap 530→0
//   （前端「拉回数据」金额换算与慢动品页「是否淘汰」筛选会静默降级）。
//   故项目根 产品.xlsx 采用**无损合成**：产品列表/常规品 取最新导出，单价/淘汰品 沿用历史版本。
//   若将来这两个 sheet 真的缺失，本函数会打印醒目告警而不是静默产出空 map。
function buildProductMaster() {
  const p = path.join(ROOT, '产品.xlsx');
  const empty = { boxSpecMap: {}, priceMap: {}, discontinuedMap: {}, brandMap: {}, abcMap: {}, conventionalSkus: {} };
  if (!fs.existsSync(p)) { console.log('   (未找到 产品.xlsx，产品主数据为空)'); return empty; }
  const wb = XLSX.read(fs.readFileSync(p), { type: 'array' });
  const out = { boxSpecMap: {}, priceMap: {}, discontinuedMap: {}, brandMap: {}, abcMap: {}, conventionalSkus: {} };
  function colIdx(header, name) {
    for (let i = 0; i < (header || []).length; i++) {
      if (String(header[i] || '').trim() === name) return i;
    }
    return -1;
  }
  function loadSheet(name) {
    if (!wb.SheetNames.includes(name)) return null;
    return XLSX.utils.sheet_to_json(wb.Sheets[name], SHEET_OPTS);
  }
  // 1) 产品列表：箱规 / 品牌 / ABC
  const list = loadSheet('产品列表') || loadSheet(wb.SheetNames[0]);
  if (list && list.length > 0) {
    const h = list[0] || [];
    const cCode = colIdx(h, '产品编码') >= 0 ? colIdx(h, '产品编码') : 0;
    const cSpec = colIdx(h, '箱规转化因子');
    const cBrand = colIdx(h, '品牌');
    const cAbc = colIdx(h, 'ABC分类');
    for (let i = 1; i < list.length; i++) {
      const r = list[i];
      const code = String(r[cCode >= 0 ? cCode : 0] || '').trim();
      if (!code) continue;
      if (cSpec >= 0) { const v = Number(r[cSpec]); if (!isNaN(v) && v > 0) out.boxSpecMap[code] = v; }
      if (cBrand >= 0) { const b = String(r[cBrand] || '').trim(); if (b) out.brandMap[code] = b; }
      if (cAbc >= 0) { const a = String(r[cAbc] || '').trim(); if (a) out.abcMap[code] = a; }
    }
  }
  // 2) 单价：物料编码 -> 单价
  const price = loadSheet('单价');
  if (price && price.length > 0) {
    const h = price[0] || [];
    const cCode = colIdx(h, '物料编码') >= 0 ? colIdx(h, '物料编码') : 0;
    const cPrice = colIdx(h, '单价');
    for (let i = 1; i < price.length; i++) {
      const r = price[i];
      const code = String(r[cCode >= 0 ? cCode : 0] || '').trim();
      if (!code) continue;
      if (cPrice >= 0) { const v = Number(r[cPrice]); if (!isNaN(v)) out.priceMap[code] = v; }
    }
  }
  if (!price || price.length === 0) console.log('   ⚠️ 产品.xlsx 缺「单价」sheet → priceMap 将为空（前端「拉回数据」金额换算会退化为 0，请确认源文件是否换格式）');
  else if (Object.keys(out.priceMap).length === 0) console.log('   ⚠️ 产品.xlsx「单价」sheet 未解析出任何数据，请检查列名是否为「物料编码 / 单价」');
  // 3) 淘汰品：产品编码 -> 是否为淘汰品
  const disc = loadSheet('淘汰品');
  if (disc && disc.length > 0) {
    const h = disc[0] || [];
    const cCode = colIdx(h, '产品编码') >= 0 ? colIdx(h, '产品编码') : 0;
    const cObs = colIdx(h, '是否为淘汰品');
    for (let i = 1; i < disc.length; i++) {
      const r = disc[i];
      const code = String(r[cCode >= 0 ? cCode : 0] || '').trim();
      if (!code) continue;
      if (cObs >= 0) { const v = String(r[cObs] || '').trim(); if (v) out.discontinuedMap[code] = v; }
    }
  }
  if (!disc || disc.length === 0) console.log('   ⚠️ 产品.xlsx 缺「淘汰品」sheet → discontinuedMap 将为空（慢动品页「是否淘汰」筛选会退化，请确认源文件是否换格式）');
  // 4) v397 常规品名单：无表头两列 [产品编码, 产品名称]
  //    业务口径（用户 2026-10-11）：「这里面的产品都是现在是促销装和新品，但是是按分仓需求补货的，
  //    因此在慢动品分析和补货建议模块将这些SKU也当做常规品计算」→ 前端 isExcludedProduct / _isExcluded
  //    一律先查本名单，命中即直接判为「非排除」（覆盖 供应链属性 / 生命周期标签 / 覆盖周数分类 三处判据）。
  //    用户会**定期更新**该 sheet，故一律从数据读取，禁止在前端硬编码 SKU。
  //    兼容性：若用户今后自行加上表头，首行会以「产品编码」开头 → 自动跳过。
  const conv = loadSheet('常规品');
  if (conv && conv.length > 0) {
    const isHeader = /产品编码|物料编码|SKU/i.test(String((conv[0] || [])[0] || ''));
    for (let i = isHeader ? 1 : 0; i < conv.length; i++) {
      const r = conv[i];
      if (!r) continue;
      const code = String(r[0] == null ? '' : r[0]).trim();
      if (!code) continue;
      const nm = String(r[1] == null ? '' : r[1]).trim();
      out.conventionalSkus[code] = nm;
    }
  } else {
    console.log('   (产品.xlsx 无「常规品」sheet，常规品名单为空——慢动品/补货建议将按原品类判据排除)');
  }
  console.log('   产品主数据：boxSpec=' + Object.keys(out.boxSpecMap).length + ' 单价=' + Object.keys(out.priceMap).length + ' 淘汰品=' + Object.keys(out.discontinuedMap).length + ' 品牌=' + Object.keys(out.brandMap).length + ' ABC=' + Object.keys(out.abcMap).length + ' 常规品名单=' + Object.keys(out.conventionalSkus).length);
  return out;
}

// 解析转储数据源（上半年转储.XLSX），输出与网页 dataStore.transship 同构的数组
function parseTransship(srcPath) {
  function normDate(v) {
    if (!v) return null;
    if (typeof v === 'number') {
      const d = new Date((v - 25569) * 86400 * 1000);
      return isNaN(d.getTime()) ? null : d;
    }
    if (v instanceof Date) return v;
    if (typeof v === 'string') {
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d;
    }
    return null;
  }
  function fmtDate(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function getSafeStr(r, i) { return String((r && r[i]) || '').trim(); }
  function getSafeNum(r, i) { const v = (r && r[i]); const n = Number(v); return isNaN(n) ? 0 : n; }
  function rdcOf(loc) {
    if (loc.startsWith('20')) return '东北RDC';
    if (loc.startsWith('40')) return '华南RDC';
    if (loc.startsWith('60')) return '西北RDC';
    if (loc.startsWith('70')) return '华中RDC';
    if (loc.startsWith('80')) return '西南RDC';
    if (loc.startsWith('90')) return '华北RDC';
    return '未知';
  }
  function typeOf(loc) {
    if (loc.endsWith('23') || loc.endsWith('06')) return '免费单转储';
    if (loc.endsWith('03')) return 'KA常规转储';
    return '常规转储';
  }

  const wb = XLSX.read(fs.readFileSync(srcPath), { type: 'array' });
  const list = [];
  const seen = new Set();

  // Sheet1 表头：公司/创建日期/创建者/收货库位/收货工厂/物料/短文本/PO数量/OUn/OUn/计划数量/OUn/确认数量/OUn/发货单数量/OUn/发货工厂/发货RDC/采购凭证/null/删除标记/入库数量/OUn/发货过账数量/OUn
  const sh1 = XLSX.utils.sheet_to_json(wb.Sheets['Sheet1'], SHEET_OPTS);
  for (let i = 1; i < sh1.length; i++) {
    const r = sh1[i];
    if (!r) continue;
    const d = normDate(r[1]);
    if (!d) continue;
    const loc = getSafeStr(r, 3);
    if (!loc || loc.startsWith('30')) continue;
    if (!/^\d/.test(loc) || !(loc.startsWith('20') || loc.startsWith('40') || loc.startsWith('60') || loc.startsWith('70') || loc.startsWith('80') || loc.startsWith('90'))) continue;
    const material = getSafeStr(r, 5);
    if (!material) continue;
    const dateStr = fmtDate(d);
    const key = dateStr + '|' + material + '|' + loc + '|' + getSafeNum(r, 7) + '|' + getSafeNum(r, 21) + '|' + getSafeNum(r, 23);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      date: dateStr, dateStr,
      location: loc, rdc: rdcOf(loc), factory: getSafeStr(r, 4),
      material, materialName: getSafeStr(r, 6),
      poQty: getSafeNum(r, 7), planQty: getSafeNum(r, 10),
      confirmQty: getSafeNum(r, 12), invoiceQty: getSafeNum(r, 14),
      unit: getSafeStr(r, 22), isBox: getSafeStr(r, 22) === '箱',
      transType: typeOf(loc),
      shipFactory: getSafeStr(r, 16),
      inboundQty: getSafeNum(r, 21),
      deliveryQty: getSafeNum(r, 23)
    });
  }

  // Sheet3 表头：创建日期/创建者/收货库位/收货仓/物料/短文本/PO数量/OUn/OUn/计划数量/OUn/确认数量/OUn/发货单数量/OUn/发货工厂/发货RDC/采购凭证/删除标记/入库数量/OUn/发货过账数量/OUn
  if (wb.SheetNames.includes('Sheet3')) {
    const sh3 = XLSX.utils.sheet_to_json(wb.Sheets['Sheet3'], SHEET_OPTS);
    for (let i = 1; i < sh3.length; i++) {
      const r = sh3[i];
      if (!r) continue;
      const d = normDate(r[0]);
      if (!d) continue;
      const loc = getSafeStr(r, 2);
      if (!loc || loc.startsWith('30')) continue;
      if (!/^\d/.test(loc) || !(loc.startsWith('20') || loc.startsWith('40') || loc.startsWith('60') || loc.startsWith('70') || loc.startsWith('80') || loc.startsWith('90'))) continue;
      const material = getSafeStr(r, 4);
      if (!material) continue;
      const dateStr = fmtDate(d);
      const key = dateStr + '|' + material + '|' + loc + '|' + getSafeNum(r, 6) + '|' + getSafeNum(r, 19) + '|' + getSafeNum(r, 21);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        date: dateStr, dateStr,
        location: loc, rdc: rdcOf(loc), factory: getSafeStr(r, 3),
        material, materialName: getSafeStr(r, 5),
        poQty: getSafeNum(r, 6), planQty: getSafeNum(r, 9),
        confirmQty: getSafeNum(r, 11), invoiceQty: getSafeNum(r, 13),
        unit: getSafeStr(r, 20), isBox: getSafeStr(r, 20) === '箱',
        transType: typeOf(loc),
        shipFactory: getSafeStr(r, 15),
        inboundQty: getSafeNum(r, 19),
        deliveryQty: getSafeNum(r, 21)
      });
    }
  }

  return { transship: list, generatedAt: new Date().toISOString() };
}

// ============================================================================
// v439: 「山姆需求」自动同步 → sams-demand.xlsx（每次「更新订单部署」都刷新）
// ============================================================================
// 【为什么加】山姆前置仓补货跟踪页的 samsLoad() 直接 fetch('./sams-demand.xlsx?t=...')，
//   读的是一个**独立 8KB 文件**，不是 data.json。而 v422 起「山姆需求」已并入月度订单
//   部署文件（data.xlsx 的「山姆需求」sheet）。此前只在 v422 抽取过一次 →
//   sams-demand.xlsx 停在 2026-10-18（2026-10-26 实测：实际出货列最新只到 10/12-18，
//   10/19-25 整周空白），导致山姆预警线的输入（历史周均/σ/上沿 + 未来 DP）长期冻结，
//   页面「预警线」怎么都不动。根因是「新数据早进 data.json 了，但山姆页没读」。
// 【怎么修】每次跑本脚本处理 data.xlsx 时，把「山姆需求」sheet 原样导回 sams-demand.xlsx，
//   前端零改动、不 bump 版本号（纯数据管道修复）。源 sheet 缺失/为空时保留旧文件并告警。
// 【幂等】内容未变时**不写盘**（xlsx 内嵌写入时间戳，无脑重写会让 git 每次都报改动）。
function exportSamsDemand(wb) {
  const sn = (wb.SheetNames || []).find(n => String(n || '').indexOf('山姆需求') >= 0);
  if (!sn) { console.log('   ⏭️ data.xlsx 无「山姆需求」sheet，保留旧 sams-demand.xlsx'); return; }
  let aoa = XLSX.utils.sheet_to_json(wb.Sheets[sn], SHEET_OPTS);
  if (!aoa || aoa.length < 2) { console.log('   ⚠️「山姆需求」sheet 为空，保留旧 sams-demand.xlsx'); return; }
  // v608（2026-12-09）：兼容源「山姆需求」表头 63 列（含渠道L1/L2/DP子渠道 6 列）
  //   但数据行这 6 列折叠、col8 起左移 6 位的情况。前端 samsBuild 按表头 findCol
  //   后取同索引数据行，数据行错位会导致「计划指标」读到数字 → 全仓被判无效 →
  //   警戒线水位卡片区空白（whs=0）。这里在导出前补齐数据行空列，使其与表头对齐。
  //   旧格式（数据行本就与表头对齐）shift=0，行为完全不变。
  {
    const hdr = aoa[0] || [];
    const hdrMi = hdr.indexOf('计划指标');
    if (hdrMi >= 0) {
      let rowMi = -1;
      for (let r = 1; r < aoa.length && rowMi < 0; r++) {
        const row = aoa[r] || [];
        for (let j = 0; j < row.length; j++) {
          if (row[j] === '实际出货_数量' || row[j] === 'DP_共识数量') { rowMi = j; break; }
        }
      }
      const shift = rowMi - hdrMi;   // 数据行相对表头左移 → 负数；需补回 -shift 列
      if (rowMi >= 0 && shift < 0 && shift >= -12) {
        aoa = [hdr].concat(aoa.slice(1).map(row => {
          const rr = Array.from(row || []);
          rr.splice(8, 0, ...Array(-shift).fill(null));  // 渠道维度列在 col8 起
          return rr;
        }));
        console.log(`   ✓ 山姆需求数据行补齐 ${-shift} 列（表头 ${hdrMi} vs 数据 ${rowMi}），对齐前端按表头定位`);
      }
    }
  }
  const outPath = path.join(ROOT, 'sams-demand.xlsx');
  // 幂等闸门：和现有文件内容逐值比对，一致就不写（避免时间戳导致的假改动）
  if (fs.existsSync(outPath)) {
    try {
      const oldWb = XLSX.read(fs.readFileSync(outPath), { type: 'array' });
      const oldAoa = XLSX.utils.sheet_to_json(oldWb.Sheets[oldWb.SheetNames[0]], SHEET_OPTS);
      if (JSON.stringify(oldAoa) === JSON.stringify(aoa)) {
        console.log(`   ⏭️ sams-demand.xlsx 内容未变，跳过写入（源「${sn}」${aoa.length} 行）`);
        return;
      }
    } catch (e) { /* 旧文件损坏 → 走重写 */ }
  }
  const wbOut = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wbOut, XLSX.utils.aoa_to_sheet(aoa), '需求计划');
  XLSX.writeFile(wbOut, outPath);
  console.log(`   ✓ sams-demand.xlsx 已同步（源「${sn}」${aoa.length} 行 × ${(aoa[0] || []).length} 列）`);
}

function main() {
  // v202 修复 TDZ：manifest 必须在最顶部声明。此前它在 for 循环之后才 const 声明，
  //   不带 --only 时「--only 跳过」循环体不执行（allSources===allSourceFiles）故不报错；
  //   一旦带 --only=orders，循环体在声明前访问 manifest.files → ReferenceError:
  //   Cannot access 'manifest' before initialization，脚本直接崩。
  const manifest = { generatedAt: new Date().toISOString(), files: {} };
  const allSources = findSources(); // 受 --only 过滤后的
  const allSourceFiles = fs.readdirSync(ROOT).filter(f => {
    const lower = f.toLowerCase();
    if (lower.includes('backup')) return false;
    return /^data.*\.xlsx$/i.test(f) || /^inventory\.xlsx$/i.test(f) || /^transship\.xlsx$/i.test(f);
  }).sort();
  // --only 过滤的：保留旧 manifest 哈希（确保客户端不误判为"删除"）
  // v382: 🔴 哈希口径统一为「输出 JSON 自身哈希」——此时直接对该 JSON 重算，
  //   而不是取源 xlsx 哈希。这样即使 JSON 在别处被改写（重跑/手工修复/前端解析变更），
  //   哈希也会跟着变，客户端能感知到。详见文件顶部 v382 说明。
  for (const src of allSourceFiles) {
    if (allSources.indexOf(src) >= 0) continue;
    const outJson = src.replace(/\.xlsx$/i, '') + '.json';
    const primaryOutJson = (src.replace(/\.xlsx$/i, '') === 'inventory') ? 'inventory-core.json' : outJson;
    if (!ON_DEMAND_FILES.has(primaryOutJson) && fs.existsSync(path.join(ROOT, primaryOutJson))) {
      manifest.files[primaryOutJson] = sha256File(path.join(ROOT, primaryOutJson));
      console.log(`   ⏭️ --only 跳过：${src}（保留旧 JSON + 旧 manifest 哈希）`);
    }
    if (src.replace(/\.xlsx$/i, '') === 'inventory') {
      ['inventory-master.json', 'inventory-plan.json'].forEach(f => {
        if (fs.existsSync(path.join(ROOT, f)) && !ON_DEMAND_FILES.has(f)) {
          manifest.files[f] = sha256File(path.join(ROOT, f));
        }
      });
    }
  }

  const sources = allSources;
  if (sources.length === 0) {
    console.error('未找到 data*.xlsx / inventory.xlsx / transship.xlsx，请在项目根目录运行。');
    process.exit(1);
  }

  let totalRows = 0;

  for (const src of sources) {
    const srcPath = path.join(ROOT, src);
    const base = src.replace(/\.xlsx$/i, '');
    const outJson = base + '.json';

    console.log(`→ 转换 ${src} ...`);

    // v201 阶段D: 源哈希记忆 —— 源 xlsx 未变则跳过输出 JSON 写入（保留旧 JSON + 旧 manifest 哈希）
    const currentSrcHash = sha256File(srcPath);
    // inventory.xlsx 拆为多文件，主输出 inventory-core.json 存在 + 哈希一致即视为未变
    const primaryOutJson = (base === 'inventory') ? 'inventory-core.json' : outJson;
    // 🔴 v397: data.json 的产物还依赖**第二个源文件** 产品.xlsx（buildProductMaster 的 5 个 map + 常规品名单）。
    //   旧逻辑只把 data*.xlsx 自身的哈希写进跳过判据 → 用户「只更新产品数据、不更新订单」时会被静默跳过，
    //   新的常规品名单/箱规/品牌**永远进不了 data.json 且没有任何报错**（同类静默陷阱见 v391）。
    //   故把 产品.xlsx 的哈希一起并入跳过键（仅对 base==='data' 生效；data-2026-XX.json 不含产品主数据）。
    const _prodFile = path.join(ROOT, '产品.xlsx');
    const _extraHash = (base === 'data')
      ? '|产品.xlsx:' + (fs.existsSync(_prodFile) ? sha256File(_prodFile) : 'none')
      : '';
    const _srcKey = currentSrcHash + _extraHash;
    if (hashCache[src] === _srcKey && fs.existsSync(path.join(ROOT, primaryOutJson))) {
      console.log(`   ⏭️ 源未变（哈希一致），跳过：${primaryOutJson}（保留旧 JSON + 旧 manifest 哈希）`);
      // v439: 源未变也保证 sams-demand.xlsx 存在且与「山姆需求」sheet 一致（防文件被删/被改后不同步）
      if (base === 'data') {
        try { exportSamsDemand(XLSX.read(fs.readFileSync(srcPath), { type: 'array' })); }
        catch (e) { console.error('   ⚠️ sams-demand.xlsx 同步失败：' + e.message); }
      }
      // v382: 🔴 哈希口径 = 输出 JSON 自身哈希（不再用源 xlsx 哈希）。
      //   这样即使源没变、但 JSON 因代码修复/重跑被重写，哈希也会变 → 客户端强制重拉。
      if (!ON_DEMAND_FILES.has(primaryOutJson)) {
        manifest.files[primaryOutJson] = sha256File(path.join(ROOT, primaryOutJson));
      }
      // inventory 拆出来的 inventory-master.json/inventory-plan.json 也都纳入 manifest（如已存在）
      if (base === 'inventory') {
        ['inventory-master.json', 'inventory-plan.json'].forEach(f => {
          if (fs.existsSync(path.join(ROOT, f)) && !ON_DEMAND_FILES.has(f)) {
            manifest.files[f] = sha256File(path.join(ROOT, f));
          }
        });
      }
      continue;
    }
    hashCache[src] = _srcKey;

    if (base === 'transship') {
      const payload = parseTransship(srcPath);
      fs.writeFileSync(path.join(ROOT, outJson), JSON.stringify(payload));
      // v201: transship.json 按需 fetch，不进 manifest（修复 v196 脚本未真改的隐性 bug）
      // v382: 🔴 哈希口径 = 输出 JSON 自身哈希（见文件顶部 v382 说明）
      if (!ON_DEMAND_FILES.has(outJson)) manifest.files[outJson] = sha256File(path.join(ROOT, outJson));
      console.log(`   ${outJson}   rows=${payload.transship.length}`);
      continue;
    }

    if (base === 'inventory') {
      // v201 阶段A: inventory.xlsx 拆为 3 个 JSON（首屏 + 产品主数据 + 分仓计划按需加载）
      // 首屏 inventory-core.json 仅含 cov7/库存金额/库存覆盖/订单满足率/周转（~500KB，替代原 3.7MB inventory.json）
      // 按需 inventory-master.json 含 基础数据（v198 切的主数据源，按需加载，~2MB）
      // 按需 inventory-plan.json 含 分仓计划（plan-monitor 用，~135KB）
      const wb = XLSX.read(fs.readFileSync(srcPath), { type: 'array' });
      // v202 修正：v201 首版拆分只定义 CORE/MASTER/PLAN，把 拉回数据/转储数据/5·6月覆盖/状态分析
      //   四个 sheet 落进「未分类」警告后直接丢弃 → 转储数据（2026-07~08，与 transship.json 的
      //   2026-01~06 互补、零重叠）和拉回数据（本轮新增 1763 行）在拆分后彻底丢失。
      //   现在五路全量落盘：core(首屏) / master(首屏·产品主数据) / plan(按需) / extra(按需) / status(按需)
      // v276: 8月库存全量更新——窗口平移（8月=当前月，7月=上一月，6月=再上一月），5月退出活跃解析
      // v395: 9月窗口平移（9月=当前月/cov7，8月=上一月/cov6，7月=再上一月/cov5），6月退出活跃解析。
      //   注意：cov5/6/7 是**位置语义**，平移后同一位置槽指向新月份的 sheet —— 前端 L15705-15712 必须同步改，
      //   且必须 bump DB_VERSION（老缓存 cov7 非空、长度足够，健康检查判"正常"不会补拉 → 永久停在 8 月）。
      //   本文件路径 = 项目根 inventory.xlsx（= 8月模板合并 9月数据：保留 2025 全年 + 拉回 1-9 月 + 转储 7-9 月）
      // v481(10月窗口): 9月=上一月 / 10月=当前月 / 8月=再上一月，7月退出活跃解析。
      //   inventory.xlsx 由 tools/merge_inventory_month.py 构建：以 9月合并件为底，
      //   保留产品主数据 10644 行 + 拉回 1-9月 + 转储 7-9月 + 库存金额 2025 全年，追加 10 月增量。
      //   ⚠️「山姆转储」是模板新增 sheet、前端 0 引用，故意不进白名单（生成器会打一条未分类警告，属预期）。
      // v607(11月窗口): 10月=上一月 / 11月=当前月 / 9月=再上一月，8月退出活跃解析。
      //   前端槽位同步：cov5=9月覆盖(EXTRA) / cov6=10月覆盖(CORE) / cov7=11月覆盖(CORE)；
      //   status5=9月 / status6=10月 / status7=11月（STATUS）。缺一即静默停在旧月。
      const CORE_SHEETS = ['订单满足率', '2026周转', '2025周转', '库存金额', '库存覆盖', '10月库存覆盖数据', '11月库存覆盖数据'];
      const MASTER_SHEETS = ['基础数据'];
      const PLAN_SHEETS = ['分仓计划'];
      const EXTRA_SHEETS = ['拉回数据', '转储数据', '9月库存覆盖数据'];
      const STATUS_SHEETS = ['9月库存状态分析', '10月库存状态分析', '11月库存状态分析'];
      // v607: 拉回数据「提交人」直接 join 进行内 —— 基础数据「转储单号→提交人」映射。
      //   🔴 不能只靠前端查表：拉回在 inventory-extra.json 里按需加载，基础数据可能在它之后才到；
      //      且刷新走 IDB 缓存时不重跑解析，全局映射会丢 → 筛选框只剩「未标注」。行内字段最稳。
      let _billSubmitMap = null;
      function billSubmitMap() {
        if (_billSubmitMap) return _billSubmitMap;
        const ws = wb.Sheets['基础数据'];
        if (!ws) return (_billSubmitMap = {});
        const rows = XLSX.utils.sheet_to_json(ws, SHEET_OPTS);
        const h = rows[0] || [];
        const ib = h.indexOf('转储单号'), iw = h.indexOf('提交人');
        const m = {};
        if (ib >= 0 && iw >= 0) {
          for (let i = 1; i < rows.length; i++) {
            const b = String(rows[i][ib] == null ? '' : rows[i][ib]).trim();
            const w = String(rows[i][iw] == null ? '' : rows[i][iw]).trim();
            if (b && w) m[b] = w;
          }
        }
        console.log(`   基础数据转储单号→提交人映射 ${Object.keys(m).length} 条`);
        return (_billSubmitMap = m);
      }
      function withSubmitter(arr) {
        const h = arr[0] || [];
        const iv = h.indexOf('采购凭证');
        if (iv < 0 || h.indexOf('提交人') >= 0) return arr;
        const map = billSubmitMap();
        let hit = 0;
        const out = arr.map((r, i) => {
          if (i === 0) return r.concat(['提交人']);
          const v = String(r[iv] == null ? '' : r[iv]).trim();
          const who = map[v] || '未标注';
          if (map[v]) hit++;
          return r.concat([who]);
        });
        console.log(`   拉回数据行内补「提交人」：命中 ${hit} 行`);
        return out;
      }
      // v611（2026-12-09 用户口径）：新增慢动品复盘要剔除「100% 虚拟库位造成的假慢动」。
      //   判据：状态表「产品性质=账务处理虚拟库」或「库存地点名称含虚拟」的批次。
      //   按 (RDC, SKU) 汇总虚拟库位金额/数量，行内追加到 11月库存覆盖数据 —— 首屏 inventory-core 自带，
      //   前端复盘页无需加载 8.4MB inventory-status.json（避免卡顿 + IDB 缓存竞态，同拉回提交人套路）。
      let _virtualStockMap = null;
      function virtualStockMap() {
        if (_virtualStockMap) return _virtualStockMap;
        _virtualStockMap = {};
        const st = wb.Sheets['11月库存状态分析'];
        if (!st) return _virtualStockMap;
        const rows = XLSX.utils.sheet_to_json(st, SHEET_OPTS);
        const h = rows[0] || [];
        const cS = h.indexOf('产品编码'), cN = h.indexOf('库存地点名称'), cP = h.indexOf('产品性质');
        const cR = h.indexOf('RDC'), cA = h.indexOf('库存金额_考核'), cQ = h.indexOf('库存数量以基本单位计');
        const nRDC = (n) => ({ '东北':'东北RDC','华南':'华南RDC','西北':'西北RDC','华中':'华中RDC','西南':'西南RDC','华北':'华北RDC' }[String(n||'').replace(/仓$/, '')] || String(n||''));
        let hitRows = 0;
        rows.slice(1).forEach(r => {
          const isV = String(r[cN]||'').indexOf('虚拟') >= 0 || String(r[cP]||'').indexOf('虚拟库') >= 0;
          if (!isV) return;
          const rdc = nRDC(r[cR]), sku = String(r[cS]||'').trim();
          if (!rdc || !sku) return;
          const k = rdc + '|' + sku;
          const e = _virtualStockMap[k] || (_virtualStockMap[k] = { amt: 0, qty: 0 });
          e.amt += Number(r[cA]) || 0; e.qty += Number(r[cQ]) || 0;
          hitRows++;
        });
        console.log(`   虚拟库位汇总（11月状态表）：命中 ${hitRows} 批次 / ${Object.keys(_virtualStockMap).length} 个 RDC×SKU`);
        return _virtualStockMap;
      }
      function withVirtualStock(arr, sheetName) {
        if (sheetName !== '11月库存覆盖数据') return arr;
        const map = virtualStockMap();
        // 第一行是合并单元格标题行（全 null），真表头在第 1 行；列索引必须按第 1 行定位。
        const h = arr[1] || [];
        const cR = h.indexOf('RDC'), cS = h.indexOf('产品编码');
        if (cR < 0 || cS < 0) return arr;
        const nRDC = (n) => ({ '东北':'东北RDC','华南':'华南RDC','西北':'西北RDC','华中':'华中RDC','西南':'西南RDC','华北':'华北RDC' }[String(n||'').replace(/仓$/, '')] || String(n||''));
        let hit = 0;
        const out = arr.map((r, i) => {
          if (i === 0) return r.concat([null, null]);
          if (i === 1) return r.concat(['虚拟库位金额', '虚拟库位数量']);
          const k = nRDC(r[cR]) + '|' + String(r[cS]||'').trim();
          const v = map[k];
          if (v && (v.amt > 0 || v.qty > 0)) hit++;
          return r.concat([v ? v.amt : 0, v ? v.qty : 0]);
        });
        console.log(`   11月覆盖表行内补「虚拟库位金额/数量」：命中 ${hit} 行`);
        return out;
      }
      const coreSheets = {}, masterSheets = {}, planSheets = {}, extraSheets = {}, statusSheets = {};
      let coreRows = 0, masterRows = 0, planRows = 0, extraRows = 0, statusRows = 0;
      wb.SheetNames.forEach(name => {
        const arr = XLSX.utils.sheet_to_json(wb.Sheets[name], SHEET_OPTS);
        if (CORE_SHEETS.includes(name)) {
          const x = withVirtualStock(arr, name);
          coreSheets[name] = x; coreRows += x.length;
        }
        // v203: 基础数据列投影——删掉「表头为空 且 整列全 null」的列（实测 30 列里 10 列是纯占位，
        //   占该 sheet 体积的 27%，即 0.51MB）。安全性：前端 parseInventoryExcel 用 bColIdx() 按
        //   **表头名**寻列，删无名列完全无影响；硬编码索引 r[0]/r[1]（产品编码/产品名称）都在
        //   block A 且表头非空，也会保留。双保险：表头空但整列有数据则保留（防脏数据）。
        else if (MASTER_SHEETS.includes(name)) {
          const proj = projectEmptyColumns(arr);
          masterSheets[name] = proj;
          masterRows += proj.length;
          if (proj[0] && arr[0] && proj[0].length !== arr[0].length) {
            console.log(`   基础数据列投影：${arr[0].length} → ${proj[0].length} 列`);
          }
        }
        else if (PLAN_SHEETS.includes(name)) { planSheets[name] = arr; planRows += arr.length; }
        else if (EXTRA_SHEETS.includes(name)) {
          const x = (name === '拉回数据') ? withSubmitter(arr) : arr;
          extraSheets[name] = x; extraRows += x.length;
        }
        else if (STATUS_SHEETS.includes(name)) { statusSheets[name] = arr; statusRows += arr.length; }
        else console.log(`   ⚠️ inventory.xlsx 出现未分类 sheet：${name}（未输出，请确认 CORE/MASTER/PLAN/EXTRA/STATUS_SHEETS 配置）`);
      });
      const writeSplit = (fileName, sheets, rows) => {
        if (!Object.keys(sheets).length) return; // 空集跳过，避免产出空文件
        const payload = { sheetNames: Object.keys(sheets), sheets };
        const filePath = path.join(ROOT, fileName);
        fs.writeFileSync(filePath, JSON.stringify(payload));
        // v201: inventory-master.json / inventory-plan.json 按需 fetch，不进 manifest（首屏不下载）
        // v382: 🔴 哈希口径改为「输出 JSON 自身的哈希」，不再是源 xlsx 哈希。原因见文件顶部 v382 说明。
        if (!ON_DEMAND_FILES.has(fileName)) manifest.files[fileName] = sha256File(filePath);
        console.log(`   ${fileName}   sheets=${Object.keys(sheets).length}  rows=${rows}  size=${(fs.statSync(filePath).size / 1024).toFixed(1)}KB`);
      };
      writeSplit('inventory-core.json', coreSheets, coreRows);
      writeSplit('inventory-master.json', masterSheets, masterRows);
      writeSplit('inventory-plan.json', planSheets, planRows);
      writeSplit('inventory-extra.json', extraSheets, extraRows);
      writeSplit('inventory-status.json', statusSheets, statusRows);
      // 删除旧 inventory.json（v201 起不再使用；保留会让 manifest 检查 stale 数据）
      const legacyPath = path.join(ROOT, 'inventory.json');
      if (fs.existsSync(legacyPath)) {
        try { fs.unlinkSync(legacyPath); console.log('   ✓ 删除旧 inventory.json'); } catch (e) {}
      }
      // 删除旧 inventory.json 在 manifest 中的引用（如有）
      delete manifest.files['inventory.json'];
      continue;
    }

    const wb = XLSX.read(fs.readFileSync(srcPath), { type: 'array' });
    const sheets = {};
    wb.SheetNames.forEach(name => {
      const arr = XLSX.utils.sheet_to_json(wb.Sheets[name], SHEET_OPTS);
      sheets[name] = arr;
      totalRows += arr.length;
    });

    const payload = { sheetNames: wb.SheetNames, sheets };
    if (base === 'data') {
      const pm = buildProductMaster();
      payload.boxSpecMap = pm.boxSpecMap;
      payload.priceMap = pm.priceMap;
      payload.discontinuedMap = pm.discontinuedMap;
      payload.brandMap = pm.brandMap;
      payload.abcMap = pm.abcMap;
      // v397: 常规品名单随 data.json 下发（data.json 本就是产品主数据的载体，见上方 boxSpecMap 等）。
      //   前端 parseExcel 的 data.json 分支读入 → dataStore.conventionalSkus → isConventionalSku()。
      payload.conventionalSkus = pm.conventionalSkus;
      // 未放行订单需要它把装运条件码映射到 RDC。若源文件里没有，才从历史月 json 回填。
      // 该表为 SAP 静态编码（20东北/50华南/60西北/70华中/80西南/90华北），沿用历史值安全。
      //
      // v181 修复：源文件的 sheet 名会变——8 月及以前叫「装运条件定义」，
      //   2026-09-04 的 9 月文件改叫「装运条件」（内容一致，都是 7 行）。
      //   此前这里是精确匹配 '装运条件定义'，把「有数据但换了名字」误判成缺失，
      //   于是走回填分支，结果 json 里同时出现「装运条件」(自带 7 行) 与
      //   「装运条件定义」(回填 7 行) 两份完全相同的数据，sheetNames 变成 9 个。
      //   HTML 侧用的是模糊匹配（line 1490 的 indexOf('装运条件')），取第一个所以功能没坏，
      //   但属于冗余且易误导。
      //   改法：这里也改成与 HTML 一致的模糊匹配，命中源文件自带的表就直接用，不回填。
      const SHIP_KEY = '装运条件';
      const shipName = (wb.SheetNames || []).find(n => String(n || '').indexOf(SHIP_KEY) >= 0);
      if (shipName) {
        console.log(`   ✓ 装运条件表：使用源文件自带的「${shipName}」（${(payload.sheets[shipName] || []).length} 行），无需回填`);
      } else {
        const histFiles = fs.readdirSync(ROOT)
          .filter(f => /^data-\d{4}-\d{2}\.json$/.test(f) && f !== 'data.json')
          .sort().reverse();
        for (const hf of histFiles) {
          try {
            const hj = JSON.parse(fs.readFileSync(path.join(ROOT, hf), 'utf8'));
            // 历史 json 同样用模糊匹配找，兼容新旧两种名字
            const hName = (hj.sheetNames || []).find(n => String(n || '').indexOf(SHIP_KEY) >= 0);
            if (hName && hj.sheets && hj.sheets[hName] && Array.isArray(hj.sheets[hName])) {
              payload.sheets['装运条件定义'] = hj.sheets[hName];
              payload.sheetNames = payload.sheetNames.filter(n => String(n || '').indexOf(SHIP_KEY) < 0);
              payload.sheetNames.push('装运条件定义');
              console.log(`   ⚠️ data.xlsx 缺「${SHIP_KEY}」sheet，已从 ${hf} 的「${hName}」回填（${payload.sheets['装运条件定义'].length} 行）`);
              break;
            }
          } catch (e) { /* 跳过不可读历史文件 */ }
        }
      }
    }
    // v439: 山姆需求自动同步 —— 每次「更新订单部署」都刷新 sams-demand.xlsx（见函数头说明）
    if (base === 'data') {
      try { exportSamsDemand(wb); }
      catch (e) { console.error('   ⚠️ sams-demand.xlsx 同步失败：' + e.message); }
    }
    fs.writeFileSync(path.join(ROOT, outJson), JSON.stringify(payload));
    // v382: 🔴 哈希口径改为「输出 JSON 自身的哈希」（原为源 xlsx 哈希，见文件顶部 v382 说明）
    if (!ON_DEMAND_FILES.has(outJson)) manifest.files[outJson] = sha256File(path.join(ROOT, outJson));
    console.log(`   ${outJson}   sheets=${wb.SheetNames.length}  rows=${totalRows}`);
    totalRows = 0; // 仅用于日志，每行文件重置
  }

  // v201 阶段D: 保存源 xlsx 哈希记忆（下次跑脚本比对，未变则跳过）
  saveHashCache(hashCache);

  // ===== 补货调整记录（v186 新增数据源：补货调整跟踪模块）=====
  // 来源：S 盘《RDC补货调整记录.xlsx》（计划员手工维护）；用户会复制到桌面「更新部署」再通知更新。
  //   查找顺序：桌面「更新部署」优先 → S 盘兜底。两边都没有时保留已有 adjustments.json 不动。
  // 产物：adjustments.json = { generatedAt, source, count, adjust: [...] }
  //   只存原始记录（13 列），到货日/观察窗口由前端按运输周期动态计算——运输周期改了不用重跑脚本。
  // 口径：窗口缺货量由前端按「订单明细首日缺货量(支) ÷ 箱规」计算，本文件不碰缺货数据。
  {
    const ADJ_CANDIDATES = [
      'C:/Users/zhangyufei1/Desktop/更新部署/RDC补货调整记录.xlsx',
      'S:/供应链/供应链计划部/03.创新/12.补货计划工作记录/RDC补货调整记录.xlsx'
    ];
    const adjSrc = ADJ_CANDIDATES.find(p => fs.existsSync(p));
    if (adjSrc) {
      try {
        const wbA = XLSX.read(fs.readFileSync(adjSrc), { type: 'array' });
        const shA = wbA.Sheets[wbA.SheetNames[0]];
        const rowsA = XLSX.utils.sheet_to_json(shA, SHEET_OPTS);
        const ser2iso = n => {
          if (typeof n !== 'number' || !isFinite(n)) return null;
          const d = new Date(Math.round((n - 25569) * 86400000));
          return isNaN(d) ? null : d.toISOString().slice(0, 10);
        };
        const normSku = v => {
          if (v === null || v === undefined || v === '') return '';
          let s = String(v).trim();
          if (/^\d+(\.0+)?$/.test(s)) s = String(Math.trunc(parseFloat(s)));
          return s.padStart(5, '0');
        };
        const num = v => { const n = Number(v); return isNaN(n) ? 0 : n; };
        const adjust = [];
        for (let i = 1; i < rowsA.length; i++) {
          const r = rowsA[i];
          if (!r || r[0] === null || r[0] === undefined || r[0] === '') continue;
          const d = ser2iso(typeof r[0] === 'number' ? r[0] : null) || (typeof r[0] === 'string' ? r[0].slice(0, 10) : null);
          if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
          adjust.push({
            date: d,                                    // 补货日期
            rdc: String(r[1] || '').trim(),             // 华中/华南/华北/东北/西北/西南
            sku: normSku(r[2]),
            skuName: String(r[3] || '').trim(),
            category: String(r[4] || '').trim(),        // 供应链品类
            lifecycle: String(r[5] || '').trim(),       // 生命周期
            hainan: String(r[6] || '').trim(),          // 海南花露水标记
            spuMissing: String(r[7] || '').trim(),      // SPU缺失&不补货产品
            planQty: num(r[8]),                         // 应补量（箱）
            adjQty: num(r[9]),                          // 调整后补货量（箱）
            dcStock: num(r[10]),                        // 当时大仓库存（箱）
            adjType: String(r[11] || '').trim(),        // 调整类型：总仓缺货/超大仓10%/补货后超大仓20%/计划员调整/其他
            adjReason: String(r[12] || '').trim()       // 调整原因或判断依据
          });
        }
        const payloadA = { generatedAt: new Date().toISOString(), source: adjSrc, count: adjust.length, adjust };
        fs.writeFileSync(path.join(ROOT, 'adjustments.json'), JSON.stringify(payloadA));
        // v235: 哈希口径统一为「输出 adjustments.json 内容」——此前成功分支哈希源 xlsx、失败分支哈希旧 JSON，
        //   两种口径混用导致 v208（xlsx 未命中）与后续部署间哈希 A→B→A 跳变；且 xlsx 未变而解析逻辑升级时
        //   哈希不变，前端会漏拉新解析结果。统一后与 history.json 等其他非 manifest 常规文件口径一致。
        manifest.files['adjustments.json'] = sha256File(path.join(ROOT, 'adjustments.json'));
        console.log(`   adjustments.json  records=${adjust.length}  ← ${adjSrc}`);
      } catch (e) {
        console.error('   ⚠️ 补货调整记录解析失败，保留旧 adjustments.json：' + e.message);
        const adjJson = path.join(ROOT, 'adjustments.json');
        if (fs.existsSync(adjJson)) manifest.files['adjustments.json'] = sha256File(adjJson);
      }
    } else {
      // 两边都没找到源文件：保留旧 adjustments.json 并按其自身内容纳入 manifest（同 history.json 逻辑），
      // 否则 manifest 里缺了这个文件，前端按 manifest 加载时调整跟踪页会空。
      const adjJson = path.join(ROOT, 'adjustments.json');
      if (fs.existsSync(adjJson)) {
        manifest.files['adjustments.json'] = sha256File(adjJson);
        console.log('   adjustments.json  源文件未找到（更新部署/S盘），保留现有数据');
      } else {
        console.log('   adjustments.json  源文件未找到且无历史产物，跳过（补货调整跟踪页将显示引导）');
      }
    }
  }

  // 纳入孤儿预解析 json（如 data-2026-01.json：仅有 .json 而无对应 .xlsx 源的历史月）。
  // 若不纳入，看板 bootLoad 只按 manifest.files 加载，孤儿历史月数据永不加载，导致趋势图该月空白。
  const orphanJsonRe = /^data-\d{4}-\d{2}\.json$/;
  fs.readdirSync(ROOT).forEach(f => {
    if (!orphanJsonRe.test(f)) return;
    const base = f.replace(/\.json$/, '');
    if (fs.existsSync(path.join(ROOT, base + '.xlsx'))) return; // 有 xlsx 源已在上面正常生成
    manifest.files[f] = sha256File(path.join(ROOT, f));
    console.log('   孤儿预解析 ' + f + ' 已纳入 manifest（无对应 xlsx 源，确保历史月被加载）');
  });

  // history.json 单独纳入 manifest：看板按 manifest 加载预解析文件，若缺 history.json
  // 则 dataStore.history 恒为 null，导致「库存金额趋势/出货成本趋势(2025 vs 2026)」及
  // 「订单满足率历史趋势」等历史图表全部空白。哈希直接取自 history.json 内容本身。
  const historyJson = path.join(ROOT, 'history.json');
  if (fs.existsSync(historyJson)) {
    manifest.files['history.json'] = sha256File(historyJson);
    console.log('   history.json 已纳入 manifest（历史趋势图数据源）');
  } else {
    console.log('   (未找到 history.json，跳过；历史趋势图将空白)');
  }

  fs.writeFileSync(path.join(ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`\n✅ 完成。manifest.json 含 ${Object.keys(manifest.files).length} 个数据文件哈希。`);
  console.log('   网页将优先加载 JSON；哈希未变时直接复用本地缓存，秒开。');
}

main();
