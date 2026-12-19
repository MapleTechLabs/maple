-- require_alert_tiers_and_history backfilled only SQL NULL tiers. Rules written before tiers could
-- also hold a JSON null, which passed the NOT NULL constraint and no reader decodes. Give them the
-- same single tier from the legacy columns, destination order included.
UPDATE alert_rules
SET thresholds_json = jsonb_build_array(jsonb_build_object(
	'severity', severity,
	'value', threshold,
	'upper', threshold_upper,
	'recoveryValue', NULL,
	'destinationIds', CASE WHEN jsonb_typeof(destination_ids_json) = 'array' THEN destination_ids_json ELSE '[]'::jsonb END
))
WHERE jsonb_typeof(thresholds_json) IS DISTINCT FROM 'array';
--> statement-breakpoint
-- The backend reads the legacy destinations too, and a JSON null there still rejects the rule.
-- Rebuild them from the tiers (every row has a tier array by now): the destination delete guard
-- reads this column, so it must keep naming every destination a tier routes to.
UPDATE alert_rules
SET destination_ids_json = COALESCE(
	(
		SELECT jsonb_agg(DISTINCT destination_id ORDER BY destination_id)
		FROM jsonb_array_elements(thresholds_json) AS tiers(tier)
		CROSS JOIN LATERAL jsonb_array_elements_text(
			CASE WHEN jsonb_typeof(tier -> 'destinationIds') = 'array'
				THEN tier -> 'destinationIds' ELSE '[]'::jsonb END
		) AS ids(destination_id)
	),
	'[]'::jsonb
)
WHERE jsonb_typeof(destination_ids_json) IS DISTINCT FROM 'array';
