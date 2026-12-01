# -*- coding: utf-8 -*-
"""
山姆前置仓「实际在库 + 在途」数据构建器（v513，2026-11-18 用户裁定）

【用户口径】
  1. 天津：原给定 2026-10-18 期初库存 = 16,876 箱（2026-11-18 16:29 用户修正，此前误用 27,840）。
     v570（2026-11-27）：用户给出「现在（图末 2026-11-26）实际在库 13,572 箱」，据此按既有出货/转储事件倒推修正整条历史水位；期初改为倒推值，原给定值保留在说明里。
  2. 其他仓：不给单独期初 ——「首次转储量在运输周期后就可以认为是期初库存」。
     落地：该仓第一笔转储的「到仓日」= 创建日期 + 运输时效，当天期初在库 = 第一笔转储量；
     到仓日之前无库存数据，图上留白（不画 0，避免假装知道）。
  3. 运输时效按用户 2026-11-18 裁定：表里「1+4」的 1 是下单当日（T），不额外加；
     到仓日 = 创建日期 + 提货运输天数。天津 4 / 惠州 4 / 嘉兴 2 / 武汉 4 / 成都 5 天。
     ⚠ 与页面模拟公式 SAMS_LEAD（1+4=5 天）差 1 天：那个是 ROP 计算用的「下单→到仓」口径，
     本文件是真实转储到仓回放，按用户明确裁定的 T+4。
  4. 转储量取 V 列「发货过账数量」（武汉首车 V=5568、T=0，即 11/18 发出、11/22 到仓）。
  5. 逐日实际出货取 sams-sim-data.json 的 daily[].ship（同源切片差分，末日 2026-11-17）；
     出货已知的末日之后 ship 记 null，只推进在途/到仓，不假造出货。
  6. Sheet2 的 SMWH→山姆惠州 与 SMHZ 重复，是源表笔误；只在读取层改为 SMWH→武汉，不改源文件。
  7. v571（2026-12-01 用户裁定）：转储源改为「桌面历史文件 + 订单部署文件新增 sheet」双源合并。
     用户 12-01 把「山姆转储」sheet 并入《11月RDC订单满足汇总.xlsx》，要求后续订单部署一并更新。
     历史 21 笔（10/19~11/23）仍在桌面《山姆转储.XLSX》，新 sheet 当前 3 笔（11/30）为增量；
     两源按 (日期,库位,数量) 去重合并，**不能只换源**（会丢历史）。本脚本已加入 refresh_sams_sim_bundle.py
     作为第 4 步，每次订单部署自动重建。

【产出】sams-actual-stock.json（静态文件，不进 manifest，靠 ?t= 破缓存）
"""
import os
import sys
import json
import datetime
import collections

import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# v571：历史源（桌面独立文件）+ 增量源（订单部署文件新 sheet），双源合并
SRC_OLD = r"C:/Users/zhangyufei1/Desktop/山姆转储.XLSX"
SHEET_OLD = 'Sheet1'
SRC_NEW = os.path.join(ROOT, 'data.xlsx')
SHEET_NEW = '山姆转储'
SRC_SIM = os.path.join(ROOT, 'sams-sim-data.json')
OUT = os.path.join(ROOT, 'sams-actual-stock.json')

SKU = '69001'
START = '2026-10-18'
LEAD = {'天津': 4, '惠州': 4, '嘉兴': 2, '武汉': 4, '成都': 5, '常州': 0}   # v514：用户裁定取「提货运输」天数（1+4→4），T 当日不额外加
TJ_OPENING = 16876                      # 天津原给定 2026-10-18 期初库存（用户 2026-11-18 16:29 修正）
# v570：用户给定图末 2026-11-26 实际在库 13,572 箱 → 倒推修正天津历史水位/期初。
TJ_CURRENT_DATE = '2026-11-26'
TJ_CURRENT_ONHAND = 13572
# v518（用户 2026-11-18 17:02 裁定）：出货日期重排 —— 惠州 10-22 的 5,916 箱改计入 10-23。
#   只挪日期、总量不变（不是追加）。用 (仓, 原日, 目标日, 数量) 表留痕，便于追溯/复核。
SHIP_MOVE = [('惠州', '2026-10-22', '2026-10-23', 5916)]
# 读取层修正：Sheet2 把 SMWH 写成山姆惠州（与 SMHZ 撞仓），按用户裁定改为武汉
WH_MAP = {'SMTJ': '天津', 'SMHZ': '惠州', 'SMJX': '嘉兴',
          'SMWH': '武汉', 'SMCD': '成都', 'SMCZ': '常州'}
