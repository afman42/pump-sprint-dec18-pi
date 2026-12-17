#!/usr/bin/env python3
"""agent-fun/replay/v2 pump.fun paper-trading bot (6H sprint).

Deterministic momentum-flow strategy: mature liquid entries, flow/whale filters,
pyramid add-on, whole-position exits (stop/trailing/TP/time/collapse), breadth
probes to reach the >=20 distinct-coin guardrail, end-of-window flatten and an
equity-drawdown brake. Standard library only.
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))

import makefun_bot  # noqa: E402

SOL = 1_000_000_000

# ------------------------------------------------------- strategy configuration
# All tunables live here; every rule below reads only these names.

# Entry confirmation: only mature, liquid curves with broad, buy-led recent flow.
MIN_LIQ = 8 * SOL                     # real quote reserves floor
MIN_TRADES = 40                       # lifetime trades on the curve
MIN_AGE_SLOTS = 180                   # curve age floor
WIN = 120                             # recent-flow window, in slots
MIN_RECENT_BUYERS = 8                 # distinct buyers in the window
RECENT_BUY_X_SELL = 3                 # buy volume / count >= 3x sell
NEAR_HIGH_BPS = 9500                  # price within 5% of window high
MAX_RUNUP_BPS = 16000                 # skip blow-off tops (>1.6x window start)
WHALE_BPS = 4000                      # top buyer <= 40% of recent buys
INFLOW_MIN_BPS = 500                  # net inflow >= 5% of real reserves

# Position sizing and slippage (lamports / bps).
FIRST_BUY = 50_000_000                # 0.05 SOL initial stake
PYRAMID = 30_000_000                  # 0.03 SOL add-on
PER_MINT_CAP = 150_000_000            # 0.15 SOL max cost per mint
TOTAL_EXPOSURE_CAP = 1_000_000_000    # 1.0 SOL across all open positions
MIN_BUY = 10_000_000                  # smallest worthwhile main entry
BUY_SLIP_BPS = 300
SELL_SLIP_BPS = 500

# Whole-position exits: stop, trailing stop, take profit, time, flow collapse.
STOP_BPS = 9400                       # -6% stop
STOP_TIGHT_BPS = 9600                 # -4% stop while brake is on
TRAIL_ARM_BPS = 10800                 # arm trailing after +8%
TRAIL_RETREAT_BPS = 9200              # exit on 8% retreat from peak
TP_BPS = 13000                        # +30% take profit
TIME_EXIT_SLOTS = 300                 # max holding time
REENTRY_COOLDOWN = 900                # slots before re-buying an exited mint
COLLAPSE_SELL_X = 2                   # sell pressure > 2x buys while below cost

# Breadth probes: small round-trips so >=20 distinct coins are traded.
PROBE_TARGET, PROBE_SIZE = 28, 20_000_000   # target mints, 0.02 SOL each
PROBE_INTERVAL = 400                  # slots between probe batches
PROBE_HOLD = 40                       # max probe holding time
PROBE_TP_BPS = 10300                  # +3% probe take profit
PROBE_STOP_BPS = 9700                 # -3% probe stop
PROBE_MAX_EXPOSURE = 800_000_000      # skip probes when exposure is higher

# End of replay window: stop buying, then flatten everything.
NO_BUY_AFTER = 45_000
FLATTEN_AFTER = 51_000

# Equity-drawdown brake.
BRAKE_ON_BPS = 8500                   # -15% from peak equity
BRAKE_OFF_BPS = 9700                  # re-enable once back within 3%

RECENT_KEEP = WIN * 4                 # cap on stored trade tuples per mint

ST = {
    "recent": {},      # mint -> bounded list of (slot, is_buy, lamports, buyer, vq, vt)
    "meta": {},        # mint -> {open_slot, peak, last_buy_price, is_probe}
    "bought": set(),   # distinct mints with a filled buy
    "first_slot": None, "peak_eq": 0, "brake": False, "probe_slot": None,
    "pending_buy": {}, # client_id -> mint (our buy orders in flight)
    "cid_n": 0,        # monotonic our-client-id counter (never reused in a run)
}


def _int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def price_of(vq, vt):
    return vq * 10**12 // vt if vt > 0 and vq >= 0 else 0

def curve_price(curve):
    return price_of(curve.virtual_quote_reserves, curve.virtual_token_reserves)

def record_fills(state, batch):
    for f in batch.get("fills") or ():
        try:
            cid, mint = f.get("client_id"), f.get("mint")
            if cid in ST["pending_buy"]:
                if f.get("status") == "filled" and isinstance(mint, str):
                    ST["bought"].add(mint)
                ST["pending_buy"].pop(cid, None)
        except Exception:
            continue

def record_trades(state, batch):
    """Fold this batch's TradeEvents into the bounded per-mint recent window."""
    slot_default = state.slot
    recent = ST["recent"]
    for e in batch.get("events") or ():
        try:
            if not isinstance(e, dict) or e.get("event") != "TradeEvent":
                continue
            mint = e.get("mint")
            if not isinstance(mint, str) or not mint:
                continue
            s = _int(e.get("slot", slot_default))
            vq = _int(e.get("virtual_quote_reserves") if e.get("virtual_quote_reserves") is not None else e.get("virtual_sol_reserves"))
            vt = _int(e.get("virtual_token_reserves"))
            lam = _int(e.get("sol_amount") if e.get("sol_amount") is not None else e.get("quote_amount"))
            buyer = e.get("user") if isinstance(e.get("user"), str) else ""
            is_buy = bool(e.get("is_buy"))
        except Exception:
            continue
        lst = recent.get(mint)
        if lst is None:
            lst = []
            recent[mint] = lst
        lst.append((s, is_buy, lam if lam > 0 else 0, buyer, vq, vt))
        if len(lst) > RECENT_KEEP:
            del lst[: len(lst) - RECENT_KEEP]

