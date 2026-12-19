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