DAY = datetime.timedelta(days=1)


def d(s):
    return datetime.date.fromisoformat(s)


def iso(dt):
    return dt.isoformat()


def norm_date(v):
    if isinstance(v, datetime.datetime):
        return v.date().isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    return str(v).strip()[:10].replace('/', '-')


def num(v):
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def read_transfers(path, sheet):
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    if sheet not in wb.sheetnames:
        raise SystemExit('转储文件 %s 缺 sheet「%s」（现有 %s）' % (path, sheet, wb.sheetnames))
    rows = list(wb[sheet].iter_rows(values_only=True))
    hdr = [str(x or '').strip() for x in rows[0]]
    i_date, i_wh = 1, 3
    i_in, i_post = 19, 21
    assert '创建日期' in hdr and '收货库位' in hdr, '表头不符合预期: %s' % hdr[:5]
    assert '入库数量' in hdr and '发货过账数量' in hdr, '缺入库/发货过账列: %s' % hdr
    i_date = hdr.index('创建日期')
    i_wh = hdr.index('收货库位')
    i_in = hdr.index('入库数量')
    i_post = hdr.index('发货过账数量')
    i_po = hdr.index('采购凭证') if '采购凭证' in hdr else None
    out, bad = [], []
    for r in rows[1:]:
        code = str(r[i_wh] or '').strip()
        dt = norm_date(r[i_date])
        if not code or not dt or dt < START:
            continue
        w = WH_MAP.get(code)
        if not w:
            bad.append((code, dt))
            continue
        qty = num(r[i_post])
        if qty <= 0:
            continue
        out.append({
            'date': dt,
            'wh': w,
            'code': code,
            'qty': qty,
            'receipt': num(r[i_in]),
            'po': str(r[i_po] or '') if i_po is not None else '',
            'arrivalDate': iso(d(dt) + datetime.timedelta(days=LEAD[w])),
        })
    if bad:
        print('⚠ 未识别库位（已跳过）:', bad)
    out.sort(key=lambda x: (x['date'], x['wh']))
    return out


def load_transfers():
    """v571：历史文件 + 订单部署文件「山姆转储」sheet 双源合并，按 (日期,库位,数量) 去重。"""
    old = read_transfers(SRC_OLD, SHEET_OLD)
    new = read_transfers(SRC_NEW, SHEET_NEW)
    print('转储双源：历史 %s %d 笔 / 增量 %s「%s」%d 笔' %
          (os.path.basename(SRC_OLD), len(old), os.path.basename(SRC_NEW), SHEET_NEW, len(new)))
    seen, merged = set(), []
    for t in old + new:
        k = (t['date'], t['code'], t['qty'])
        if k in seen:
            print('  跳过重复转储：%s %s %s箱' % k)
            continue
        seen.add(k)
        merged.append(t)
    merged.sort(key=lambda x: (x['date'], x['wh']))
    print('  合并后 %d 笔 / %s 箱' % (len(merged), format(sum(t['qty'] for t in merged), ',.0f')))
    return merged


