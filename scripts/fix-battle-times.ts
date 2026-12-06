/** Merge duplicate battles caused by sub-second timestamp differences between the attacker's and the defender's log.
 *  A "fractional" row (battle_time with milliseconds) that has a whole-second partner for the same attacker/defender within 1.5 s is merged into the partner
 *  (reported fields are combined) and deleted; a fractional row without a partner just gets its time rounded to the nearest second.
 *  Touches only table battle. Dry run by default.
 *    npm run fix-battle-times                         dry run over every season partition
 *    npm run fix-battle-times -- --season 1794200400 --apply
 *  After applying, rebuild that season's aggregates: npm run start:aggregator -- --once --season <id> --rebuild */
import { sql } from "@coc/core";
const apply = process.argv.includes("--apply"), si = process.argv.indexOf("--season");
const seasons = si >= 0 ? [Number(process.argv[si + 1])] : (await sql<{ season_id: number }[]>`select season_id from season order by 1`).map((r) => Number(r.season_id));
const rows: any[] = [];
for (const s of seasons) {
  const out = await sql.begin(async (tx) => {
    await tx.unsafe("set local statement_timeout = '60min'"); await tx.unsafe("set local work_mem = '128MB'");
    await tx`create temp table frac on commit drop as select attacker_tag a, defender_tag d, battle_time t, date_trunc('second', battle_time + interval '500 milliseconds') rt, atk_log_reported ar, def_log_reported dr
      from battle where season_id = ${s} and battle_time <> date_trunc('second', battle_time)`;
    await tx`create temp table pairs on commit drop as select distinct on (f.a, f.d, f.t) f.a, f.d, f.t, p.battle_time pt, f.ar, f.dr
      from frac f join battle p on p.season_id = ${s} and p.attacker_tag = f.a and p.defender_tag = f.d and p.battle_time = date_trunc('second', p.battle_time)
       and abs(extract(epoch from p.battle_time - f.t)) <= 1.5 order by f.a, f.d, f.t, abs(extract(epoch from p.battle_time - f.t))`;
    const [c] = await tx<{ frac: number; pairs: number }[]>`select (select count(*) from frac)::int frac, (select count(*) from pairs)::int pairs`;
    if (!apply) return { ...c, merged: 0, rounded: 0 };
    await tx`update battle b set atk_log_reported = coalesce(b.atk_log_reported, p.ar), def_log_reported = coalesce(b.def_log_reported, p.dr)
      from pairs p where b.season_id = ${s} and b.attacker_tag = p.a and b.defender_tag = p.d and b.battle_time = p.pt`;
    const del = await tx`delete from battle b using pairs p where b.season_id = ${s} and b.attacker_tag = p.a and b.defender_tag = p.d and b.battle_time = p.t`;
    const upd = await tx`update battle b set battle_time = f.rt from frac f where b.season_id = ${s} and b.attacker_tag = f.a and b.defender_tag = f.d and b.battle_time = f.t
      and not exists (select 1 from pairs p where p.a = f.a and p.d = f.d and p.t = f.t)`;
    return { ...c, merged: del.count, rounded: upd.count };
  });
  rows.push({ season: new Date(s * 1000).toISOString().slice(0, 10), "fractional rows": out.frac, "with partner (duplicates)": out.pairs, ...(apply ? { merged: out.merged, "rounded only": out.rounded } : {}) });
  console.log(rows[rows.length - 1]);
}
console.table(rows); await sql.end();
