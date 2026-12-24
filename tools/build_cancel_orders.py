# -*- coding: utf-8 -*-
"""
构建「订单删除分析」数据包：cancel-orders.json
--------------------------------------------------------------------
数据源
  A. 删单源表：C:/Users/zhangyufei1/Desktop/26年删单记录.XLSX（Sheet1，2026 全年，35 列，24,569 行）
     · 月份 = 「拒绝原因标记日期」(AI)，为空回退「创建日期」(A)
     · RDC  = 「装运条件」(AG)：20东北/50华南/60西北/70华中/80西南/90华北
     · 未清量 = 「未清数量.1」(W, 基本单位=支)；箱数 = 未清支数 ÷ 箱规（data.json boxSpecMap）
       ⚠ 销售单位列(Q~S)在「销售单位=EA」的行里就是支数不是箱，所以统一走 W÷箱规
  B. 补货明细：replenish-detail.json（11~12 月，adjBox>0 才算实补）
  C. 订单明细：data-2026-11.json / data.json → 当月「首日缺货量>0」组合（判法B）+ 删单后 14 天回补

输出结构
{
  "generatedAt": "...",
  "meta": { "months":[...], "brands":[...], "rdcs":[...], "reasons":[...],
            "skus":[{"code","name","brand","boxSpec"}...] },
  "rows":  [[mi, bi, si, rdi, rei, wPcs, box], ...],          # 全年逐笔删单
  "causal": { "months":["2026-11","2026-12"],
              "summary": {"2026-11":{"repCombos":673}, ...},
              "rows":[{ k,sku,rdc,month,repN,repBox,repPcs,firstDate,firstCd,firstOs,
                        postN,postPcs,postBox,ratio,lowA,lowB,rebackN,rebackHit,
                        rep:[[date,adjBox,openStock,coverDays,openOrder],...],
                        del:[[date,wPcs,box,rei],...] }] } }
"""
import json, openpyxl, datetime, collections, os
from datetime import date, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = r'C:/Users/zhangyufei1/Desktop/26年删单记录.XLSX'
OUT = os.path.join(ROOT, 'cancel-orders.json')

RDC_MAP = {'20': '东北RDC', '50': '华南RDC', '60': '西北RDC', '70': '华中RDC', '80': '西南RDC', '90': '华北RDC'}
RDC_ORDER = ['东北RDC', '华中RDC', '华北RDC', '华南RDC', '西北RDC', '西南RDC']
MONTHS = ['%d-%02d' % (2026, m) for m in range(1, 13)]
REBACK_DAYS = 14

def norm_rdc(s):
    s = str(s or '').strip()
    if s in ('广东RDC', '广东仓', '广东'):
        return '华南RDC'
    return s

def as_date(v):
    if isinstance(v, datetime.datetime):
        return v.date()
    if isinstance(v, date):
        return v
    if isinstance(v, (int, float)):
        try:
            return (datetime.datetime(1899, 12, 30) + datetime.timedelta(days=float(v))).date()
        except Exception:
            return None
    return None

# ---------------- 1) 读删单源表 ----------------
wb = openpyxl.load_workbook(SRC, read_only=True, data_only=True)
sh = wb[wb.sheetnames[0]]
it = sh.iter_rows(values_only=True)
hdr = [str(h or '').strip() for h in next(it)]

def cidx(name, nth=0):
    n = -1
    for i, h in enumerate(hdr):
        if h == name:
            n += 1
            if n == nth:
                return i
    raise KeyError('列未找到: %s#%d' % (name, nth))

IAI = cidx('拒绝原因标记日期')
IA = cidx('创建日期')
ISKU = cidx('物料')
INAME = cidx('物料描述')
IBRAND = cidx('产品组描述')
IRDC = cidx('装运条件')
IREASON = cidx('拒绝原因')
IW = cidx('未清数量', 1)

data_json = json.load(open(os.path.join(ROOT, 'data.json'), encoding='utf-8'))
BOXSPEC = data_json.get('boxSpecMap') or {}

raw = [r for r in it if any(v is not None for v in r)]

brand_set, sku_info = [], {}
rdc_set, reason_set = [], []
for r in raw:
    sku = str(r[ISKU] or '').strip()
    brand = str(r[IBRAND] or '').strip()
    rdc = RDC_MAP.get(str(r[IRDC] or '').strip(), '')
    reason = str(r[IREASON] or '').strip()
    if brand and brand not in brand_set:
        brand_set.append(brand)
    if rdc and rdc not in rdc_set:
        rdc_set.append(rdc)
    if reason and reason not in reason_set:
        reason_set.append(reason)
    if sku and sku not in sku_info:
        sku_info[sku] = {'code': sku, 'name': str(r[INAME] or '').strip(), 'brand': brand,
                         'boxSpec': BOXSPEC.get(sku) or None}