def window_stats(mint, slot):
    lst = ST["recent"].get(mint)
    if not lst:
        return None
    lo = slot - WIN
    buys = sells = buy_lam = sell_lam = 0
    buyers = {}
    i = len(lst) - 1
    while i >= 0:
        t = lst[i]
        if t[0] < lo:
            break
        if t[1]:
            buys += 1
            buy_lam += t[2]
            buyers[t[3]] = buyers.get(t[3], 0) + t[2]
        else:
            sells += 1
            sell_lam += t[2]
        i -= 1
    top_buyer = max(buyers.values()) if buyers else 0
    start_p = 0
    high = 0
    for t in lst:
        if t[0] < lo or t[5] <= 0:
            continue
        p = price_of(t[4], t[5])
        if start_p == 0:
            start_p = p
        if p > high:
            high = p
    return {"buys": buys, "sells": sells, "buy_lam": buy_lam, "sell_lam": sell_lam,
            "distinct": len(buyers), "top_buyer": top_buyer, "start_p": start_p, "high": high}

def held_value(state, mint, holding):
    curve = state.curves.get(mint)
    if curve is None or curve.virtual_token_reserves <= 0:
        return holding.cost_lamports
    return holding.token_amount * curve.virtual_quote_reserves // curve.virtual_token_reserves

def exposure(state):
    held = sum(held_value(state, m, h) for m, h in state.positions.items())
    pend = sum(_int(p.order["quote_lamports"]) for p in state.pending.values() if p.order["side"] == "buy")
    return held + pend

def update_brake(state):
    eq = state.cash + sum(held_value(state, m, h) for m, h in state.positions.items())
    peak = ST["peak_eq"] = max(ST["peak_eq"], eq)
    if peak > 0 and eq * 10_000 < peak * BRAKE_ON_BPS:
        ST["brake"] = True
    elif peak > 0 and eq * 10_000 >= peak * BRAKE_OFF_BPS:
        ST["brake"] = False
    return ST["brake"]

def prune(state, slot):
    lo = slot - WIN * 3
    for mint, lst in list(ST["recent"].items()):
        if mint in state.positions:
            continue
        while lst and lst[0][0] < lo:
            del lst[0]
        if not lst:
            ST["recent"].pop(mint, None)


def step(state, batch):
    slot = state.slot
    if ST["first_slot"] is None:
        ST["first_slot"] = slot
    age = slot - ST["first_slot"]
    record_fills(state, batch)
    record_trades(state, batch)
    prune(state, slot)
    update_brake(state)
    caps = state.hello["caps"]
    limit = caps["max_orders_per_batch"]
    orders = []
    if age >= FLATTEN_AFTER:
        return flatten_all(state, limit)
    orders = manage(state, slot, limit)
    if age < NO_BUY_AFTER:
        orders.extend(entries(state, slot, limit - len(orders)))
    return orders

def flatten_all(state, limit):
    out = []
    for mint, h in list(state.positions.items()):
        if len(out) < limit and not has_pending(state, mint, "sell"):
            out.append(sell_order(mint, h))
    return out

