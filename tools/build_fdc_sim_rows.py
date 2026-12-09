# -*- coding: utf-8 -*-
"""
山姆模拟 · 原始周桶行导出器（给 Node harness 的 samsBuild 消费）

【为什么需要】
  用户 2026-11-12：「DP 为什么不包含安全库存？这样无法完全仿真」。
  根因：上一版原型在 Python 里自己写了 req_cover()，只累加 DP 需求覆盖，
  丢掉了线上 samsRopAt() 的统计法/峰值法安全库存、需求倍率 k、异常周剔除、折算周等全部机制。
  → 改为**直接复用线上真实 JS 函数**（samsBuild + samsRopAt），本脚本负责把
    git 每日部署链里「山姆需求」sheet 的原始行（表头 + 12 行）原样交给 samsBuild。

【数据源】git show <sha>:data.xlsx 的「山姆需求」sheet，与 build_fdc_sim_data.py 同一条链。
  只取 W 周桶格式（18 个切片）；M 月度格式没有周级 DP，数据层已用 LOCF 跳过。

【产出】.cache/_fdc_sim/slice_rows.json
  { "<slice date>": { "sha", "sheetName", "rows": [[...], ...] }, ... }
  不进 git / manifest（原型阶段）。
"""
import subprocess, io, os, json, datetime, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, '.cache', '_fdc_sim')
OUT = os.path.join(OUT_DIR, 'slice_rows.json')
SRC = os.path.join(OUT_DIR, 'fdc-sim-data.json')
SHEET = '山姆需求'

# 表头必须与线上 samsBuild 的 findCol 键逐字匹配（rdc-dashboard.html L2991~L3001）
REQUIRED_HEADERS = ['计划仓 Name', '计划仓 Code', '计划指标', '产品 Code', '产品 Name']
# 周桶表头必须能被线上 samsParseWeekHdr 的正则解析（L2907）
WEEK_RX = re.compile(r'^(\d{4})-(\d{2}) W(\d+)(P\d+)? \((\d{4})~(\d{4})\)$')


def norm(v):
    """openpyxl 单元格 → JSON 可序列化；日期/时间转 ISO 字符串，其余原样。"""
    if v is None or isinstance(v, (int, float, str, bool)):
        return v
    if isinstance(v, (datetime.datetime, datetime.date, datetime.time)):
        return v.isoformat()
    return str(v)


def align_rows(rows):
    """2026-12-09：源「山姆需求」表头 63 列（含渠道L1/L2/DP子渠道 6 列），
    数据行这 6 列未导出、整体左移 6 位；前端 samsBuild 按表头名定位列后取
    数据行同索引 → 错位读成数字。这里检测数据行「计划指标」实际列与表头的
    差值，在数据行补齐对应空列，使数据行与表头重新对齐。
    旧格式（数据行本就与表头对齐）不动，行为完全不变。
    """
    if len(rows) < 2:
        return rows
    hdr = rows[0]
    hdr_mi = hdr.index('计划指标') if '计划指标' in hdr else 26
    # 在数据行找 metric 实际所在列
    row_mi = None
    for r in rows[1:]:
        for j, c in enumerate(r):
            if c in ('实际出货_数量', 'DP_共识数量'):
                row_mi = j
                break
        if row_mi is not None:
            break
    if row_mi is None or row_mi == hdr_mi:
        return rows
    shift = hdr_mi - row_mi          # 数据行需右移的列数（本例 +6）
    if shift <= 0 or shift > 12:
        return rows                  # 异常位移不动，交给后续校验报错
    out = [list(hdr)]
    for r in rows[1:]:
        rr = list(r)
        rr[8:8] = [None] * shift     # 渠道维度列在 col8 起，补回让后续列对齐表头
        out.append(rr)
    return out


