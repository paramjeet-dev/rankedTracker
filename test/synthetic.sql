-- Synthetic data for exercising the aggregator, layers and archive on a scratch database (NEVER run on the real one).
-- 3 consecutive seasons far in the past, 8 tiers x 30 groups x 100 members, 10 attacks per member. Trophies are unique inside a group,
-- so ranks are unambiguous. Season S1's player_season rows carry the true promotion rule (tier 26: top 50, 27: 40, 28: 30, 29-30: 25, 31-32: 20, 33: 15; bottom 15 demote).
\set ON_ERROR_STOP on
SELECT ensure_season(b + i * 604800) FROM (SELECT 1791781200 - 604800 * 300 AS b) x, generate_series(0, 2) i;
CREATE TEMP TABLE sx AS SELECT i, 1791781200 - 604800 * 300 + i * 604800 AS sid FROM generate_series(0, 2) i;

INSERT INTO league_group (season_id, group_tag, tier_id, roster_fetched_at, members_total, logs_fetched)
SELECT sid, '#G' || g, 105000026 + (g - 1) / 30, to_timestamp(sid + 604800 + 86400), 100, 100 FROM sx, generate_series(1, 240) g;

-- unique trophies per group: random permutation of 1..100 * 13 + 300
INSERT INTO group_member (season_id, group_tag, player_tag, player_name, trophies, attack_wins, attack_losses, defense_wins, defense_losses, log_final, log_fetched_at)
SELECT sid, '#G' || g, '#P' || g || '_' || k, 'n', 300 + 13 * row_number() OVER (PARTITION BY sid, g ORDER BY random()), 5, 5, 5, 5, true, to_timestamp(sid + 604800 + 86400)
FROM sx, generate_series(1, 240) g, generate_series(1, 100) k;

INSERT INTO battle (season_id, group_tag, attacker_tag, defender_tag, battle_time, stars, destruction, attacker_gain, defender_gain, atk_log_reported, def_log_reported)
SELECT sid, grp, a, d, to_timestamp(sid + 3600 * j + k), st,
       CASE st WHEN 3 THEN 100 WHEN 2 THEN 50 + (random() * 49)::int WHEN 1 THEN 1 + (random() * 48)::int ELSE (random() * 30)::int END,
       CASE st WHEN 3 THEN 40 WHEN 2 THEN 24 WHEN 1 THEN 10 ELSE 2 END,
       CASE st WHEN 3 THEN 0 WHEN 2 THEN 16 WHEN 1 THEN 30 ELSE 38 END, 0, 0
FROM (
  SELECT sid, '#G' || g grp, '#P' || g || '_' || k a, '#P' || g || '_' || d2 d, j, k,
         greatest(0, least(3, floor(random() * 3 + (ma.trophies - md.trophies) / 400.0 + 0.5)))::int st
  FROM (SELECT sid, g, k, j, CASE WHEN dd >= k THEN dd + 1 ELSE dd END d2
        FROM (SELECT sx.sid, g, k, j, 1 + floor(random() * 99)::int dd
              FROM sx, generate_series(1, 240) g, generate_series(1, 100) k, generate_series(1, 10) j) r0) q
  JOIN group_member ma ON ma.season_id = q.sid AND ma.group_tag = '#G' || q.g AND ma.player_tag = '#P' || q.g || '_' || q.k
  JOIN group_member md ON md.season_id = q.sid AND md.group_tag = '#G' || q.g AND md.player_tag = '#P' || q.g || '_' || q.d2
) z
ON CONFLICT DO NOTHING;

-- next-season history rows for season 0 -> season 1 (api), from the true rule
INSERT INTO player_season (player_tag, season_id, tier_id, trophies, placement, source)
SELECT player_tag, (SELECT sid FROM sx WHERE i = 1), CASE WHEN rk <= pn THEN tier + 1 WHEN rk > 85 THEN tier - 1 ELSE tier END, trophies, rk, 'api'
FROM (SELECT gm.player_tag, gm.trophies, lg.tier_id tier, row_number() OVER (PARTITION BY gm.group_tag ORDER BY gm.trophies DESC) rk,
             CASE lg.tier_id WHEN 105000026 THEN 50 WHEN 105000027 THEN 40 WHEN 105000028 THEN 30 WHEN 105000029 THEN 25 WHEN 105000030 THEN 25 WHEN 105000031 THEN 20 WHEN 105000032 THEN 20 ELSE 15 END pn
      FROM group_member gm JOIN league_group lg USING (season_id, group_tag) WHERE gm.season_id = (SELECT sid FROM sx WHERE i = 0)) t;
ANALYZE;
SELECT 'battles' k, count(*) FROM battle UNION ALL SELECT 'members', count(*) FROM group_member UNION ALL SELECT 'player_season', count(*) FROM player_season;
