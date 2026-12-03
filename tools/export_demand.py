# -*- coding: utf-8 -*-
"""
export_demand.py —— 从「订单部署」Excel 抽取「分仓需求」sheet → demand.json

用途
----
张宇飞把"分仓计划 / 实际出货"从庞大的库存分析模版挪到了更常更新的"订单部署"文件里。
本工具把这个文件的「分仓需求」sheet 抽成轻量 demand.json，看板启动即 fetch 它。

新表格式（2026-09 起）
----------------------
表头：产品 Code | 产品 Name | 计划仓 Name | 供应链品类 | 生命周期标签 | 计划指标 | 2026-09 | 2026-10 | 2026-11
同一个 SKU×仓有**两行**：
  · 计划指标 = 实际出货_数量  → 只在当月（2026-09）有数（这是"出货量"，已合并 已放行+未放行+大仓直发）
  · 计划指标 = DP_共识数量    → 当月+未来两月都有数（这是"计划/分仓计划"）

输出 demand.json 结构（键与看板现有 planBySkuRdc 完全一致：原始SKU编码 / RDC名 / 月份）
{
  "generatedAt": "2026-09-18 ...",
  "source": "<xlsx 文件名>",
    "plan":        { "09865": { "华北RDC": { "2026-09": 264, "2026-10": ..., "2026-11": ... } }, ... },
    "actualShip":  { "09865": { "华北RDC": { "2026-09": 264 } }, ... },
    "meta":        { "09865": { "name": "美加净...", "cat": "常规品", "life": "成熟期" }, ... }  # 每 SKU 的品名/供应链品类/生命周期（来自 分仓需求 表头列）
}

同时输出 demand-history.json（📌 2026-09-21 新增）
------------------------------------------------
源表「分仓需求」的「实际出货_数量」**本身就是当月累计（MTD）值**，用户每天更新一次。
但它每天覆盖同一个文件 → 日度 MTD 序列会永久丢失。故本脚本每次运行时，
把当日的「按 RDC 汇总的 MTD 实际出货」追加进 demand-history.json（**同日覆盖、跨月保留**），
逐步积累出真正的日度曲线，供分仓计划监控页的「MTD 累计完成率曲线」使用。

{
  "generatedAt": "2026-09-21 10:31:53",
  "note": "...",
  "months": { "2026-09": { "days": { "2026-09-18": {"东北RDC": 330524, ...}, "2026-09-21": {...} } } }
}
⚠️ 曲线数据不能回溯：本机制自 2026-09-21 起生效，此前只有 git 历史里的零星时点
   （已由 tools/backfill_demand_history.py 回填 9/18、9/20、9/21）。9/1~9/17 的 MTD 值无处可寻。

用法
----
  python tools/export_demand.py [<订单部署xlsx路径>] [<输出demand.json路径>]
默认输入：桌面 "9月RDC订单满足汇总.xlsx"
默认输出：脚本所在目录的父目录 demand.json（即项目根目录，与 rdc-dashboard.html 同目录）
"""
import sys, os, json, datetime
import openpyxl

DEFAULT_SRC = r"C:\Users\zhangyufei1\Desktop\9月RDC订单满足汇总.xlsx"
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUT = os.path.join(SCRIPT_DIR, "..", "demand.json")

PLAN_METRIC = "DP_共识数量"      # 计划（分仓计划）
SHIP_METRIC = "实际出货_数量"     # 实际出货（出货量，已合并 已放行+未放行+大仓直发）

HISTORY_FILE = "demand-history.json"   # 每日 MTD 实际出货快照（与 demand.json 同目录）
KA_ONLY_FILE = "ka-only-demand.json"   # v519：按 DP子渠道 拆分的当月 KA/经销商数据（纯KA清单源）

# v519（2026-11-18 用户裁定）：分仓需求新增 D 列「DP子渠道 Name」，取值 经销商 / KA_其他。
#   用途：在「每日补货建议」新增独立卡片展示纯 KA SKU×仓清单（KA 需求>0 且 经销商=0）。
#   🔴 守恒铁律：每个 SKU×仓 的 分仓需求(DP_共识) = KA + 经销商；实际出货同样 = KA出货 + 经销商出货；
#      且两个合计必须与 demand.json 的 plan/actualShip 当月值逐值相等（防拆分抽取错列/漏行）。
KA_CH_DEALER = "经销商"
KA_CH_KA = "KA_其他"
CH_DP_SUB = "DP子渠道 Name"   # v588: 子渠道列名统一常量（主表/归档切片/DP切片共用）

# v593（2026-12-03）：12 月源把 D 列改名为「DP子渠道 Code」，值由 经销商/KA_其他 改成 DP023/DP024。
#   新旧文件逐行对拍确认映射：DP023=经销商 / DP024=KA_其他（计划行 4708/4708 完全一致）。
#   🔴 不兼容会让「子渠道累加」检测失效 → 同一 SKU×仓 两行互相覆盖 → 分仓需求静默丢数。
CH_DP_SUB_ALIASES = ("DP子渠道 Name", "DP子渠道 Code")
CH_CODE_MAP = {"DP023": KA_CH_DEALER, "DP024": KA_CH_KA}


def find_dp_sub_index(labels):
    """在表头列表里找子渠道列（兼容 Name/Code 两种列名），返回 (index, 实际列名) 或 (-1, None)。"""
    for name in CH_DP_SUB_ALIASES:
        if name in labels:
            return labels.index(name), name
    return -1, None