def sell_order(mint, h):
    return {"side": "sell", "mint": mint, "token_amount": h.token_amount,
            "max_slippage_bps": SELL_SLIP_BPS}

def has_pending(state, mint, side):
    return any(p.order["mint"] == mint and p.order["side"] == side for p in state.pending.values())

def meta_for(mint, slot):
    m = ST["meta"].get(mint)
    if m is None:
        m = ST["meta"][mint] = {"open_slot": slot, "peak": 0, "last_buy_price": 0, "is_probe": False}
    return m

def manage(state, slot, limit):
    brake = ST["brake"]
    stop_bps = STOP_TIGHT_BPS if brake else STOP_BPS
    orders = []
    for mint, h in list(state.positions.items()):
        if len(orders) >= limit:
            break
        curve = state.curves.get(mint)
        if curve is None or curve.virtual_token_reserves <= 0:
            continue
        if has_pending(state, mint, "sell"):
            continue
        cost = h.cost_lamports
        value = held_value(state, mint, h)
        m = meta_for(mint, slot)
        if value > m["peak"]:
            m["peak"] = value
        st = window_stats(mint, slot)
        exit_now = False
        if cost > 0:
            if value * 10_000 <= cost * stop_bps:
                exit_now = True
            elif value * 10_000 >= cost * TP_BPS:
                exit_now = True
            if m["peak"] * 10_000 >= cost * TRAIL_ARM_BPS and value * 10_000 <= m["peak"] * TRAIL_RETREAT_BPS:
                exit_now = True
        if m["is_probe"]:
            pcost = cost if cost > 0 else 1
            if slot - m["open_slot"] >= PROBE_HOLD:
                exit_now = True
            elif value * 10_000 >= pcost * PROBE_TP_BPS:
                exit_now = True
            elif value * 10_000 <= pcost * PROBE_STOP_BPS:
                exit_now = True
        if slot - m["open_slot"] >= TIME_EXIT_SLOTS:
            exit_now = True
        if st is not None and st["sells"] >= 3 and st["sell_lam"] > COLLAPSE_SELL_X * st["buy_lam"] and value < cost:
            exit_now = True
        if curve.complete:
            exit_now = True
        if exit_now:
            m["last_exit"] = slot
            orders.append(sell_order(mint, h))
            continue
        if add_on(state, slot, mint, h, curve, value, cost, m, brake, limit - len(orders)):
            orders.append({"side": "buy", "mint": mint, "quote_lamports": PYRAMID,
                           "max_slippage_bps": BUY_SLIP_BPS})
            m["last_buy_price"] = curve_price(curve)
    return orders

def add_on(state, slot, mint, h, curve, value, cost, m, brake, room):
    if room <= 0 or brake or m["is_probe"]:
        return False
    if cost + PYRAMID > PER_MINT_CAP:
        return False
    if exposure(state) + PYRAMID > TOTAL_EXPOSURE_CAP:
        return False
    last = m["last_buy_price"]
    price = curve_price(curve)
    if last <= 0 or price * 100 < last * 105:
        return False
    if value * 100 < cost * 102:
        return False
    if state.max_buy_lamports(mint) < PYRAMID:
        return False
    if state.free_cash_lamports() < PYRAMID + state.tx_fee_lamports():
        return False
    if state.committed_position_count() > state.hello["caps"]["max_open_positions"]:
        return False
    return True


def qualifies(curve, slot, st):
    if st is None or st["start_p"] <= 0 or st["high"] <= 0:
        return False
    if curve.real_quote_reserves < MIN_LIQ or curve.trades < MIN_TRADES:
        return False
    if curve.created_slot is None or slot - curve.created_slot < MIN_AGE_SLOTS:
        return False
    if st["buy_lam"] <= 0 or st["top_buyer"] * 10_000 > st["buy_lam"] * WHALE_BPS:
        return False
    if st["buy_lam"] < st["sell_lam"] * RECENT_BUY_X_SELL:
        return False
    if st["buys"] < RECENT_BUY_X_SELL * st["sells"]:
        return False
    net = st["buy_lam"] - st["sell_lam"]
    if net <= 0 or net * 10_000 < curve.real_quote_reserves * INFLOW_MIN_BPS:
        return False
    if st["distinct"] < MIN_RECENT_BUYERS:
        return False
    price = curve_price(curve)
    return price * 10_000 >= st["high"] * NEAR_HIGH_BPS and price > st["start_p"]

