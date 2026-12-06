-- Aggregator v2: matched-prior count per group (a 'prior' basis needs >= 50% of members matched), nothing else.
-- Purely additive; derived tables only. expected_stars_model buckets are now clamped to [-12, 12] and bucket 99 holds the tier mean.
ALTER TABLE group_stats ADD COLUMN IF NOT EXISTS prior_n int;