def main():
    import openpyxl
    os.makedirs(OUT_DIR, exist_ok=True)
    sim = json.load(open(SRC, encoding='utf-8'))
    w_slices = [s for s in sim['slices'] if s['fmt'] == 'W']
    out, checks = {}, []

    for s in w_slices:
        blob = subprocess.check_output(['git', 'show', s['sha'] + ':data.xlsx'], cwd=ROOT)
        wb = openpyxl.load_workbook(io.BytesIO(blob), read_only=True, data_only=True)
        if SHEET not in wb.sheetnames:
            raise SystemExit('%s 缺 %s sheet' % (s['sha'], SHEET))
        rows = [[norm(c) for c in r] for r in wb[SHEET].iter_rows(values_only=True)]
        rows = align_rows(rows)   # 2026-12-09：兼容渠道列折叠导致的表头/数据行错位
        hdr = [str(c).strip() if c is not None else '' for c in rows[0]]
        miss = [k for k in REQUIRED_HEADERS if k not in hdr]
        weeks = [k for k in hdr if WEEK_RX.match(k)]
        bad_week = [k for k in hdr if ' W' in k and '(' in k and not WEEK_RX.match(k)]
        if miss or bad_week or len(weeks) < 20:
            raise SystemExit('切片 %s 表头不合规: 缺=%s 坏周桶=%s 周桶数=%d'
                             % (s['date'], miss, bad_week, len(weeks)))
        # v569：计划指标列在新版「山姆需求」中由第 21 列移到第 27 列，按表头名动态定位。
        metric_idx = hdr.index('计划指标') if '计划指标' in hdr else 20
        metrics = sorted(set(str(r[metric_idx]) for r in rows[1:]
                             if len(r) > metric_idx and r[metric_idx] and r[7]))
        if metrics != ['DP_共识数量', '实际出货_数量']:
            raise SystemExit('切片 %s 计划指标异常: %s' % (s['date'], metrics))
        out[s['date']] = {'sha': s['sha'], 'sheetName': SHEET, 'rows': rows,
                          'weekCount': len(weeks), 'rowCount': len(rows)}
        checks.append((s['date'], s['sha'], len(weeks), len(rows), len(blob)))

    # 2026-11-26 发现：源「山姆需求」sheet 自 11-25 起删掉「山姆-常州FDC」两行，
    # 页面 samsSimRun 硬断言 built[date].whs.length === 6，缺仓会让整个补货模拟页报红字。
    # 数据层兜底：对缺仓快照补两行零需求（元数据照抄最近有该仓的快照，周桶列清零），
    # 只恢复 6 仓结构；ACTIVE 四仓（天津/惠州/嘉兴/武汉）计算不受影响，不改看板代码。
    def whs_of(rows):
        return set(str(r[7]) for r in rows[1:] if len(r) > 7 and r[7])

    ref_whs = set()
    for s in w_slices:
        ref_whs |= whs_of(out[s['date']]['rows'])
    filled = []
    for s in w_slices:
        rows = out[s['date']]['rows']
        missing = sorted(ref_whs - whs_of(rows))
        if not missing:
            continue
        # v569：新版「山姆需求」在指标列后新增 6 列元数据，不能再写死 21+ 全是周桶；
        #   只按表头正则清零真实周桶列，避免把「计划指标」一并清掉导致补仓行被 samsBuild 忽略。
        week_idx = [i for i, k in enumerate(rows[0]) if WEEK_RX.match(str(k or ''))]
        for wh in missing:
            tpl = None
            # v569：模板必须来自同表头格式切片。新版表头比旧版多 6 列，
            #   若拿新版行补旧版切片，计划指标会错位成品牌编码，samsBuild 仍只认出 5 仓。
            same_hdr = tuple(str(x or '').strip() for x in rows[0])
            for s2 in reversed(w_slices):
                cand = out[s2['date']]['rows']
                if tuple(str(x or '').strip() for x in cand[0]) != same_hdr:
                    continue
                hit = [r for r in cand[1:]
                       if len(r) > 7 and str(r[7]) == wh]
                if hit:
                    tpl = hit
                    break
            if not tpl:
                raise SystemExit('切片 %s 缺仓 %s 且全链无模板可补' % (s['date'], wh))
            for row in tpl:
                new = list(row)
                for c in week_idx:
                    if c < len(new):
                        new[c] = 0
                rows.append(new)
            filled.append((s['date'], wh))
    if filled:
        print('缺仓补零行（恢复 6 仓结构）:', filled)

    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
    print('已写出', OUT, os.path.getsize(OUT), '字节 | 切片数', len(out))
    print('校验：表头键 / 周桶正则 / 指标行 / 行数 全部通过')
    for c in checks:
        print('  %s %s 周桶%2d 行%2d blob %d B' % c)
    # 与数据层的 DP 快照引用对拍：每个 daily 的快照日都必须有原始行
    refs = set(x['dpSnapshotDate'] for x in sim['daily'] if x['dpSnapshotDate'])
    lacking = sorted(refs - set(out))
    assert not lacking, '以下 DP 快照日缺原始行: %s' % lacking
    print('对拍：daily 引用的 %d 个 DP 快照日全部有原始行，无缺失' % len(refs))


if __name__ == '__main__':
    main()