def hot(mint, curve, slot):
    """Strong-flow curve that should be left for a full-size momentum entry."""
    st = window_stats(mint, slot)
    if st is None or st["buy_lam"] <= 0 or st["high"] <= 0 or st["start_p"] <= 0:
        return False
    if st["distinct"] < MIN_RECENT_BUYERS or st["buy_lam"] < st["sell_lam"] * RECENT_BUY_X_SELL:
        return False
    price = curve_price(curve)
    if price * 10_000 < st["high"] * NEAR_HIGH_BPS or price <= st["start_p"]:
        return False
    return price * 10_000 <= st["start_p"] * MAX_RUNUP_BPS

def mature(curve, slot):
    return (not curve.complete and curve.real_quote_reserves >= MIN_LIQ
            and curve.trades >= MIN_TRADES and curve.created_slot is not None
            and slot - curve.created_slot >= MIN_AGE_SLOTS)

def entries(state, slot, room):
    if room <= 0:
        return []
    caps = state.hello["caps"]
    brake = ST["brake"]
    tx = state.tx_fee_lamports()
    free = state.free_cash_lamports()
    slots_free = caps["max_open_positions"] - state.committed_position_count()
    if slots_free <= 0:
        return []
    out = []
    taken = set()
    ex = exposure(state)
    for mint, curve in (() if brake else state.curves.items()):
        if len(out) >= room or slots_free <= 0 or free <= 0:
            break
        if curve.complete or not mature(curve, slot):
            continue
        if mint in state.positions or mint in taken:
            continue
        if slot - ST["meta"].get(mint, {}).get("last_exit", -10**9) < REENTRY_COOLDOWN:
            continue
        if has_pending(state, mint, "buy") or has_pending(state, mint, "sell"):
            continue
        st = window_stats(mint, slot)
        if not qualifies(curve, slot, st):
            continue
        amount = min(FIRST_BUY, state.max_buy_lamports(mint))
        if amount < MIN_BUY or amount + tx > free or ex + amount > TOTAL_EXPOSURE_CAP:
            continue
        out.append({"side": "buy", "mint": mint, "quote_lamports": amount,
                    "max_slippage_bps": BUY_SLIP_BPS})
        mark_open(mint, slot, curve, False, amount)
        taken.add(mint)
        free -= amount + tx
        slots_free -= 1
        ex += amount
    if (len(out) < room and slots_free > 0 and free > PROBE_SIZE + tx
            and len(ST["bought"]) < PROBE_TARGET and ex <= PROBE_MAX_EXPOSURE
            and (ST["probe_slot"] is None or slot - ST["probe_slot"] >= PROBE_INTERVAL)):
        best = None
        best_liq = -1
        for relaxed in (False, True):
            for mint, curve in state.curves.items():
                if mint in state.positions or mint in ST["bought"]:
                    continue
                if has_pending(state, mint, "buy") or has_pending(state, mint, "sell"):
                    continue
                if state.max_buy_lamports(mint) < PROBE_SIZE:
                    continue
                if relaxed:
                    ok = (not curve.complete and curve.real_quote_reserves >= SOL and curve.trades >= 12
                          and curve.created_slot is not None and slot - curve.created_slot >= 60)
                else:
                    ok = mature(curve, slot)
                if ok and hot(mint, curve, slot):
                    ok = False   # reserved for a full-size momentum entry
                if ok and curve.real_quote_reserves > best_liq:
                    best_liq = curve.real_quote_reserves
                    best = mint
            if best is not None:
                break
        if best is not None:
            out.append({"side": "buy", "mint": best, "quote_lamports": PROBE_SIZE,
                        "max_slippage_bps": BUY_SLIP_BPS})
            mark_open(best, slot, state.curves[best], True, PROBE_SIZE)
            ST["probe_slot"] = slot
    return bind_pending(state, out)

def mark_open(mint, slot, curve, is_probe, amount):
    m = meta_for(mint, slot)
    m["open_slot"] = slot
    m["is_probe"] = is_probe
    m["last_buy_price"] = curve_price(curve)
    m["peak"] = 0

def bind_pending(state, orders):
    """Give our buy orders stable unique client ids so fills count distinct bought mints."""
    used = set(o.get("client_id") for o in orders if o.get("client_id"))
    for o in orders:
        cid = o.get("client_id")
        if not cid:
            while True:
                ST["cid_n"] += 1
                cand = "b%d" % ST["cid_n"]
                if cand not in used and cand not in ST["pending_buy"]:
                    cid = cand
                    break
            o["client_id"] = cid
            used.add(cid)
        ST["pending_buy"][cid] = o["mint"]
    return orders

if __name__ == "__main__":
    makefun_bot.run(step)