def build():
    transfers = load_transfers()
    sim = json.load(open(SRC_SIM, encoding='utf-8'))
    daily_src = sim['daily']
    ship_last = daily_src[-1]['date']
    ship_known = {x['date']: True for x in daily_src}
    ship_by_wh = {x['date']: {w: num(x['ship'].get(w)) for w in LEAD} for x in daily_src}

    # v518：应用出货日期重排（只挪日期、总量不变）
    for w, fd, td, q in SHIP_MOVE:
        got = ship_by_wh.get(fd, {}).get(w, 0)
        assert abs(got - q) < 0.01, '出货重排源不符：%s %s 期望 %s 实得 %s' % (w, fd, q, got)
        ship_by_wh[fd][w] = 0
        ship_by_wh.setdefault(td, {}).setdefault(w, 0)
        ship_by_wh[td][w] += q
        print('出货重排：%s %s 的 %s 箱 → %s' % (w, fd, q, td))

    prefer = ['天津', '惠州', '嘉兴', '武汉', '成都', '常州']
    present = set([t['wh'] for t in transfers] + sim['activeWarehouses'])
    active = [w for w in prefer if w in present] + sorted(present - set(prefer))
    end = max([ship_last] + [t['arrivalDate'] for t in transfers])
    dates = []
    cur = d(START)
    while cur <= d(end):
        dates.append(iso(cur))
        cur += DAY

    # 按仓聚合：转储发出量 / 到仓量
    send, arrive = {}, {}
    for t in transfers:
        send.setdefault((t['wh'], t['date']), 0.0)
        send[(t['wh'], t['date'])] += t['qty']
        arrive.setdefault((t['wh'], t['arrivalDate']), 0.0)
        arrive[(t['wh'], t['arrivalDate'])] += t['qty']

    # v570/v571：按「用户给定实际在库的那一天」倒推天津期初。出货/到货事件不变，水位整体平移。
    #   v571 修：锚点固定在 TJ_CURRENT_DATE，不再用 dates[-1]——合并新转储后时间轴会延长到
    #   12 月，若仍用末日倒推会把 11/26 之后的事件也算进去，天津整条水位被错误抬升。
    if TJ_CURRENT_DATE not in dates:
        raise SystemExit('倒推锚点日期不在时间轴内：%s（轴 %s ~ %s）' %
                         (TJ_CURRENT_DATE, dates[0], dates[-1]))
    anchor_dates = [dt for dt in dates if dt <= TJ_CURRENT_DATE]
    tj_ship_sum = sum(num(ship_by_wh.get(dt, {}).get('天津')) for dt in anchor_dates)
    tj_arr_sum = sum(q for (w, dt), q in arrive.items()
                     if w == '天津' and START < dt <= TJ_CURRENT_DATE)
    tj_base_end = TJ_OPENING - tj_ship_sum + tj_arr_sum
    tj_opening = TJ_OPENING + (TJ_CURRENT_ONHAND - tj_base_end)
    print('天津倒推：原期初 %s → 修正期初 %s（原口径末在库 %s → 实际 %s）'
          % (TJ_OPENING, tj_opening, tj_base_end, TJ_CURRENT_ONHAND))

    per = {}
    notes = {}
    for w in active:
        wh_trans = [t for t in transfers if t['wh'] == w]
        first_arr = min((t['arrivalDate'] for t in wh_trans), default=None)
        opening_date = START if w == '天津' else first_arr
        opening_qty = tj_opening if w == '天津' else (
            sum(t['qty'] for t in wh_trans if t['arrivalDate'] == first_arr) if first_arr else None)

        rows, on_hand = [], None
        for dt in dates:
            ar = arrive.get((w, dt), 0.0)
            sd = send.get((w, dt), 0.0)
            transit = sum(q for (ww, s), q in send.items()
                          if ww == w and s <= dt < iso(d(s) + datetime.timedelta(days=LEAD[w])))
            ship = ship_by_wh.get(dt, {}).get(w) if ship_known.get(dt) else None

            if dt == opening_date:
                # v518：期初日也扣当天出货（惠州 10-23 到仓即期初、当天出货含从 10-22 移入的 5,916）。
                #   其余仓期初日出货均为 0/未知，此改动对它们无影响。
                on_hand = opening_qty - (ship or 0)
            elif on_hand is not None:
                on_hand += ar - (ship or 0)
            if on_hand is not None and on_hand < 0:
                on_hand = 0

            rows.append({
                'date': dt,
                'onHand': None if on_hand is None else round(on_hand, 2),
                'transit': round(transit, 2),
                'invPos': None if on_hand is None else round(on_hand + transit, 2),
                'arrival': round(ar, 2),
                'transfer': round(sd, 2),
                'ship': None if ship is None else round(ship, 2),
                'opening': dt == opening_date,
                'shipKnown': bool(ship_known.get(dt)),
            })
        per[w] = rows
        notes[w] = {
            'openingDate': opening_date,
            'openingQty': None if opening_qty is None else round(opening_qty, 2),
            'openingSource': (
                ('原给定 10-18 期初 16,876 箱；按 %s 实际在库 %s 箱倒推修正为 %s 箱'
                 % (TJ_CURRENT_DATE, format(TJ_CURRENT_ONHAND, ',.0f'), format(tj_opening, ',.0f')))
                if w == '天津'
                else '首次转储量于到仓日作为期初（创建日+%d 天）' % LEAD[w]),
            'leadDays': LEAD[w],
            'transferTotal': round(sum(t['qty'] for t in wh_trans), 2),
            'transferCount': len(wh_trans),
            'firstTransferDate': wh_trans[0]['date'] if wh_trans else None,
            'firstArrivalDate': first_arr,
            'shipMovedIn': sum(q for ww, fd, td, q in SHIP_MOVE if ww == w and td in ship_known),
            'shipMovedNotes': ['%s %s %s箱→%s' % (ww, fd, q, td) for ww, fd, td, q in SHIP_MOVE if ww == w],
        }

    ver = {
        'warehouses': active,
        'transferRows': len(transfers),
        'transferTotalByWh': {w: round(sum(t['qty'] for t in transfers if t['wh'] == w), 2) for w in active},
        'shipTotalByWh': {w: round(sum(num(x['ship'].get(w)) for x in daily_src), 2) for w in active},
        'shipKnownThrough': ship_last,
        'tjOpeningOriginal': TJ_OPENING,
        'tjOpeningDerived': round(tj_opening, 2),
        'tjAnchorDate': TJ_CURRENT_DATE,
        'tjAnchorOnHand': TJ_CURRENT_ONHAND,
        'dateRange': [START, end],
        'smwhCorrected': True,
        'shipMoves': [{'wh': w, 'from': fd, 'to': td, 'qty': q} for w, fd, td, q in SHIP_MOVE],
    }
    # 出货重排只挪日期、总量必须守恒
    for w, fd, td, q in SHIP_MOVE:
        before = sum(num(x['ship'].get(w)) for x in daily_src)
        after = sum(ship_by_wh.get(dt, {}).get(w, 0) for dt in ship_known)
        assert abs(before - after) < 0.01, '出货重排破坏总量守恒 %s: %s vs %s' % (w, before, after)
    # v571：11/30 新 sheet 又来一笔武汉 5,568，武汉总量变 11,136 —— 断言改为校验「首车」
    wuhan = sorted([t for t in transfers if t['wh'] == '武汉'], key=lambda t: t['date'])
    assert wuhan and wuhan[0]['date'] == '2026-11-18' and wuhan[0]['qty'] == 5568, \
        '武汉首车应为 11/18 5,568 箱，实得 %s' % (wuhan[:1],)
    assert all(ver['transferTotalByWh'].get(w, 0) > 0 for w in ['天津', '惠州', '嘉兴', '武汉'])

    obj = {
        'generatedAt': datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        # v571：前端口径行直接展示这个字段，两个源都要标出来，不能只写旧文件
        'sourceXlsx': '山姆转储.XLSX（历史）+ 订单部署/山姆转储（增量）',
        'sourceSim': os.path.basename(SRC_SIM),
        'sku': SKU,
        'unit': '箱',
        'warehouses': active,
        'dateRange': [START, end],
        'leadDays': LEAD,
        'notes': notes,
        'daily': per,
        'transfers': transfers,
        'verification': ver,
    }
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
    print('已写出', OUT, os.path.getsize(OUT), '字节')
    print(json.dumps(ver, ensure_ascii=False, indent=2))
    print('\n逐仓期初 / 首车 / 末值:')
    for w in active:
        rows = [r for r in per[w] if r['onHand'] is not None]
        print('  %s 期初 %s@%s | 首车 %s 到仓 %s | 末在库 %s 末在途 %s | 有效 %d 天'
              % (w, notes[w]['openingQty'], notes[w]['openingDate'],
                 notes[w]['firstTransferDate'], notes[w]['firstArrivalDate'],
                 rows[-1]['onHand'] if rows else None, per[w][-1]['transit'], len(rows)))


if __name__ == '__main__':
    build()
