# Parental leave planner — Claude Code skill

Claude Code skill (`/parental-leave-planner`) that finds the parental leave split, paid days per week and weekend level giving a Swedish family the most money (2026 föräldrapenning rules). Remembers the family's data and every past calculation.

> **Sweden only.** It models Swedish föräldrapenning from Försäkringskassan and Swedish income tax. It does not apply to parental leave in any other country, or to families not covered by Swedish social insurance.

| Path | What |
|---|---|
| `SKILL.md` | Skill instructions for Claude |
| `scripts/plan.js` | Calculation + storage CLI (Node, no dependencies) |

## Install

Requires [Claude Code](https://claude.com/claude-code) and Node.js.

```bash
git clone https://github.com/walkerhwu/parental-leave-planner-skill.git
ln -s "$PWD/parental-leave-planner-skill" ~/.claude/skills/parental-leave-planner
```

Then ask Claude Code to plan your parental leave, or type `/parental-leave-planner`.

Saved data lives in `~/.claude/parental-leave-planner/` (`profile.json`, `history.jsonl`), not in this folder.

## CLI

```bash
node scripts/plan.js show
node scripts/plan.js set nameA=Anna salA=42000 topA=10 topMA=6 nameB=Erik salB=65000 topB=10+90 topMB=6
node scripts/plan.js auto --note "first try"   # best plan, all settings chosen automatically
node scripts/plan.js auto --lock dub,first     # keep saved double days and who goes first
node scripts/plan.js run --note "first try"   # optimise split/days only, full report
node scripts/plan.js run m=8 dA=5 dB=5      # compare your own plan
node scripts/plan.js history
node scripts/plan.js load calc-001
```

## Yearly update

Update `YEAR`, `PBB` and `STATE_TAX_MONTHLY` at the top of `scripts/plan.js` from Försäkringskassan's "Aktuella belopp".

The same model is implemented in `../parental-leave-planner-site/index.html`; change both when changing the logic (`sim`, `calendar`, the automatic search `optimiseAuto`).