def norm_dp_channel(v):
    """把子渠道值归一为 经销商 / KA_其他（兼容 DP023 / DP024 代码）。"""
    s = str(v).strip() if v is not None else ""
    return CH_CODE_MAP.get(s, s)

# v479（2026-11-11）：源表「分仓需求」曾每天随当月一起给出**上月最终值**
#   （DP_共识数量 + 实际出货_数量 两个指标成对、全 SKU）。旧归档 data-YYYY-MM.json
#   只是当时的快照（实测 5/5 SKU 逐月漂移、10105 整月缺行），不能当权威。
# 🔴 v483（用户 2026-11-12 裁定）：改成「**上月月末最后一版切片**」为准。
#   用户每次给的订单文件「分仓需求」只带 当前月 + 后 2 个月（3 列），不再附带上月列；
#   T-1 权威值改从项目根 data-YYYY-MM.xlsx（月末最后一版切片的归档副本）读取，
#   按「源当月 − 1」自动定位，每月换月时自动前进，无需用户额外动作。
#   ⚠️ 该文件只供构建脚本本地使用，页面不读（页面读 demand.json 的 finalMonths 标记，
#      且 fetch('./demand.json', {cache:'no-cache'}) 每次强拉），故不进 manifest；
#      但需提交 git 以便换机/重建时保留累积历史。
FINAL_FILE = "demand-final.json"


def snapshot_by_rdc(actualShip, months):
    """把 actualShip({sku:{rdc:{month:qty}}}) 折成 {month: {rdc: 合计}}。"""
    agg = {}
    for m in months:
        d = {}
        for rdcs in actualShip.values():
            for r, md in rdcs.items():
                v = md.get(m)
                if v:
                    d[r] = d.get(r, 0.0) + float(v)
        if d:
            agg[m] = d
    return agg


