#!/usr/bin/env python3
"""Synthetic smoke test for main.py over the agent-fun/replay/v2 wire.

Drives the real subprocess protocol (hello/batch/reply/done) with fake fills
and account updates: a momentum mint that triggers an entry then a -12% stop,
a probe mint that gets a 0.02 SOL probe, and an end-of-window flatten.
Runs main.py twice with PYTHONHASHSEED=0 and checks byte-identical replies.
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SOL = 1_000_000_000
MINT = "So11111111111111111111111111111111111111112"
MINT2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
TX_FEE = 15_000
CAP = 8
ORDER_CAP = 4

HELLO = {
    "type": "hello", "protocol": "agent-fun/replay/v2", "seed": "7",
    "capital": {"lamports": str(10 * SOL)},
    "caps": {"max_open_positions": CAP, "max_orders_per_batch": ORDER_CAP,
             "max_order_bps_of_real_reserve": 2500},
    "latency_slots": 1,
    "fees": {"base_fee_lamports": "5000", "priority_fee_lamports": "10000"},
}


class Driver:
    def __init__(self):
        env = dict(os.environ, PYTHONHASHSEED="0")
        self.p = subprocess.Popen([sys.executable, "-P", "-s", os.path.join(ROOT, "main.py")],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=env)
        self.seq = 0
        self.cash = 10 * SOL
        self.pos = {}     # mint -> [tokens, cost]
        self.curves = {}  # mint -> [vq, vt]
        self.seen_buys = 0
        self.seen_sells = 0
        self.main_buys = 0
        self.log = []
        self.send(HELLO)

    def send(self, msg):
        self.p.stdin.write((json.dumps(msg) + "\n").encode())
        self.p.stdin.flush()

    def batch(self, slot, events, marks=None, extra_fills=None, reply=True):
        self.seq += 1
        fills = list(extra_fills or [])
        acct = {"cash_lamports": str(self.cash),
                "positions": [{"mint": m, "token_amount": str(t),
                               "cost_lamports": str(c)} for m, (t, c) in self.pos.items()]}
        msg = {"type": "batch", "seq": self.seq, "slot": slot, "fills": fills,
               "marks": marks or [], "account": acct, "events": events}
        self.send(msg)
        if not reply:
            return []
        line = self.p.stdout.readline().decode().strip()
        assert line, "bot closed stdout: %s" % self.p.stderr.read().decode()[-1000:]
        rep = json.loads(line)
        assert rep["seq"] == self.seq, (rep, self.seq)
        self.log.append(line)
        orders = rep["orders"]
        assert len(orders) <= ORDER_CAP, "over order cap"
        # resolve orders at this slot as fills in our fake market
        next_fills = []
        for o in orders:
            self.resolve(o, slot, next_fills)
        self.pending_fills = next_fills
        return orders

    def resolve(self, o, slot, fills):
        mint = o["mint"]
        cur = self.curves.get(mint)
        if o["side"] == "buy":
            self.seen_buys += 1
            amt = int(o["quote_lamports"])
            if amt == 100_000_000:
                self.main_buys += 1
            if cur is None or self.cash < amt + TX_FEE:
                fills.append({"client_id": o["client_id"], "mint": mint, "side": "buy",
                              "status": "rejected", "reason": "insufficient_cash",
                              "decided_slot": slot, "slot": slot + 1, "quote_lamports": "0"})
                return
            vq, vt = cur
            tokens = amt * vt // vq
            cur[0] += amt
            cur[1] -= tokens
            self.cash -= amt + TX_FEE
            prev = self.pos.get(mint)
            self.pos[mint] = [tokens + (prev[0] if prev else 0), amt + (prev[1] if prev else 0)]
            fills.append({"client_id": o["client_id"], "mint": mint, "side": "buy",
                          "status": "filled", "reason": None, "decided_slot": slot,
                          "slot": slot + 1, "quote_lamports": str(amt), "token_amount": str(tokens)})
        else:
            self.seen_sells += 1
            held = self.pos.get(mint)
            if held is None or held[0] <= 0:
                fills.append({"client_id": o["client_id"], "mint": mint, "side": "sell",
                              "status": "rejected", "reason": "insufficient_tokens",
                              "decided_slot": slot, "slot": slot + 1, "quote_lamports": "0"})
                return
            vq, vt = cur
            tokens = min(int(o["token_amount"]), held[0])
            out = tokens * vq // vt
            cur[0] -= out
            cur[1] += tokens
            self.cash += out - TX_FEE
            if tokens >= held[0]:
                self.pos.pop(mint, None)
            else:
                held[0] -= tokens
            fills.append({"client_id": o["client_id"], "mint": mint, "side": "sell",
                          "status": "filled", "reason": None, "decided_slot": slot,
                          "slot": slot + 1, "quote_lamports": str(out), "token_amount": str(tokens)})

    def done(self, slot):
        self.seq += 1
        self.send({"type": "done", "seq": self.seq, "slot": slot,
                   "account": {"cash_lamports": str(self.cash), "positions": []}})
        self.p.stdin.close()
        rc = self.p.wait(timeout=30)
        assert rc == 0, "bot exit %d: %s" % (rc, self.p.stderr.read().decode()[-1000:])


def trade(mint, slot, is_buy, sol, user, vq, vt, rq, rt):
    return {"event": "TradeEvent", "mint": mint, "slot": slot, "is_buy": is_buy,
            "sol_amount": str(sol), "quote_amount": str(sol), "token_amount": "1000",
            "user": user, "virtual_quote_reserves": str(vq),
            "virtual_token_reserves": str(vt), "real_quote_reserves": str(rq),
            "real_token_reserves": str(rt)}


def create(mint, slot, vq, vt, rt):
    return {"event": "CreateEvent", "mint": mint, "slot": slot,
            "virtual_quote_reserves": str(vq), "virtual_token_reserves": str(vt),
            "real_token_reserves": str(rt), "real_quote_reserves": "0"}


def scenario():
    d = Driver()
    d.curves[MINT] = [30 * SOL, 10**15]
    d.curves[MINT2] = [30 * SOL, 10**15]
    d.batch(1000, [create(MINT, 1000, 30 * SOL, 10**15, 10**15),
                   create(MINT2, 1000, 30 * SOL, 10**15, 10**15)],
            extra_fills=[])
    slot = 1010
    rq = 5 * SOL
    rt = 10**12
    vq, vt = d.curves[MINT]
    for i in range(40):
        slot += 3
        vq += 40_000_000
        vt -= 6 * 10**9
        rq += 40_000_000
        d.curves[MINT] = [vq, vt]
        user = ("B%d" % (i % 8)).ljust(40, "x")
        orders = d.batch(slot, [trade(MINT, slot, True, 40_000_000, user, vq, vt, rq, rt)],
                         extra_fills=d.pending_fills)
        assert all(o["side"] in ("buy", "sell") for o in orders)
    assert d.seen_buys >= 1, "no entry on momentum mint"

    # malformed-but-shim-valid events must not crash the bot
    d.batch(slot + 1, [
        {"event": "TradeEvent", "mint": MINT, "slot": slot + 1,
         "virtual_quote_reserves": str(vq), "virtual_token_reserves": str(vt),
         "real_quote_reserves": str(rq), "real_token_reserves": str(rt), "is_buy": True},
        {"event": "TradeEvent", "mint": MINT, "slot": slot + 1,
         "virtual_quote_reserves": "0", "virtual_token_reserves": "0",
         "real_quote_reserves": "0", "real_token_reserves": "0",
         "sol_amount": None, "user": None, "is_buy": "yes"},
    ], extra_fills=d.pending_fills)
    # crash the price -12% -> stop loss must sell
    vq, vt = d.curves[MINT]
    d.curves[MINT] = [vq * 88 // 100, vt]
    slot += 2
    mark = {"mint": MINT, "slot": slot,
            "virtual_quote_reserves": str(vq * 88 // 100),
            "virtual_token_reserves": str(vt),
            "real_quote_reserves": str(rq), "real_token_reserves": str(rt)}
    d.batch(slot, [], marks=[mark], extra_fills=d.pending_fills)
    assert d.seen_sells >= 1, "no stop-loss sell after -12% drop"
    # probe phase: MINT2 matures and should get one 0.02 SOL probe
    slot = 4000
    vq2, vt2 = d.curves[MINT2]
    probes = 0
    for i in range(40):
        slot += 4
        vq2 += 5_000_000
        vt2 -= 10**9
        d.curves[MINT2] = [vq2, vt2]
        user = ("C%d" % (i % 5)).ljust(40, "x")
        orders = d.batch(slot, [trade(MINT2, slot, False if i % 5 == 0 else True,
                                      5_000_000, user, vq2, vt2, 6 * SOL, rt)],
                         extra_fills=d.pending_fills)
        for o in orders:
            if o["side"] == "buy" and int(o["quote_lamports"]) == 20_000_000:
                probes += 1
    assert probes >= 1, "no breadth probe on mature curve"
    assert d.main_buys >= 1, "no full-size momentum entry captured"
    # probe exits after ~60 slots
    slot += 90
    d.batch(slot, [], extra_fills=d.pending_fills)
    # end of window: flatten everything
    slot = 1000 + 52_000
    held_before = len(d.pos)
    orders = d.batch(slot, [], extra_fills=d.pending_fills)
    assert all(o["side"] == "sell" for o in orders), "flatten must only sell"
    if held_before:
        assert orders, "flatten failed to sell open positions"
    d.done(slot)
    return "\n".join(d.log)


def main():
    out1 = scenario()
    out2 = scenario()
    assert out1 == out2, "non-deterministic replies across runs"
    n = len(out1.splitlines())
    assert n > 10
    print("ok deterministic replies=%d" % n)


if __name__ == "__main__":
    main()
