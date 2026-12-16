-- Derived layers v1 (strength of schedule, defense profile, promotion rules and cutoffs). All rebuildable from layers A/B/C + the aggregator's tables.
-- Written only by `npm run layers`. Never touched by ingestion.

-- One row per player and season. Defense columns come from the battles the player DEFENDED, SoS columns from the battles the player ATTACKED.
-- Trophies of everybody are FINAL trophies (the same proxy the expected-stars model uses).
CREATE TABLE IF NOT EXISTS player_season_profile (
  season_id bigint NOT NULL, player_tag text NOT NULL, tier_id int,
  -- defense
  defenses smallint, avg_stars_conceded real, three_star_conceded_rate real, hold_rate real,   -- hold = attacker got 0 stars
  avg_destruction_conceded real, expected_stars_conceded real, def_vs_expected real,           -- def_vs_expected > 0: conceded MORE stars than the matchup predicts (worse defense)
  avg_attacker_trophies real, avg_def_gain real, def_log_complete boolean,
  -- strength of schedule (who the player attacked)
  sos_attacks smallint, avg_opp_trophies real, avg_opp_diff real,                              -- avg_opp_diff = mean(opponent - own trophies)
  avg_opp_rank_pct real,                                                                       -- 0 = faced the top of the group, 1 = the bottom
  sos_delta real,                                                                              -- avg_opp_trophies minus what random opponents (excluding self) would average
  sos_z real,                                                                                  -- sos_delta / (group stddev / sqrt(attacks)): how unusual the draw was
  PRIMARY KEY (season_id, player_tag));

-- What the data says the promotion / demotion rule is, per season and tier (groups of exactly 100 members).
CREATE TABLE IF NOT EXISTS league_rules_empirical (
  season_id bigint NOT NULL, tier_id int NOT NULL, groups int, promote_n int, demote_n int,       -- counts per group of 100
  promote_basis text, demote_basis text,                                                           -- observed | carried (earlier season) | config (league_tier)
  known_share real,                                                                                -- share of members whose next-season tier is known
  PRIMARY KEY (season_id, tier_id));

-- Outcome by final rank inside the group (groups of 100). Sum over seasons for P(promote | tier, rank).
CREATE TABLE IF NOT EXISTS promotion_rank_stats (
  season_id bigint NOT NULL, tier_id int NOT NULL, rank int NOT NULL, n int, promoted int, stayed int, demoted int,
  PRIMARY KEY (season_id, tier_id, rank));

-- Per group: where the promotion line and the demotion line fell, and how contested they were.
CREATE TABLE IF NOT EXISTS group_cutoffs (
  season_id bigint NOT NULL, group_tag text NOT NULL, tier_id int, n int, promote_n int, demote_n int,
  promote_line int, promote_next int, promote_gap int, promote_tied boolean, promote_bubble smallint,  -- line = trophies of the last promoted rank, next = first rank outside
  demote_line int, demote_prev int, demote_gap int, demote_tied boolean, demote_bubble smallint,       -- line = trophies of the best demoted rank, prev = last safe rank
  PRIMARY KEY (season_id, group_tag));
