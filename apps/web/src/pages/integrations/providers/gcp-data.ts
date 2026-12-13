/** Google Cloud fixture answers: connectors in every state the card draws, and the band's reads. */
import { encodePublicId, PublicIdPrefixes, V2GcpIntegration, V2GcpSetupScripts } from "@maple/domain/http/v2"
import { GcpResourcesResponse } from "@maple/domain/http"
import { DateTime, Number as Num, Schema, String as Str } from "effect"
import type { FleetRead } from "../../infra-integrations/model/gcp/data"
import type { LogVolume, RemovedConnector } from "../../infra-integrations/model/gcp/integration/gcp-schema"
import { INTEGRATIONS_NOW } from "../fixture-data"

type ConnectorEncoded = (typeof V2GcpIntegration.Encoded)["connectors"][number]

const iso = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(INTEGRATIONS_NOW, msAgo)))
const MIN = 60_000
const HOUR = Num.multiply(60, MIN)
const DAY = Num.multiply(24, HOUR)

export const gcpConnectorId = (n: number) =>
	encodePublicId(
		PublicIdPrefixes.gcpConnector,
		`00000000-0000-4000-8000-${Str.padStart(12, "0")(String(n))}`,
	)

/** A project connection, set up two days ago, logs and metrics arriving, with `fields` over it. */
export const gcpConnector = (n: number, fields: Partial<ConnectorEncoded> = {}): ConnectorEncoded => ({
	id: gcpConnectorId(n),
	object: "gcp_connector",
	scope_type: "project",
	scope_id: "acme-prod",
	project_id: "acme-prod",
	logs_enabled: true,
	metrics_enabled: true,
	security_enabled: false,
	created_at: iso(Num.multiply(2, DAY)),
	last_log_received_at: iso(Num.multiply(2, MIN)),
	last_log_error: null,
	applied_logs_enabled: true,
	applied_metrics_enabled: true,
	setup_reported_at: iso(Num.subtract(Num.multiply(2, DAY), Num.multiply(5, MIN))),
	last_metrics_received_at: iso(Num.multiply(4, MIN)),
	last_metrics_error: null,
	discovered_project_count: 1,
	last_resources_error: null,
	...fields,
})

export const gcpStatus = (
	connectors: ReadonlyArray<ConnectorEncoded>,
	metricsAvailable = true,
): V2GcpIntegration =>
	Schema.decodeSync(V2GcpIntegration)({
		object: "gcp_integration",
		metrics_available: metricsAvailable,
		connectors,
	})

/** Healthy: one project, logs and metrics arriving. */
export const GCP_HEALTHY = gcpStatus([gcpConnector(1)])

/** Logs only, nothing read yet: the band shows the log tiles alone. */
export const GCP_LOGS_ONLY = gcpStatus([
	gcpConnector(1, {
		metrics_enabled: false,
		applied_metrics_enabled: false,
		last_metrics_received_at: null,
	}),
])

/** Created a minute ago and never reported: nothing exists in Google Cloud as far as Maple knows. */
export const GCP_NOTHING_SEEN = gcpStatus([
	gcpConnector(1, {
		created_at: iso(MIN),
		applied_logs_enabled: null,
		applied_metrics_enabled: null,
		setup_reported_at: null,
		last_log_received_at: null,
		last_metrics_received_at: null,
		discovered_project_count: 0,
	}),
])

/** Created 40 minutes ago and never reported: the run step says what to check. */
export const GCP_STUCK = gcpStatus([
	gcpConnector(1, {
		created_at: iso(Num.multiply(40, MIN)),
		applied_logs_enabled: null,
		applied_metrics_enabled: null,
		setup_reported_at: null,
		last_log_received_at: null,
		last_metrics_received_at: null,
		discovered_project_count: 0,
	}),
])

/** Both capabilities failing: a rejected push and an unreadable scope. */
export const GCP_FAILING = gcpStatus([
	gcpConnector(1, {
		last_log_error: "PERMISSION_DENIED: the push service account lacks roles/pubsub.publisher",
		last_metrics_error: "Maple can't sign in as the read-only service account.",
		last_metrics_received_at: iso(Num.multiply(3, HOUR)),
	}),
])

/** Logs switched off since the last run: the sink is still in Google Cloud. */
export const GCP_CHANGES_PENDING = gcpStatus([gcpConnector(1, { logs_enabled: false })])

/** The script reported a minute ago and nothing has arrived. */
export const GCP_WAITING = gcpStatus([
	gcpConnector(1, {
		created_at: iso(Num.multiply(10, MIN)),
		setup_reported_at: iso(Num.multiply(9, MIN)),
		last_log_received_at: null,
		last_metrics_received_at: null,
	}),
])

/** Reported 30 minutes ago and silent since: overdue on both. */
export const GCP_OVERDUE = gcpStatus([
	gcpConnector(1, {
		created_at: iso(Num.multiply(40, MIN)),
		setup_reported_at: iso(Num.multiply(30, MIN)),
		last_log_received_at: null,
		last_metrics_received_at: null,
	}),
])

