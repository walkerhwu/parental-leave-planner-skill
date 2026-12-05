---
name: parental-leave-planner
description: Plan Swedish parental leave (föräldraledighet / föräldrapenning) to maximise household money. Finds the best split between parents, days per week and weekend level from both salaries, employer top-up (föräldralön) and months at home. Remembers the family's data and every past calculation, so it continues from saved data. Use when the user asks about planning parental leave in Sweden, föräldrapenning, föräldralön, dubbeldagar, SGI, or wants to revisit or update a previous leave plan. Sweden only: do not use for parental leave in other countries.
---

# Parental leave planner (Sweden)

**Sweden only.** The rules, amounts and tax model are those of Swedish föräldrapenning (Försäkringskassan) and Swedish income tax. If the family lives or works in another country, or is unsure whether they are covered by Swedish social insurance, say that this planner does not apply to them and do not run it.

All calculation and storage is done by `scripts/plan.js` (Node, no dependencies). Never compute the plan yourself; run the script and present its output.

Data is saved in `~/.claude/parental-leave-planner/`:
- `profile.json` holds the current family data (survives between sessions)
- `history.jsonl` holds every calculation with the profile used, the best plan, the user's plan and the month-by-month figures

`S=~/.claude/skills/parental-leave-planner/scripts/plan.js`

## Workflow

1. **Always start by loading saved data:** `node $S show`
   - `SAVED_PROFILE`: summarise it in a few lines (names, salaries, top-up, months, last best plan and amount) and ask only what has changed. Do not ask again for anything already saved.
   - `NO_SAVED_PROFILE`: ask for the inputs below. Required: both monthly salaries. Everything else has sensible defaults; mention them so the user can adjust.
2. **Save what the user tells you:** `node $S set salA=42000 nameA=Anna topB=10+90 topMB=6 months=18 ...`
   Save changes as soon as they come up, even mid-conversation, so nothing is lost.
3. **Calculate — default is the automatic plan:** `node $S auto --note "short reason"`
   - Searches everything at once: who is home first, one or two handovers (A→B or A→B→A), days per week, weekend level, double days, and the most days that can be saved for later without losing money. The user does not need to try variants.
   - If `birth` is missing, ask for the birth or due date first: with it the plan gets exact from/to dates and whole-day counts per period; without it day counts are monthly averages.
   - When the user states a preference that is not about money, lock it to the saved profile value: `node $S auto --lock dub` (e.g. "we want 20 double days" → `set dub=20` then `auto --lock dub`). Lockable: `first`, `dub`, `keep`, `segs` (segs = only one handover).
   - `auto` does not change the profile. If the user wants to keep the chosen settings, run the `set ...` line printed at the end.
   - To evaluate a specific plan the user has in mind, use `run` instead: `node $S run m=9 dA=7 dB=5 eA=l eB=s`
     (`m` = months for whoever is home first; `dA`/`dB` = paid days per week 3–7; `eA`/`eB` = weekend days at `s` sickness level or `l` lowest 180 kr). `run` only considers one handover with the saved first/dub/keep.
   - Each `auto` and `run` is saved to history automatically.
4. **Present results:** for `auto`, show the output nearly as-is: the headline total, the chosen settings with the cost of each saved setting it overrides, the **periods table** (this is what they apply for at Försäkringskassan), the days ledger and any warnings. Show the money-by-month table only if asked. Explain in one or two sentences *why* the plan wins (usually: who loses less per month at home, employer top-up timing, salary above the cap). For `run`, lead with the best plan and household total, then the difference vs the user's plan.
5. **Continuing later:** `node $S history` lists past calculations; `node $S load calc-003` restores the profile from one of them. Use these when the user says "like last time", "what did we get before", or wants to compare with an earlier scenario.

## Profile keys

| key | meaning | default |
|---|---|---|
| nameA, nameB | parent names | Parent A / Parent B |
| salA, salB | monthly gross salary (used as SGI estimate) | required |
| topA, topB | employer top-up: `none`, `10` (10% of salary), `10+90` (10% + 90% above cap) | none |
| topMA, topMB | months the top-up is paid | 0 |
| months | months child is home before preschool (6–24) | 16 |
| first | who is home first: `A` or `B` (`auto` chooses unless locked) | A |
| minMonths | minimum months each parent must be home | 3 |
| keep | sickness-level days to save for later (`auto` picks the most it can save for free) | 30 |
| dub | double days (dubbeldagar), max 60 (`auto` chooses unless locked) | 10 |
| kom | municipal tax % | 32.4 |
| goal | `cash` (money during leave) or `total` (also values saved days) | cash |
| birth | birth or due date YYYY-MM-DD; gives exact dates and whole-day counts | none |

## Rules built in (2026)

- 480 days per child: 390 at sickness level (80% × 0.97 of SGI), 90 at 180 kr/day. Max 1,259 kr/day (SGI cap 10 × prisbasbelopp 59,200 = 592,000 kr/year).
- 90 sickness-level days reserved per parent, not transferable.
- Paid days can cover weekends; 6–7 d/wk gives more money per month but uses days faster.
- After the child turns 1, a parent at home must take ≥ 5 days/week to protect SGI.
- Only 96 days can be used after age 4; days expire at age 12.
- Up to 60 double days before 15 months. The partner's 10 days at birth (10-dagar) are separate and not modelled.

If the year has changed, tell the user the constants (`PBB`, `YEAR`) in the script may be out of date and offer to update them from Försäkringskassan's "Aktuella belopp".

## Limits to mention

Tax is approximate; employer top-up rules vary by collective agreement; real SGI can differ from salary.