brand_set.sort(key=lambda b: -sum(1 for r in raw if str(r[IBRAND] or '').strip() == b))
rdc_set.sort(key=lambda x: RDC_ORDER.index(x) if x in RDC_ORDER else 99)
reason_set.sort()

rows_out = []
no_month = 0
box_missing = 0
for r in raw:
    d = as_date(r[IAI]) or as_date(r[IA])
    if not d:
        no_month += 1
        continue
    mi = d.year * 12 + d.month - 1
    m = '%d-%02d' % (d.year, d.month)
    if m not in MONTHS:
        # 非 2026 年（源表应为纯 2026，出现则单列统计）
        pass
    sku = str(r[ISKU] or '').strip()
    brand = str(r[IBRAND] or '').strip()
    rdc = RDC_MAP.get(str(r[IRDC] or '').strip(), '')
    reason = str(r[IREASON] or '').strip()
    try:
        w = float(r[IW] or 0)
    except Exception:
        w = 0.0
    bs = BOXSPEC.get(sku) or 0
    if bs > 0:
        box = round(w / bs, 2)
    else:
        box = None
        box_missing += 1
    rows_out.append([MONTHS.index(m), brand_set.index(brand), sku, rdc_set.index(rdc), reason_set.index(reason), round(w, 2), box])

# SKU 索引（在 rows 之后统一编号，行里先存 sku 字符串 → 再转 si）
sku_codes = sorted({r[2] for r in rows_out})
sku_idx = {c: i for i, c in enumerate(sku_codes)}
for r in rows_out:
    r[2] = sku_idx[r[2]]

meta = {
    'generatedAt': datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
    'source': '26年删单记录.XLSX（2026年，Sheet1）',
    'months': MONTHS,
    'brands': brand_set,
    'rdcs': rdc_set,
    'reasons': reason_set,
    'skus': [sku_info[c] for c in sku_codes],
    'notes': {
        'monthBasis': '拒绝原因标记日期(AI)，为空回退创建日期(A)',
        'unit': '未清支数取 W 列（基本单位）；箱数 = 未清支数 ÷ 箱规，缺箱规的行 box=null（%d 行）' % box_missing,
        'rdcMap': '装运条件 AG：' + ' / '.join('%s=%s' % (k, v) for k, v in RDC_MAP.items()),
    },
}

# ---------------- 2) 因果归因（11~12 月） ----------------
repl = json.load(open(os.path.join(ROOT, 'replenish-detail.json'), encoding='utf-8'))
repl_rows = repl.get('rows') or []
CAUSAL_MONTHS = ['2026-11', '2026-12']

# 2.1 补货：按 sku|rdc 归集（只认 adjBox>0 的实补）
rep_by_key = collections.defaultdict(list)
for r in repl_rows:
    if (r.get('adjBox') or 0) <= 0:
        continue
    k = '%s|%s' % (str(r['sku']).strip(), norm_rdc(r['rdc']))
    rep_by_key[k].append(r)

# 2.2 订单明细：首日缺货组合（判法B）+ 订单事件（回补率）
short_keys = collections.defaultdict(set)      # month -> {sku|rdc}
order_events = collections.defaultdict(list)   # sku|rdc -> [(date, qty)]
for f in ('data-2026-11.json', 'data.json'):
    p = os.path.join(ROOT, f)
    if not os.path.exists(p):
        continue
    j = json.load(open(p, encoding='utf-8'))
    s = (j.get('sheets') or {}).get('订单明细') or []
    if len(s) < 2:
        continue
    h = s[0]
    iD, iS, iR, iQ, iQty = h.index('SAP放行日期'), h.index('SKU编码'), h.index('仓库名称'), h.index('首日缺货量'), h.index('订单支数')
    for r in s[1:]:
        if not r:
            continue
        d = as_date(r[iD])
        if not d:
            continue
        m = d.strftime('%Y-%m')
        if m not in CAUSAL_MONTHS:
            continue
        k = '%s|%s' % (str(r[iS]).strip(), norm_rdc(r[iR]))
        try:
            q = float(r[iQ] or 0)
        except Exception:
            q = 0.0
        if q > 0 and d.weekday() < 5:   # 缺货口径：排除双休日放行
            short_keys[m].add(k)
        try:
            qty = float(r[iQty] or 0)
        except Exception:
            qty = 0.0
        if qty > 0:
            order_events[k].append((d, qty))