/** Three connections: a healthy project, a failing folder and an organization with a stale read. */
export const GCP_SEVERAL = gcpStatus([
	gcpConnector(1),
	gcpConnector(2, {
		scope_type: "folder",
		scope_id: "418823004211",
		project_id: "acme-observability",
		last_log_error: "Push rejected: the token audience doesn't match",
		discovered_project_count: 14,
		security_enabled: true,
	}),
	gcpConnector(3, {
		scope_type: "organization",
		scope_id: "998877665544",
		project_id: "acme-org-ops",
		logs_enabled: false,
		applied_logs_enabled: false,
		last_log_received_at: null,
		last_metrics_received_at: iso(Num.multiply(45, MIN)),
		discovered_project_count: 32,
		last_resources_error: "Cloud Asset API is disabled in acme-org-ops",
	}),
])

/** Cleaned up: the last run removed both, so only the disconnect is left. */
export const GCP_CLEANED = gcpStatus([
	gcpConnector(1, {
		logs_enabled: false,
		metrics_enabled: false,
		applied_logs_enabled: false,
		applied_metrics_enabled: false,
		last_log_received_at: iso(DAY),
		last_metrics_received_at: iso(DAY),
		setup_reported_at: iso(Num.multiply(20, MIN)),
	}),
])

/** No Maple service account in this deployment: metrics and security stay locked. */
export const GCP_NO_METRICS = gcpStatus(
	[
		gcpConnector(1, {
			metrics_enabled: false,
			applied_metrics_enabled: false,
			last_metrics_received_at: null,
		}),
	],
	false,
)

export const GCP_SCRIPTS: V2GcpSetupScripts = Schema.decodeSync(V2GcpSetupScripts)({
	object: "gcp_connector.setup_scripts",
	setup_script: "#!/usr/bin/env bash\nset -euo pipefail\ngcloud config set project acme-prod\necho done\n",
	cleanup_script: "#!/usr/bin/env bash\nset -euo pipefail\ngcloud pubsub topics delete maple-logs\n",
	push_endpoint: "https://ingest.maple.dev/v1/logpush/gcp/00000000-0000-4000-8000-000000000001",
	security_push_endpoint:
		"https://api.maple.dev/api/integrations/gcp/security/00000000-0000-4000-8000-000000000001",
	log_filter: 'NOT log_id("cloudaudit.googleapis.com/data_access")',
	maple_service_account_email: "collector@maple-prod.iam.gserviceaccount.com",
	terraform: 'resource "google_pubsub_topic" "maple" {\n  name = "maple-logs"\n}\n',
	alchemy: 'import { Topic } from "alchemy/gcp"\nexport const topic = await Topic("maple-logs")\n',
})

export const GCP_LOG_VOLUME: LogVolume = {
	total: 48_200,
	errors: 312,
	warnings: 1_904,
	hourly: Array.from({ length: 24 }, (_, index) =>
		Num.sum(1_600, Num.remainder(Num.multiply(index, 337), 900)),
	),
}

const RUN = "run.googleapis.com"

export const GCP_FLEET: ReadonlyArray<FleetRead> = [
	{
		service: "cloudRun",
		failed: false,
		points: [
			{
				keys: ["api", "acme-prod", "europe-west1"],
				metric: `${RUN}/request_count`,
				label: "",
				total: 9_200,
				samples: 24,
			},
			{
				keys: ["worker", "acme-prod", "europe-west1"],
				metric: `${RUN}/request_count`,
				label: "",
				total: 410,
				samples: 24,
			},
		],
	},
	{
		service: "cloudSql",
		failed: false,
		points: [
			{
				keys: ["acme-prod:orders", "acme-prod", "europe-west1"],
				metric: "cloudsql.googleapis.com/database/cpu/utilization",
				label: "",
				total: 12,
				samples: 24,
			},
		],
	},
	{ service: "gke", failed: true, points: [] },
]

export const GCP_INVENTORY = new GcpResourcesResponse({
	resources: [],
	total: 37,
	types: [
		{ assetType: "run.googleapis.com/Service", count: 6 },
		{ assetType: "sqladmin.googleapis.com/Instance", count: 2 },
		{ assetType: "pubsub.googleapis.com/Topic", count: 9 },
		{ assetType: "storage.googleapis.com/Bucket", count: 20 },
	],
	projects: ["acme-prod", "acme-staging"],
})

export const GCP_REMOVED: ReadonlyArray<RemovedConnector> = [
	{
		id: gcpConnectorId(7),
		label: "Project acme-legacy",
		hostProjectId: "acme-legacy",
		cleanupScript: "#!/usr/bin/env bash\ngcloud pubsub topics delete maple-logs\n",
		reported: true,
	},
	{
		id: gcpConnectorId(8),
		label: "Folder 1200",
		hostProjectId: "acme-ops",
		cleanupScript: "#!/usr/bin/env bash\necho cleanup\n",
		reported: false,
	},
]
