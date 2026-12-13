-- Existing error-only state writers omit history_json. Give them the empty history first.
ALTER TABLE "alert_rule_states" ALTER COLUMN "history_json" SET DEFAULT '[]';
--> statement-breakpoint
-- Preserve the exact single-tier interpretation of the old columns, including destination order.
UPDATE alert_rules
SET thresholds_json = jsonb_build_array(jsonb_build_object(
	'severity', severity,
	'value', threshold,
	'upper', threshold_upper,
	'recoveryValue', NULL,
	'destinationIds', destination_ids_json
))
WHERE thresholds_json IS NULL;
--> statement-breakpoint
-- A counter-only row represents trailing healthy ticks followed by breaches. Keep the same
-- suffix as appendTick (max of N, M and R). encodeTick stores warning as 2 and critical as 8.
-- After a switch to multiple tiers or N of M the counters cannot recover the window, so the
-- previous planner started over. Keep open incidents and signal episodes intact in both cases.
WITH policies AS (
	SELECT org_id, id,
		CASE WHEN jsonb_typeof(thresholds_json) = 'array'
			THEN jsonb_array_length(thresholds_json) = 1
				AND COALESCE(breaches_out_of, consecutive_breaches_required) <= consecutive_breaches_required
			ELSE false END AS replayable,
		GREATEST(consecutive_breaches_required, consecutive_healthy_required, breaches_out_of) AS capacity,
		CASE thresholds_json->0->>'severity' WHEN 'critical' THEN 8 ELSE 2 END AS breach
	FROM alert_rules
)
UPDATE alert_rule_states s
SET history_json = CASE WHEN p.replayable THEN to_jsonb(
		array_fill(0, ARRAY[GREATEST(0, LEAST(s.consecutive_healthy, p.capacity - s.consecutive_breaches))])
		|| array_fill(p.breach, ARRAY[GREATEST(0, LEAST(s.consecutive_breaches, p.capacity))])
	) ELSE '[]'::jsonb END,
	consecutive_healthy = CASE WHEN p.replayable THEN s.consecutive_healthy ELSE 0 END,
	consecutive_breaches = CASE WHEN p.replayable THEN s.consecutive_breaches ELSE 0 END
FROM policies p
WHERE s.org_id = p.org_id AND s.rule_id = p.id AND s.history_json IS NULL;
--> statement-breakpoint
-- No matching rule means no severity or policy to replay. Preserve the orphan's original counters.
UPDATE alert_rule_states SET history_json = '[]'::jsonb WHERE history_json IS NULL;
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_rule_states" ALTER COLUMN "history_json" SET NOT NULL;
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_rules" ALTER COLUMN "thresholds_json" SET NOT NULL;