# 2.3 删单事件（含日期），按 sku|rdc 归集（源表需再扫一次以取日期）
del_by_key = collections.defaultdict(list)     # sku|rdc -> list of (date, month, wPcs, box, reasonIdx)
for r in raw:
    d = as_date(r[IAI]) or as_date(r[IA])
    if not d:
        continue
    m = '%d-%02d' % (d.year, d.month)
    if m not in CAUSAL_MONTHS:
        continue
    sku = str(r[ISKU] or '').strip()
    rdc = RDC_MAP.get(str(r[IRDC] or '').strip(), '')
    if not rdc:
        continue
    try:
        w = float(r[IW] or 0)
    except Exception:
        w = 0.0
    bs = BOXSPEC.get(sku) or 0
    box = round(w / bs, 2) if bs > 0 else None
    reason = str(r[IREASON] or '').strip()
    del_by_key['%s|%s' % (sku, rdc)].append((d, m, w, box, reason_set.index(reason) if reason in reason_set else 0))

causal_rows = []
summary = {}
for m in CAUSAL_MONTHS:
    rep_combos = 0
    for k, arr in rep_by_key.items():
        mx = [r for r in arr if str(r.get('date') or '')[:7] == m]
        if not mx:
            continue
        rep_combos += 1
        sku, rdc = k.split('|', 1)
        mx.sort(key=lambda x: str(x['date']))
        first = mx[0]
        bs = first.get('boxSpec') or BOXSPEC.get(sku) or 0
        rep_box = sum(float(r.get('adjBox') or 0) for r in mx)
        rep_pcs = sum(float(r.get('adjBox') or 0) * (r.get('boxSpec') or bs or 0) for r in mx)
        first_d = str(first.get('date'))[:10]
        first_cd = first.get('coverDays')
        first_os = first.get('openStock')
        lowA = ((first_cd is not None and float(first_cd) < 7) or (float(first_os or 0) <= 0))
        lowB = k in short_keys.get(m, set())
        dels = [x for x in del_by_key.get(k, []) if x[1] == m]
        dels.sort(key=lambda x: x[0])
        post = [x for x in dels if x[0].strftime('%Y-%m-%d') >= first_d]
        post_pcs = sum(x[2] for x in post)
        post_box = sum((x[3] or 0) for x in post)
        ratio = round(post_pcs / rep_pcs, 4) if rep_pcs > 0 else None
        if post_pcs <= 0:
            continue   # 只落「补货后有删单」的组合（无删单的前端按 miss 处理）
        # 回补：删单后 14 天内该 sku|rdc 有新订单（放行日期在 (d, d+14]）
        ev = order_events.get(k, [])
        hit = 0
        for x in post:
            d0 = x[0]
            d1 = d0 + timedelta(days=REBACK_DAYS)
            if any(d0 < od <= d1 for od, _q in ev):
                hit += 1
        causal_rows.append({
            'k': k, 'sku': sku, 'rdc': rdc, 'month': m,
            'repN': len(mx), 'repBox': round(rep_box, 2), 'repPcs': round(rep_pcs, 2),
            'firstDate': first_d, 'firstCd': first_cd, 'firstOs': first_os,
            'postN': len(post), 'postPcs': round(post_pcs, 2), 'postBox': round(post_box, 2),
            'ratio': ratio, 'lowA': bool(lowA), 'lowB': bool(lowB),
            'rebackN': len(post), 'rebackHit': hit,
            'rep': [[str(r['date'])[:10], round(float(r.get('adjBox') or 0), 2),
                     r.get('openStock'), r.get('coverDays'), r.get('openOrder')] for r in mx],
            'del': [[x[0].strftime('%Y-%m-%d'), round(x[2], 2), x[3], x[4]] for x in dels],
        })
    summary[m] = {'repCombos': rep_combos,
                  'postCombos': sum(1 for c in causal_rows if c['month'] == m)}

out = {'generatedAt': meta['generatedAt'], 'meta': meta, 'rows': rows_out,
       'causal': {'months': CAUSAL_MONTHS, 'summary': summary, 'rows': causal_rows,
                  'rebackDays': REBACK_DAYS,
                  'thresholds': [0.2, 0.3, 0.5]}}
with open(OUT, 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, separators=(',', ':'))

sz = os.path.getsize(OUT)
print('写出', OUT, '%.2f MB' % (sz / 1024 / 1024))
print('删单总行数', len(rows_out), '| 无月份跳过', no_month, '| 缺箱规', box_missing)
print('品牌', len(brand_set), '| RDC', rdc_set, '| 原因', reason_set, '| SKU', len(sku_codes))
print('因果', summary)
for m in CAUSAL_MONTHS:
    rs = [c for c in causal_rows if c['month'] == m]
    for th in (0.2, 0.3, 0.5):
        hit = [c for c in rs if c['ratio'] is not None and c['ratio'] >= th]
        high = [c for c in hit if not c['lowA'] and not c['lowB']]
        mid = [c for c in hit if c['lowA'] or c['lowB']]
        print('  %s 阈值%d%%: 命中%d | 高疑似%d | 待核实%d' % (m, th * 100, len(hit), len(high), len(mid)))
