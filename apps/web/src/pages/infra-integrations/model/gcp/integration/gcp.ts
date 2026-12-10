import { GcpResourcesResponse } from "@maple/domain/http"
import { V2GcpSetupScripts } from "@maple/domain/http/v2"
import { GcpConnectorId } from "@maple/primitives"
import { gcpLogVolume } from "../usage"
import { parseWarehouseDateTime } from "@maple/query-client"
import { getCustomChartTimeSeries } from "@maple/web-data/warehouse/custom-charts"
import { Effect, Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { TimeWindow } from "../../../../../data/time-range"
import * as CopyButton from "@maple/views/kit/copy-button.helpers"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as Menu from "@maple/views/kit/menu.helpers"
import * as ToggleGroup from "@maple/views/kit/toggle-group.helpers"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"
import { FleetRead } from "../data"
import { ConfigureModel } from "./gcp-configure-schema"
import { LogVolume, RemovedConnector } from "./gcp-schema"

/** The hub's Google Cloud status read, which the sidebar shares (`IntegrationStatuses`). */
export const GCP_STATUS_READ = {
	name: "LoadIntegrationsGcpStatus",
	read: (refresh: boolean) => Effect.flatMap(IntegrationStatuses, (statuses) => statuses.gcp({ refresh })),
}

export const GcpCardModel = Schema.Struct({
	/** The band's 24h window, resolved from the page clock. */
	window: Schema.NullOr(TimeWindow),
	logVolume: KeyedSchema(LogVolume, LoadFailure),
	fleet: KeyedSchema(Schema.Array(FleetRead), LoadFailure),
	inventory: KeyedSchema(GcpResourcesResponse, LoadFailure),
	workloadFilter: ToggleGroup.Model,
	menus: Schema.Record(Schema.String, Menu.Model),
	/** The connection whose disconnect is being confirmed, and the delete in flight. */
	disconnectId: Schema.NullOr(GcpConnectorId),
	disconnectDialog: Dialog.Model,
	isDisconnecting: Schema.Boolean,
	/** The disconnect dialog's scripts, and its "Read the script" toggle. */
	scripts: KeyedSchema(V2GcpSetupScripts, LoadFailure),
	isScriptShown: Schema.Boolean,
	/** Kept in localStorage per org, and the entry being dismissed. */
	removed: Schema.Array(RemovedConnector),
	dismissingId: Schema.NullOr(Schema.String),
	dismissDialog: Dialog.Model,
	/** The cleanup scripts' copy buttons, by removed connection. */
	copies: Schema.Record(Schema.String, CopyButton.Model),
	configure: Schema.NullOr(ConfigureModel),
	/** Bumped on every open: a write's result only drives the wizard it was sent from. */
	configureOpens: Schema.Number,
	/** A create or save in flight outlives a close, so a reopened wizard cannot send a second. */
	pendingWrite: Schema.NullOr(Schema.Literals(["create", "update"])),
})

export type GcpCardModel = typeof GcpCardModel.Type

/** What marks a log entry as forwarded by this integration (`GCP_LOG_SOURCE`). */
const GCP_LOG_SOURCE = { key: "maple_ingest_source", value: "gcp-logpush" } as const

/** The 24h log volume this integration forwarded, by severity and hour (shared with the native card). */
export const readLogVolume = (window: TimeWindow) =>
	getCustomChartTimeSeries({
		data: {
			source: "logs",
			metric: "count",
			groupBy: "severity",
			startTime: window.startTime,
			endTime: window.endTime,
			bucketSeconds: 3600,
			filters: { resourceAttributeFilters: [{ ...GCP_LOG_SOURCE, mode: "equals" }] },
		},
	}).pipe(
		Effect.map((response) =>
			gcpLogVolume(
				response.data,
				parseWarehouseDateTime(window.startTime),
				parseWarehouseDateTime(window.endTime),
			),
		),
	)