def append_history(out_path, actualShip, months, day=None):
    """把当日 MTD 快照追加进 demand-history.json（同日覆盖、跨月保留）。返回 (路径, 内容)。"""
    hp = os.path.join(os.path.dirname(os.path.abspath(out_path)), HISTORY_FILE)
    hist = {}
    if os.path.exists(hp):
        try:
            with open(hp, encoding="utf-8") as f:
                hist = json.load(f)
        except Exception as e:
            print("   ⚠️ %s 解析失败(%s)，将重建" % (HISTORY_FILE, e))
            hist = {}
    if not isinstance(hist, dict):
        hist = {}
    hist.setdefault("months", {})
    d = (day or datetime.date.today()).isoformat()
    snap = snapshot_by_rdc(actualShip, months)
    for m, byrdc in snap.items():
        days = hist["months"].setdefault(m, {}).setdefault("days", {})
        days[d] = {k: round(v, 2) for k, v in sorted(byrdc.items())}
        hist["months"][m]["days"] = {k: days[k] for k in sorted(days)}
    hist["generatedAt"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    hist["note"] = ("每日 MTD 实际出货快照（源表「分仓需求」的实际出货_数量本身就是当月累计值）"
                    "按 RDC 汇总；同日覆盖、跨月保留。供分仓计划监控页「MTD 累计完成率曲线」使用。")
    with open(hp, "w", encoding="utf-8") as f:
        json.dump(hist, f, ensure_ascii=False, separators=(",", ":"))
    return hp, hist

def norm_sku(s):
    s = str(s).strip()
    return s  # 保留原始编码（含前导0），与 planBySkuRdc 原始键一致

# RDC 别名表：源表「计划仓 Name」出现的新叫法 → 看板 6 大 RDC 标准名。
# 看板全套口径（RDC_FULL / rdcOrder / normalizeRdcName / 各页 RDC 列）只认
# 「东北RDC/华北RDC/华南RDC/华中RDC/西北RDC/西南RDC」六个名；源表一旦换成别的写法，
# 键就会与查询侧对不上 → 该仓的计划不会被更新、实际出货**静默丢失**（不报错）。
# 2026-09-21 实测：订单部署文件「分仓需求」sheet 把「华南RDC」改成了「广东RDC」，
#   两版键集 2328/2328 完全一致、SKU 388/388 完全一致，其余 5 仓一字未变 → 判定为改名，
#   故在此归一化（前端零改动，不改 BUILD_VERSION/DB_VERSION，属数据管道适配）。
# ✅ 2026-09-21 用户裁决：「后续遇到广东RDC请默认为华南RDC」—— 故本别名表是**长期业务口径**，
#    不是临时适配。（同一口径在 batch-pull-calculator skill 里也有：「广东仓=华南仓」。）
#    🔴 不要再把「广东」当作可能新建的第 7 个仓来考虑；真有第 7 仓会由用户显式提出。
#    别名归一化后的标准名全集仍由 tools/verify-demand-merge.cjs 的 A5 门控把关。
RDC_ALIAS = {
    "广东RDC": "华南RDC",
    "广东": "华南RDC",
    "广东仓": "华南RDC",
}
_ALIAS_HIT = {}


def norm_rdc(s):
    s = str(s).strip()
    if s.endswith("仓"):
        s = s[:-1] + "RDC"
    if s in RDC_ALIAS:
        t = RDC_ALIAS[s]
        _ALIAS_HIT[s] = _ALIAS_HIT.get(s, 0) + 1
        return t
    return s

def _src_cur_month(month_cols):
    """从源表月份列结构推「源当月」：文件固定带 当月 + 未来 2 个月，故 max(列) − 2 个月。
    ⚠️ 不能用系统日期：跨月部署（如 12-01 交 11 月工作簿）会把当月 MTD 误判成
       「已完结月最终值」沉淀进权威源。带 T-1 列后 max 仍是未来 2 月，规则不变。
    """
    if not month_cols:
        return datetime.date.today().strftime("%Y-%m")
    y, m = map(int, max(month_cols).split("-"))
    m -= 2
    while m <= 0:
        m += 12
        y -= 1
    return "%04d-%02d" % (y, m)


def _month_qty(obj, ym):
    """从 {sku:{rdc:{month:qty}}} 抽出某月的 {sku:{rdc:qty}}（只留非空数值）。"""
    out = {}
    for sk, rdcs in obj.items():
        for rd, md in rdcs.items():
            v = md.get(ym)
            if v is None or v == "":
                continue
            try:
                fv = float(v)
            except (ValueError, TypeError):
                continue
            out.setdefault(sk, {})[rd] = fv
    return out


def _prev_month(ym):
    """源当月 − 1 个月（跨年安全）。"""
    y, m = map(int, ym.split("-"))
    m -= 1
    if m <= 0:
        m += 12
        y -= 1
    return "%04d-%02d" % (y, m)


def read_month_slice(out_path, ym):
    """读「上月月末最后一版切片」的归档副本 data-YYYY-MM.xlsx 的该月分仓需求。

    v483（用户 2026-11-12 裁定）：用户每天只给 当前月+后2个月 三列，
    T-1 权威值改由这份月末切片承载。该文件是每月换月时从用户月末最后一版
    订单部署工作簿拷进项目根的归档副本（如 data-2026-10.xlsx = 10-30 09:11 版）。
    返回 (plan, actualShip, sourceName, err)；缺文件/缺列/未成对 → err 非空。
    """
    root = os.path.dirname(os.path.abspath(out_path))
    fp = os.path.join(root, "data-%s.xlsx" % ym)
    if not os.path.exists(fp):
        return None, None, None, "归档切片 data-%s.xlsx 不存在" % ym
    try:
        wb = openpyxl.load_workbook(fp, data_only=True, read_only=True)
        if "分仓需求" not in wb.sheetnames:
            wb.close()
            return None, None, None, "归档切片缺「分仓需求」sheet"
        rows = list(wb["分仓需求"].iter_rows(values_only=True))
        wb.close()
    except Exception as e:
        return None, None, None, "归档切片读取失败(%s)" % e
    hdr = [str(h).strip() if h is not None else "" for h in rows[0]]
    need = ("产品 Code", "计划仓 Name", "计划指标", ym)
    if any(c not in hdr for c in need):
        return None, None, None, "归档切片缺列 %s" % [c for c in need if c not in hdr]
    ci, ri, mi, yi = (hdr.index(c) for c in need)
    # v588（2026-12-02）：子渠道累加 —— 与主表读取（L580 _split_mode / L612,L623）口径对齐。
    #   背景：v519（11-18）源表新增「DP子渠道 Name」，同 SKU×仓 有「经销商 / KA_其他」两行，
    #   守恒：分仓需求 = 经销商 + KA_其他。主表按子渠道**累加**，但本函数（v483 写于 11-12，
    #   早于 v519）仍是 `P[sku][rdc] = fv` 覆盖赋值 → 后行的 KA_其他 盖掉经销商。
    #   实测 20882 华南 11月：应为 10849+1005=11854 / 11832+648=12480，实际只剩 1005/648
    #   → 销售进度 64.5% 滞后 → 误判「需重点排查」。此函数专供 T-1 已完结月归档切片，
    #   影响所有历史月的 SKU×仓分母，必须修。无子渠道列的旧归档（<11-18）行为逐字节不变。
    chi, _ch_name = find_dp_sub_index(hdr)   # v593: 兼容「DP子渠道 Name / Code」
    _split_mode = chi >= 0
    _before = sum(_ALIAS_HIT.values())
    P, S = {}, {}
    for r in rows[1:]:
        if r[ci] is None:
            continue
        sk = norm_sku(r[ci])
        rd = norm_rdc(r[ri])
        met = str(r[mi]).strip() if r[mi] is not None else ""
        v = r[yi] if yi < len(r) else None
        if v is None or v == "":
            continue
        try:
            fv = float(v)
        except (ValueError, TypeError):
            continue
        if met == PLAN_METRIC:
            d = P.setdefault(sk, {})
            d[rd] = (d.get(rd, 0.0) + fv) if _split_mode else fv
        elif met == SHIP_METRIC:
            d = S.setdefault(sk, {})
            d[rd] = (d.get(rd, 0.0) + fv) if _split_mode else fv
    _delta = sum(_ALIAS_HIT.values()) - _before
    print("   ↳ 月末切片 %s：RDC 别名归一命中 %d 行；计划 %d 组合 / 出货 %d 组合"
          % (os.path.basename(fp), _delta,
             sum(len(x) for x in P.values()), sum(len(x) for x in S.values())))
    if not P or not S:
        return None, None, None, ("%s 计划/出货未成对（%d/%d 组合）"
                                 % (ym, sum(len(x) for x in P.values()),
                                    sum(len(x) for x in S.values())))
    return P, S, os.path.basename(fp), None


def load_final(out_path):
    """读权威已完结月累积源；不存在/损坏则返回空壳（不抛、不阻断部署）。"""
    fp = os.path.join(os.path.dirname(os.path.abspath(out_path)), FINAL_FILE)
    d = {"months": {}}
    if os.path.exists(fp):
        try:
            with open(fp, encoding="utf-8") as f:
                d = json.load(f)
        except Exception as e:
            print("   ⚠️ %s 解析失败(%s)，按空处理" % (FINAL_FILE, e))
            d = {"months": {}}
    if not isinstance(d, dict) or not isinstance(d.get("months"), dict):
        d = {"months": {}}
    return fp, d


def persist_final_months(fp, final, src_name, plan, actualShip, month_cols, curYM, out_path):
    """把「已完结月最终值」按月沉淀进权威源，返回 (沉淀月份, 拒绝/告警说明)。

    🔴 v483（用户 2026-11-12 裁定）：T-1 权威值 = **上月月末最后一版切片**，
       从项目根 data-YYYY-MM.xlsx 读取（用户每天只给 当前月+后2个月 三列，
       不再在源表里附带上月列）。按「源当月 − 1」自动定位 → 每月换月自动前进。
       优先级：归档切片 > 当前源表自带的 <当月 列（兼容用户偶尔带列的旧格式）。
    🔴 必须 DP 与 实际出货 **成对**：只给 DP 不给出货，会让「出货缺记录被当成 0」
       重新变成假信号（2026-11-11 10105 假命中根因）。不成对的月份拒绝沉淀。
    """
    done, reject = [], []
    t1 = _prev_month(curYM)
    P, S, sl_name, sl_err = read_month_slice(out_path, t1)
    if P and S:
        src_tag = sl_name + "（月末最后一版切片）"
        old = final["months"].get(t1) or {}
        if not (old.get("plan") == P and old.get("actualShip") == S
                and old.get("source") == src_tag):
            final["months"][t1] = {
                "plan": P, "actualShip": S,
                "source": src_tag,
                "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }
            done.append(t1)
    else:
        reject.append("T-1 %s：%s（本次不换月，沿用已有权威月）" % (t1, sl_err))
    # 兼容旧格式：源表自带 < 当月 的列（用户临时带 上月最终值 时仍可沉淀），
    # 但已被归档切片接管的月份不再被源表列反向覆盖。
    for ym in sorted(m for m in month_cols if m < curYM):
        if ym == t1 and P and S:
            continue
        p = _month_qty(plan, ym)
        s = _month_qty(actualShip, ym)
        if not p or not s:
            reject.append("%s(计划%d键/出货%d键，未成对)" % (ym, len(p), len(s)))
            continue
        final["months"][ym] = {
            "plan": p, "actualShip": s,
            "source": src_name,
            "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        }
        done.append(ym)
    final["generatedAt"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    final["note"] = ("权威已完结月累积源：v483 起 T-1 取「上月月末最后一版切片」"
                     "data-YYYY-MM.xlsx（用户每次只给 当前月+后2个月 三列），"
                     "DP_共识数量 + 实际出货_数量 成对才沉淀；按月覆盖、跨月累积。"
                     "生成 demand.json 时优先并入，旧归档快照降为兜底。")
    if done:
        with open(fp, "w", encoding="utf-8") as f:
            json.dump(final, f, ensure_ascii=False, separators=(",", ":"))
    return done, reject


def merge_final_months(plan, actualShip, final):
    """把权威源里所有已完结月写回 plan / actualShip（权威优先）。

    🔴 v483：权威月**先清空再写入**。旧版只覆盖交集，换源后旧权威值里独有的
       SKU×RDC 组合会残留（用户裁定「以月末最后一版切片为准」= 该月必须逐位等于切片）。
    """
    done = []
    for ym in sorted(final.get("months", {})):
        blk = final["months"][ym] or {}
        for obj in (plan, actualShip):
            for sk in list(obj.keys()):
                for rd in list(obj[sk].keys()):
                    obj[sk][rd].pop(ym, None)
        np_ = ns_ = 0
        for sk, rdcs in (blk.get("plan") or {}).items():
            for rd, v in rdcs.items():
                plan.setdefault(sk, {}).setdefault(rd, {})[ym] = float(v)
                np_ += 1
        for sk, rdcs in (blk.get("actualShip") or {}).items():
            for rd, v in rdcs.items():
                actualShip.setdefault(sk, {}).setdefault(rd, {})[ym] = float(v)
                ns_ += 1
        done.append("%s[计划%d键/出货%d键]" % (ym, np_, ns_))
    return done


def merge_archived_months(plan, actualShip, out_path, final_months=None):
    """把归档 data-YYYY-MM.json 里「分仓需求」sheet 的**该月列**补进 plan / actualShip。

    背景（2026-11-04，用户实测截图）：源表「分仓需求」的实际出货_数量是**当月 MTD**，
      用户每天覆盖同一个文件、每月切换时上月值随文件被替换 → demand.json 天生只带当月。
      但归档的 data-YYYY-MM.json 保留了该月工作簿的**完整「分仓需求」sheet**
      （该 sheet 2026-09 才引入，故 2026-01~08 的归档里没有，属真·不可得）。
    不补这段的后果：用户在看板把缺货四象限切到历史月时，销售进度分子取不到实际出货
      → 被静默当成 0 → 显示「完成率 0% / 销售进度落后」→ 归因分析把绝大多数组合误判成
      「D 需重点排查」（10 月 36 条里 28 条被误判）。
    规则：
      · 只取该归档文件**自己那个月**（文件名 YYYY-MM）的列，不碰它带的未来月（那些当月源更新）；
      · 当月源已覆盖的月份**不覆盖**（用户更新的永远优先）；
      · 键归一化与主流程完全一致（norm_sku 保留原始编码、norm_rdc 走 RDC_ALIAS）。
    返回 (补入的 {月份: [计划键数, 出货键数]}, 跳过说明列表)
    """
    import re as _re
    root = os.path.dirname(os.path.abspath(out_path))
    done, skipped = {}, []
    final_months = set(final_months or [])
    if not os.path.isdir(root):
        return done, skipped
    for fn in sorted(os.listdir(root)):
        m = _re.match(r"^data-(\d{4}-\d{2})\.json$", fn)
        if not m:
            continue
        ym = m.group(1)
        # v479: 权威已完结月源里已有该月 → 旧归档快照不再参与（否则会覆盖最终值）。
        #   旧逻辑只看 cur_ship_hit（是否有该月出货）就整月跳过：源只带「上月最终 DP」
        #   而不带出货时会反过来被归档的旧 DP 覆盖 —— 这是必须修掉的反向覆盖。
        if ym in final_months:
            skipped.append("%s(权威源已含)" % ym)
            continue
        try:
            with open(os.path.join(root, fn), "r", encoding="utf-8") as fh:
                arc = json.load(fh)
        except Exception as e:
            skipped.append("%s(读取失败:%s)" % (ym, e))
            continue
        sheets = arc.get("sheets") or {}
        rows = sheets.get("分仓需求")
        if not rows or len(rows) < 2:
            skipped.append("%s(无分仓需求sheet)" % ym)
            continue
        hdr = rows[0] or []
        hi = {}
        for i, h in enumerate(hdr):
            if h is not None:
                hi[str(h).strip()] = i
        if "产品 Code" not in hi or "计划仓 Name" not in hi or "计划指标" not in hi or ym not in hi:
            skipped.append("%s(表头不符/无该月列)" % ym)
            continue
        ci, ri, mi, yi = hi["产品 Code"], hi["计划仓 Name"], hi["计划指标"], hi[ym]
        namei, cati, lifei = hi.get("产品 Name"), hi.get("供应链品类"), hi.get("生命周期标签")
        np_, ns_ = 0, 0
        for r in rows[1:]:
            if not r or r[ci] is None:
                continue
            code = norm_sku(r[ci])
            rdc = norm_rdc(r[ri])
            if not code or not rdc:
                continue
            met = str(r[mi]).strip() if r[mi] is not None else ""
            v = r[yi] if yi < len(r) else None
            if v is None or v == "":
                continue
            try:
                fv = float(v)
            except (ValueError, TypeError):
                continue
            # v479: 归档只补「源与权威源都没给」的月份，绝不覆盖已在位的值
            #   （旧逻辑无条件赋值，源文件自带的上月最终 DP 会被旧快照反向覆盖）。
            if met == PLAN_METRIC:
                _d = plan.setdefault(code, {}).setdefault(rdc, {})
                if ym not in _d:
                    _d[ym] = fv
                    np_ += 1
            elif met == SHIP_METRIC:
                _d = actualShip.setdefault(code, {}).setdefault(rdc, {})
                if ym not in _d:
                    _d[ym] = fv
                    ns_ += 1
        if np_ or ns_:
            done[ym] = [np_, ns_]
        else:
            skipped.append("%s(该月列为空)" % ym)
    return done, skipped


def build_ka_only(src, out, rows, hdr, month_cols, cur_ym, plan, actualShip, meta):
    """v519：按「DP子渠道 Name」拆分当月 KA/经销商，产出纯 KA 清单数据源。

    🔴 守恒校验（用户 2026-11-18 明确要求）：
       · 分仓需求(DP_共识) 当月 = KA + 经销商
       · 实际出货 当月 = KA出货 + 经销商出货
       · 两个合计都必须 == demand.json 的 plan/actualShip 当月值（同一 SKU×仓）
       任何一处不等 → raise，绝不产出静默错误的数据。
    """
    idx = {str(h).strip(): i for i, h in enumerate(hdr) if h is not None}
    ch_key = next((c for c in CH_DP_SUB_ALIASES if c in idx), None)   # v593: Name/Code 双兼容
    if ch_key is None:
        print("   ⚠️ 源表无「DP子渠道 Name / Code」列，跳过 KA 拆分（ka-only-demand.json 不更新）")
        return None
    ci, ri, mi, chi = idx["产品 Code"], idx["计划仓 Name"], idx["计划指标"], idx[ch_key]
    if cur_ym not in idx:
        print("   ⚠️ 源表无当月列 %s，跳过 KA 拆分" % cur_ym)
        return None
    ycol = idx[cur_ym]

    # split[(metric][sku][rdc] = {KA: v, 经销商: v}
    split = {PLAN_METRIC: {}, SHIP_METRIC: {}}
    ch_seen = {}
    for r in rows[1:]:
        if r[ci] is None:
            continue
        code, rdc, metric = norm_sku(r[ci]), norm_rdc(r[ri]), str(r[mi]).strip() if r[mi] is not None else ""
        if not code or not rdc or metric not in split:
            continue
        ch = norm_dp_channel(r[chi])   # v593: DP023→经销商 / DP024→KA_其他
        if ch not in (KA_CH_DEALER, KA_CH_KA):
            continue
        ch_seen[ch] = ch_seen.get(ch, 0) + 1
        v = r[ycol]
        try:
            fv = float(v) if v not in (None, "") else 0.0
        except (ValueError, TypeError):
            fv = 0.0
        d = split[metric].setdefault(code, {}).setdefault(rdc, {KA_CH_DEALER: 0.0, KA_CH_KA: 0.0})
        d[ch] += fv

    # ---- 守恒校验：拆分量 vs demand.json 合并值，逐 SKU×仓 对齐 ----
    errs, checked = [], 0
    for metric, merged in ((PLAN_METRIC, plan), (SHIP_METRIC, actualShip)):
        for sku, rdcs in split[metric].items():
            for rdc, chd in rdcs.items():
                checked += 1
                ka, dealer = chd[KA_CH_KA], chd[KA_CH_DEALER]
                total = ka + dealer
                base = merged.get(sku, {}).get(rdc, {}).get(cur_ym)
                if base is None:
                    # demand.json 该 SKU×仓 当月无键：拆分量必须全 0，否则是漏并
                    if abs(total) > 0.005:
                        errs.append("%s/%s/%s 拆分合计 %.2f 但 demand.json 无当月值" % (metric, sku, rdc, total))
                    continue
                if abs(total - float(base)) > 0.02:
                    errs.append("%s/%s/%s 拆分 KA %.2f + 经销商 %.2f = %.2f ≠ demand.json %.2f"
                                % (metric, sku, rdc, ka, dealer, total, float(base)))
    # 反向：demand.json 有值但拆分表整组缺失
    for metric, merged in ((PLAN_METRIC, plan), (SHIP_METRIC, actualShip)):
        for sku, rdcs in merged.items():
            for rdc, md in rdcs.items():
                if cur_ym not in md:
                    continue
                if sku not in split[metric] or rdc not in split[metric].get(sku, {}):
                    if abs(float(md[cur_ym])) > 0.02:
                        errs.append("%s/%s/%s demand.json 有值 %.2f 但拆分表无该组"
                                    % (metric, sku, rdc, float(md[cur_ym])))
    if errs:
        preview = "；".join(errs[:8])
        raise SystemExit("🔴 KA 拆分守恒校验失败（%d 处）：%s%s"
                         % (len(errs), preview, " …" if len(errs) > 8 else ""))

    # ---- 纯 KA 清单：DP_共识当月 KA>0 且 经销商=0 ----
    ka_only = []
    for sku, rdcs in split[PLAN_METRIC].items():
        for rdc, chd in rdcs.items():
            ka, dealer = chd[KA_CH_KA], chd[KA_CH_DEALER]
            if ka > 0 and dealer == 0:
                shipd = split[SHIP_METRIC].get(sku, {}).get(rdc, {})
                m = meta.get(sku, {})
                ka_only.append({
                    "sku": sku, "name": m.get("name", ""), "rdc": rdc,
                    "ka": round(ka, 2), "dealer": 0,
                    "planTotal": round(ka + dealer, 2),
                    "shipKa": round(shipd.get(KA_CH_KA, 0), 2),
                    "shipDealer": round(shipd.get(KA_CH_DEALER, 0), 2),
                    "shipTotal": round(shipd.get(KA_CH_KA, 0) + shipd.get(KA_CH_DEALER, 0), 2),
                    "cat": m.get("cat", ""), "life": m.get("life", ""),
                })
    ka_only.sort(key=lambda x: (-x["ka"], x["sku"], x["rdc"]))

    obj = {
        "generatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "source": os.path.basename(src),
        "month": cur_ym,
        "channels": [KA_CH_DEALER, KA_CH_KA],
        "channelRows": ch_seen,
        "verification": {
            "groupsChecked": checked,
            "conservationErrors": 0,
            "planTotalEqualToDemandJson": True,
            "shipTotalEqualToDemandJson": True,
        },
        "kaOnly": ka_only,
    }
    fp = os.path.join(os.path.dirname(os.path.abspath(out)), KA_ONLY_FILE)
    with open(fp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    print("✅ 已生成 %s（%d 字节）｜当月 %s ｜ 守恒校验 %d 组全过 ｜ 纯KA SKU×仓 %d 条"
          % (KA_ONLY_FILE, os.path.getsize(fp), cur_ym, checked, len(ka_only)))
    print("   渠道行数: %s ｜ 纯KA合计需求 %.0f 支"
          % (ch_seen, sum(x["ka"] for x in ka_only)))
    return obj


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SRC
    out = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_OUT
    if not os.path.exists(src):
        print("❌ 源文件不存在:", src)
        sys.exit(1)
    wb = openpyxl.load_workbook(src, data_only=True, read_only=True)
    if "分仓需求" not in wb.sheetnames:
        print("❌ 工作簿缺少「分仓需求」sheet，现有:", wb.sheetnames)
        sys.exit(1)
    ws = wb["分仓需求"]
    rows = list(ws.iter_rows(values_only=True))
    if not rows:
        print("❌ 分仓需求 为空")
        sys.exit(1)
    hdr = rows[0]
    idx = {str(h).strip(): i for i, h in enumerate(hdr) if h is not None}
    need = ["产品 Code", "产品 Name", "计划仓 Name", "供应链品类", "生命周期标签", "计划指标"]
    month_cols = [str(h).strip() for h in hdr if h is not None and __import__("re").match(r"^\d{4}-\d{2}$", str(h).strip())]
    for c in need:
        if c not in idx:
            print("❌ 缺列:", c, "表头=", list(idx.keys()))
            sys.exit(1)
    ci, ni, ri, cati, lifei, mi = idx["产品 Code"], idx["产品 Name"], idx["计划仓 Name"], idx["供应链品类"], idx["生命周期标签"], idx["计划指标"]
    mc = {m: idx[m] for m in month_cols}
    # v519：源表新增 D 列「DP子渠道 Name」后，同一 SKU×仓×指标×月 会拆成 经销商/KA 两行。
    #   主表 must 累加合并（=经销商+KA），否则 d[m]=v 覆盖只留最后一行 → 总数凭空少一半。
    _ch_name = next((c for c in CH_DP_SUB_ALIASES if c in idx), None)   # v593: Name/Code 双兼容
    chi = idx.get(_ch_name) if _ch_name else None
    _split_mode = chi is not None
    if _split_mode:
        print("   ✓ 检测到「%s」列 → 分仓需求按 经销商+KA 累加合并（总数据恢复为拆分前口径）" % _ch_name)

    plan = {}
    actualShip = {}
    meta = {}          # sku -> {name, cat, life}（每 SKU 维度，与 DP_共识数量 同维度，整列一致）
    plan_rows = 0
    ship_rows = 0
    for r in rows[1:]:
        if r[ci] is None:
            continue
        code = norm_sku(r[ci])
        rdc = norm_rdc(r[ri])
        metric = str(r[mi]).strip()
        if not code or not rdc:
            continue
        # 每 SKU 捕获一次主数据（品名/供应链品类/生命周期），优先取首个非空行
        if code not in meta:
            meta[code] = {
                "name": str(r[ni]).strip() if r[ni] is not None else "",
                "cat": str(r[cati]).strip() if r[cati] is not None else "",
                "life": str(r[lifei]).strip() if r[lifei] is not None else "",
            }
        if metric == PLAN_METRIC:
            plan_rows += 1
            d = plan.setdefault(code, {}).setdefault(rdc, {})
            for m, col in mc.items():
                v = r[col]
                if v is None or v == "":
                    continue
                try:
                    d[m] = d.get(m, 0.0) + float(v) if _split_mode else float(v)
                except (ValueError, TypeError):
                    pass
        elif metric == SHIP_METRIC:
            ship_rows += 1
            d = actualShip.setdefault(code, {}).setdefault(rdc, {})
            for m, col in mc.items():
                v = r[col]
                if v is None or v == "":
                    continue
                try:
                    d[m] = d.get(m, 0.0) + float(v) if _split_mode else float(v)
                except (ValueError, TypeError):
                    pass

    # 收敛 plan 中"全月为空"的脏条目（actualShip 全空 → 该 SKU×仓回退 3-sum）
    plan = {s: {r: v for r, v in rdcs.items() if v} for s, rdcs in plan.items()}
    plan = {s: v for s, v in plan.items() if v}
    actualShip = {s: {r: v for r, v in rdcs.items() if v} for s, rdcs in actualShip.items()}
    actualShip = {s: v for s, v in actualShip.items() if v}

    # v452: 补历史月（归档 data-YYYY-MM.json 的「分仓需求」sheet）—— 见 merge_archived_months 注释
    #   ⚠️ 必须先把「源文件自带的月份」记下来 —— demand-history.json 的 MTD 快照只能按**当月**记录，
    #   若把补进来的历史月也传进去，会把 9 月/10 月的全月合计写到今天（2026-11-04）这条日度点上，
    #   把曲线污染成「11-04 突然多了 838 万支」。
    _srcShipMonths = sorted({m for rdcs in actualShip.values() for md in rdcs.values() for m in md.keys()})
    # v479: ①沉淀源文件自带的「上月最终值」→ ②把累积的权威已完结月并入 → ③旧归档只兜底剩余月份
    _curYM = _src_cur_month(month_cols)   # 源当月（按列结构推，不依赖系统日期）
    _finalFp, _final = load_final(out)
    _finalDone, _finalReject = persist_final_months(
        _finalFp, _final, os.path.basename(src), plan, actualShip, month_cols, _curYM, out)
    _finalMerged = merge_final_months(plan, actualShip, _final)
    _arc_done, _arc_skip = merge_archived_months(
        plan, actualShip, out, set(_final.get("months", {}).keys()))
    plan = {s: {r: v for r, v in rdcs.items() if v} for s, rdcs in plan.items()}
    plan = {s: v for s, v in plan.items() if v}
    actualShip = {s: {r: v for r, v in rdcs.items() if v} for s, rdcs in actualShip.items()}
    actualShip = {s: v for s, v in actualShip.items() if v}

    shipMonths = sorted({m for rdcs in actualShip.values() for md in rdcs.values() for m in md.keys()})
    allPlanMonths = sorted({m for rdcs in plan.values() for md in rdcs.values() for m in md.keys()})

    out_obj = {
        "generatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "source": os.path.basename(src),
        "planMonths": month_cols,
        "allPlanMonths": allPlanMonths,
        "shipMonths": shipMonths,
        # v479: 哪些已完结月是「权威最终值」（来自 demand-final.json 累积），
        #   页面「销售节奏偏差」判据只接受 finalMonths 里的月份，避免用旧归档快照出假信号。
        "finalMonths": sorted(_final.get("months", {}).keys()),
        "plan": plan,
        "actualShip": actualShip,
        "meta": meta,
    }
    out_dir = os.path.dirname(os.path.abspath(out))
    if not os.path.exists(out_dir):
        os.makedirs(out_dir)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(out_obj, f, ensure_ascii=False, separators=(",", ":"))
    sz = os.path.getsize(out)
    print("✅ 已生成 demand.json（%d 字节）" % sz)
    print("   计划(DC共识): %d SKU / %d SKU×仓 × 月份%s" % (len(plan), sum(len(v) for v in plan.values()), month_cols))
    print("   实际出货:     %d SKU / %d SKU×仓 × 月份%s" % (len(actualShip), sum(len(v) for v in actualShip.values()), out_obj["shipMonths"]))
    print("   ↳ v483 源当月=%s ｜ T-1=%s ｜ 权威已完结月=%s"
          % (_curYM, _prev_month(_curYM),
             ", ".join(sorted(_final.get("months", {}).keys())) or "无"))
    if _finalDone or _finalMerged:
        print("   ↳ v483 权威已完结月：本次沉淀[%s] ｜ 并入 %s"
              % (", ".join(_finalDone) or "无（切片内容未变）", ", ".join(_finalMerged) or "无"))
    if _finalReject:
        print("   ⚠️ v483 沉淀告警：%s" % ", ".join(_finalReject))
    if _arc_done:
        print("   ↳ v452 补入历史月（归档分仓需求，仅兜底）：%s"
              % ", ".join("%s[计划%d键/出货%d键]" % (k, v[0], v[1]) for k, v in sorted(_arc_done.items())))
    if _arc_skip:
        print("   ↳ 历史月跳过：%s" % ", ".join(_arc_skip))
    # 输出各 RDC 的键数与合计，便于一眼发现「某仓整列消失」（键对不上时的典型症状）
    for label, obj in (("计划", plan), ("实际出货", actualShip)):
        agg = {}
        for rdcs in obj.values():
            for r, md in rdcs.items():
                a = agg.setdefault(r, [0, 0.0])
                a[0] += 1
                a[1] += sum(md.values())
        print("   [%s] %s" % (label, ", ".join("%s:%d键/%.0f" % (k, v[0], v[1]) for k, v in sorted(agg.items()))))
    if _ALIAS_HIT:
        print("   ⚠️ RDC 别名归一化命中: %s → %s（共 %d 行）"
              % (dict(_ALIAS_HIT), " / ".join(sorted(set(RDC_ALIAS.values()))), sum(_ALIAS_HIT.values())))
        print("      ↑ 源表「计划仓 Name」用了新叫法，已按 RDC_ALIAS 映射到看板标准名（广东RDC=华南RDC 已确认为业务口径）。")
    else:
        print("   ✓ RDC 名全部为看板标准名（无别名命中）")
    # 自守卫：归一化之后仍出现未登记的 RDC 名 = 该仓数据在页面上永远查不到 → 必须大声报错
    STD_RDC = ("东北RDC", "华北RDC", "华南RDC", "华中RDC", "西北RDC", "西南RDC")
    stray = sorted({r for obj in (plan, actualShip) for rdcs in obj.values() for r in rdcs} - set(STD_RDC))
    missing = [r for r in STD_RDC if r not in {r for obj in (plan, actualShip) for rdcs in obj.values() for r in rdcs}]
    if stray or missing:
        print("   🔴 未登记的 RDC 名: %s ；缺失的标准 RDC: %s" % (stray or "无", missing or "无"))
        print("      ↑ 键与看板口径对不上 → 该仓计划/实际出货不会被更新（且不报错）。"
              "请确认是「改名」还是「新建仓」：改名 → 加进 RDC_ALIAS；新建仓 → 需改前端 RDC_FULL。")
    else:
        print("   ✓ 6 大标准 RDC 齐全，无未登记名")

    # ===== 每日 MTD 快照（demand-history.json）=====
    #   「实际出货」本身是当月累计值，源文件每天覆盖 → 不主动留痕就永远画不出日度曲线。
    #   v452: 只传**源文件自带**的月份（_srcShipMonths），不能传补进来的历史月，否则污染日度曲线。
    #   🔴 v479 补漏（2026-11-11 真实 T-1 文件到位后实测）：源表新增「上月最终值」列后，
    #      _srcShipMonths 会连带含已完结月（如 2026-10）。但 append_history 记的是
    #      「今天这一天的 MTD 累计值」，上月全月最终值并不是当日 MTD —— 原样传进去会在
    #      10 月曲线末尾凭空多出 2026-11-11 这个跨月孤立日度点（实测 16→17 天、
    #      末日从 10-30 漂到 11-11）。已完结月由 demand-final.json 承载，不进日度曲线。
    #      ⇒ 只记源当月及以后的月份（同日覆盖语义不变）。
    _histMonths = [m for m in _srcShipMonths if m >= _curYM]
    hp, hist = append_history(out, actualShip, _histMonths)
    _d = datetime.date.today().isoformat()
    _pts = ", ".join("%s:%d天" % (m, len(v.get("days", {}))) for m, v in sorted(hist["months"].items()))
    print("✅ 已更新 %s（快照日 %s；累计数据点 %s）" % (HISTORY_FILE, _d, _pts))
    for m, v in sorted(hist["months"].items()):
        _last = sorted(v.get("days", {}))
        if _last:
            _row = v["days"][_last[-1]]
            print("   [%s] 最新 %s 合计 %.0f 支 ｜ %s" % (
                m, _last[-1], sum(_row.values()),
                ", ".join("%s=%.0f" % (k, x) for k, x in sorted(_row.items()))))

    # ===== v519：KA 拆分 + 纯 KA 清单（守恒校验不通过会 raise，不产出错误数据）=====
    build_ka_only(src, out, rows, hdr, month_cols, _curYM, plan, actualShip, meta)

if __name__ == "__main__":
    main()
