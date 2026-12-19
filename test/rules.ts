// Rule detection against the real numbers from the production database (tier 26 ranks 30-40, tier 27 ranks 75-100, season 1796014800).
import assert from "node:assert/strict";
import { deriveTierRule } from "@coc/core";

const row = (rank: number, n: number, promoted: number, stayed: number, demoted: number) => ({ tier_id: 0, rank, n, promoted, stayed, demoted });
// tier 26 (4581 groups): promotion flips at rank 35, bottom ranks (81..100) are missing because those players left the tracked tiers
const t26 = new Map<number, ReturnType<typeof row>>();
for (let r = 1; r <= 100; r++) {
  if (r <= 34) t26.set(r, row(r, 4050, 4050, 0, 0)); else if (r === 35) t26.set(r, row(r, 3968, 3804, 164, 0)); else if (r === 36) t26.set(r, row(r, 3958, 165, 3793, 0));
  else if (r <= 80) t26.set(r, row(r, 3850, 0, 3850, 0)); else t26.set(r, row(r, 40, 0, 0, 40)); // 81..100: only the few that show up in a tracked group
}
const a = deriveTierRule(4581, t26);
assert.deepEqual([a.pn, a.pObs], [35, true]);
assert.deepEqual([a.dn, a.dObs, a.dInf], [20, false, true], "tier 26 demotion is invisible but inferred from the collapse of known players");

// tier 27 (4851 groups): demotion starts at rank 81, bottom ranks have only ~47% coverage (n=2280 at rank 100 < 50% of groups): used to be missed
const t27 = new Map<number, ReturnType<typeof row>>();
const n27 = (r: number) => (r <= 74 ? 3650 : [3613, 3583, 3606, 3530, 3493, 3378, 3422, 3406, 3349, 3279, 3310, 3279, 3237, 3193, 3145, 3057, 3053, 2925, 3041, 2815, 2796, 2761, 2709, 2555, 2509, 2280][r - 75]);
for (let r = 1; r <= 100; r++) {
  const n = n27(r);
  if (r <= 34) t27.set(r, row(r, n, n, 0, 0)); else if (r <= 80) t27.set(r, row(r, n, 0, n, 0)); else t27.set(r, row(r, n, 0, 0, n));
}
for (let r = 1; r <= 30; r++) t27.set(r, row(r, 3650, 3650, 0, 0)); for (let r = 31; r <= 80; r++) t27.set(r, row(r, n27(r), 0, n27(r), 0));
const b = deriveTierRule(4851, t27);
assert.deepEqual([b.pn, b.pObs, b.dn, b.dObs], [30, true, 20, true], "tier 27 demotion of 20 is observed even with 47% coverage at the bottom");

// tier 33 (4517 groups): promotion goes to an untracked tier, ranks 1..15 vanish
const t33 = new Map<number, ReturnType<typeof row>>();
for (let r = 1; r <= 100; r++) t33.set(r, r <= 15 ? row(r, 30, 0, 0, 0) : r <= 80 ? row(r, 3700, 0, 3700, 0) : row(r, 3300, 0, 0, 3300));
const c = deriveTierRule(4517, t33);
assert.deepEqual([c.pn, c.pObs, c.pInf, c.dn, c.dObs], [15, false, true, 20, true]);

// a tier with no signal must not invent a rule
const flat = new Map<number, ReturnType<typeof row>>(); for (let r = 1; r <= 100; r++) flat.set(r, row(r, 3000, 0, 3000, 0));
const d = deriveTierRule(4000, flat);
assert.deepEqual([d.pObs, d.pInf, d.dObs, d.dInf], [false, false, false, false]);
console.log("rules.ts: all assertions passed");
