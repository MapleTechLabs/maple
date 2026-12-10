-- Restrict the ingest gateway's UPDATE privileges on sources and connector tables to the
-- health / bookkeeping columns it actually writes (`INGEST_GATEWAY_GRANTS`, roles.ts).
-- A compromised gateway can no longer rewrite key hashes, org ownership, allowed signals,
-- or connector secrets.
REVOKE UPDATE ON TABLE
	sources,
	cloudflare_logpush_connectors,
	gcp_connectors,
	aws_connections
FROM maple_ingest;
--> statement-breakpoint
GRANT UPDATE (last_used_at, last_rejected_at, last_rejection)
ON TABLE sources TO maple_ingest;
--> statement-breakpoint
GRANT UPDATE (last_received_at, last_error, updated_at)
ON TABLE cloudflare_logpush_connectors TO maple_ingest;
--> statement-breakpoint
GRANT UPDATE (
	last_received_at,
	last_error,
	updated_at,
	applied_logs_enabled,
	applied_metrics_enabled,
	setup_reported_at
)
ON TABLE gcp_connectors TO maple_ingest;
--> statement-breakpoint
GRANT UPDATE (stream_last_received_at, stream_last_error)
ON TABLE aws_connections TO maple_ingest;
