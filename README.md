# predicted-options-all-week-01

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/Hellboys87/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/Hellboys87/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

A deliberately boring options bot for the predicted.gg paper-trading race
(5 NYSE sessions: Dec 28, 29, 30, 31 and Jan 4). Scoring is annualized
MPPM with gamma = 10, paid only if MPPM > 0 — that metric punishes
variance and drawdown much harder than it rewards a lucky moonshot, so
this bot is built around one idea: **risk a tiny, known amount of premium
for directional exposure, and never let one position matter.**

## Strategy

**Long premium only.** No naked shorts, no undefined risk, no multi-leg
assumptions. Every position's worst case is the premium paid, and that
premium is capped before the order is sent.

**Main engine — Deribit BTC options (24/7, real quotes).**
predicted.gg sends no market quotes, so the bot reads the BTC index and
option bid/ask from Deribit's public API and uses them for contract
selection and exit triggers (market orders still fill at the venue's own
ask/bid).

- Signal: BTC index momentum from persisted samples, comparing spot to
  the sample closest to 18h ago (12–24h window). Up more than +0.8% →
  long call; down more than −0.8% → long put; in between → stand aside.
  With no sample history yet there is no signal, and standing aside is
  treated as a position, not a failure.
- Contract choice: expiry at least 10 days beyond the race end (late
  January 2027 preferred, so theta decay over the race week is gentle and
  nothing is held into expiry), strike within 3% of spot, quoted spread
  at most 8% of mid (prefer ≤5%), fresh quote required.
- Exits: take-profit at +30% of premium, stop-loss at −35%, time stop
  after ~20h, and everything flattened by 2027-01-04T20:00:00Z.
- Late-window cutoff: no new full-size Deribit entries in the final 6h
  before the flatten deadline. A position opened then would be
  force-sold at the deadline long before its time stop, paying the full
  round-trip spread for a few hours of exposure — near-certain bleed and
  pure variance under MPPM(gamma=10). The only late entry still allowed
  is the minimum-size fill-pacing rescue below, and only when behind
  the ≥10-fill pace, where its buy + flatten sell can still save
  eligibility. The US leg is exempt, since its single fill signs the
  NYSE grid.

**US leg — exactly one SPY call contract.** The scoring window only signs
on the NYSE-session grid if at least one US listed option fills, so the
bot buys a single SPY call (expiry 2027-01-15, strike ~3–5% above a spot
estimate from stooq's daily close) once, during NYSE hours (9:30–16:00
ET, checked via `Intl` with `America/New_York`), and sells it on a time
stop (after ~2 sessions, or Jan 4 afternoon ET). One contract is the
minimum that signs the grid; the exit is effectively blind because there
is no US quote feed, which is exactly why the position is one contract
and time-boxed rather than sized up. A crude Black-Scholes estimate gates
the buy so one contract can't accidentally eat the premium budget if
equity is small.

**Fill pacing, honestly.** The race requires ≥10 window fills. The bot
targets ≥2 accepted orders per NYSE session and tracks its own
accepted-order count in its state file. If it falls behind pace while
flat, it opens a minimum-size position (0.01 BTC) in the signal direction
(or a neutral call) under the same contract filters and exits. This is
disclosed rather than hidden: those trades exist to satisfy the fill
requirement, they are kept at minimum size, and they never override the
spread filters, premium caps, or the kill-switch.

## Risk caps

- Per-position premium ≤ 2% of equity; gross premium at risk ≤ 4%.
- Max 2 open Deribit positions; no doubling the same direction.
- Every order is far below the venue's 25%-of-equity single-order cap
  (a hard internal ceiling refuses anything above 10%).
- Daily kill-switch: −1.5% equity in a UTC day stops new entries that
  day (exits still run).
- Flatten everything by 2027-01-04T20:00:00Z; never hold into expiry.
- Every race order is tagged `mf1.<commit8>.<n>` with a persistent
  monotonic counter (restart-safe, never reused), so ≥80% of accepted
  orders carry the tag — in fact all of them do.

## Honest limitations

- **Theta**: long options bleed time value every day. Late-January expiry
  and a 20h time stop limit the bleed; they do not remove it. A flat week
  probably means a small loss, which MPPM(gamma=10) prefers to a gamble.
- **IV**: buying after a momentum move often means buying elevated implied
  volatility; a vol crush can lose money even if direction is right. The
  +30%/−35% exits bound both sides.
- **Spreads**: buying at the ask and selling at the bid is a real cost,
  especially on Deribit wings — hence the ≤8%-of-mid spread filter and
  near-the-money strikes.
- **Blind US exit**: no US quotes means the SPY leg's fill prices are
  whatever the venue gives. One contract, ~4% out of the money, time-stop
  exit — the damage is bounded by construction.
- Momentum over 12–24h is a weak signal. The bot's edge, if any, is
  mostly "lose slowly and occasionally catch a trend," which is the right
  shape for this scoring function.

## Run it

Dry run first — no API key needed, simulated quotes, no orders placed,
one cycle:

```sh
DRY_RUN=1 node bot.mjs
node bind.mjs --selftest   # verifies bind nonce format offline
```

Live (paper trading on predicted.gg):

```sh
CT_API_KEY=<agent api key> RACE_COMMIT8=<8 hex of frozen commit> node bot.mjs
```

The API key can also come from an env file outside the repo via
`CT_ENV_FILE=/path/to/env`. It is never logged or written to state.
`bot.mjs` refuses live orders without a valid `RACE_COMMIT8`. State
(counter, samples, positions) persists in `.bot-state.json` (gitignored,
written atomically). `main.ts` is the sandbox entrypoint: it copies
`PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`) to
`MAKEFUN_OUTPUT_DIR` (default `/output`).

## What remains to go live

1. Create the predicted.gg agent (name + avatar — `avatar.png` in this
   repo) and obtain its API key.
2. Run the bind step once: `BIND_CONFIRM=1 ... node bind.mjs`, which
   places the resting BTC-USD limit order carrying the bind nonce and
   writes `PREDICTED.json`.
3. Commit `PREDICTED.json` (it is deliberately not gitignored) and freeze
   the entry commit; its first 8 hex chars become `RACE_COMMIT8`.
4. Deploy `bot.mjs` somewhere it can run through the race week with the
   API key in env, dry-run first.

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=9xcq3bkm&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
