import { ScrapeTargetId } from "@maple/domain/http"
import { V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { Effect, Schema, Option } from "effect"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../platform/api-clients"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as Field from "@maple/views/kit/field.helpers"
import * as Menu from "@maple/views/kit/menu.helpers"
import * as Select from "@maple/views/kit/select.helpers"
import { AuthType } from "./prometheus-form-field"

/** The hub's scrape target read: every page of 100. */
export const SCRAPE_TARGETS_STATUS_READ = {
	name: "LoadIntegrationsScrapeTargets",
	read: (_refresh: boolean) =>
		Effect.flatMap(MapleApiV2Client, (client) =>
			collectV2Pages((cursor) =>
				client.scrapeTargets.list({
					query: {
						limit: 100,
						...Option.match(Option.fromUndefinedOr(cursor), {
							onNone: () => undefined,
							onSome: (cursor) => ({ cursor }),
						}),
					},
				}),
			),
		),
}

export const ScrapeForm = Schema.Struct({
	name: Field.Model,
	serviceName: Field.Model,
	url: Field.Model,
	interval: Field.Model,
	authType: AuthType,
	token: Field.Model,
	username: Field.Model,
	password: Field.Model,
})

export type ScrapeForm = typeof ScrapeForm.Type

/** A probe's answer in this visit: `error` is the scrape's failure, or the call's own. */
export const ProbeOutcome = Schema.Struct({ success: Schema.Boolean, error: Schema.NullOr(Schema.String) })

export type ProbeOutcome = typeof ProbeOutcome.Type

export const PrometheusCardModel = Schema.Struct({
	selectedId: Schema.NullOr(ScrapeTargetId),
	/** The selected target's latest 20 checks, re-read every 10 s. */
	checks: KeyedSchema(Schema.Array(V2ScrapeTargetCheck), LoadFailure),
	formDialog: Dialog.Model,
	editingId: Schema.NullOr(ScrapeTargetId),
	form: ScrapeForm,
	authSelect: Select.Model,
	isSaving: Schema.Boolean,
	deleteDialog: Dialog.Model,
	deleteId: Schema.NullOr(ScrapeTargetId),
	isDeleting: Schema.Boolean,
	/** The targets a probe or an enable toggle is in flight for. */
	probing: Schema.Array(ScrapeTargetId),
	toggling: Schema.Array(ScrapeTargetId),
	/** The last probe per target id, so the connect flow's status row can show it. */
	probes: Schema.Record(Schema.String, ProbeOutcome),
	menus: Schema.Record(Schema.String, Menu.Model),
})

export type PrometheusCardModel = typeof PrometheusCardModel.Type

export const hostnameOf = (value: string): string => (URL.canParse(value) ? new URL(value).host : value)

/** The form's payload (`auth_credentials` only when entered). */
export const SavePayload = Schema.Struct({
	name: Schema.String,
	scrape_interval_seconds: Schema.Number,
	service_name: Schema.NullOr(Schema.String),
	url: Schema.String,
	auth_type: AuthType,
	auth_credentials: Schema.optional(Schema.String),
})

export type SavePayload = typeof SavePayload.Type
