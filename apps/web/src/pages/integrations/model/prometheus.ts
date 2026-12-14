import { Effect, Schema, Option } from "effect"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { MapleApiV2Client } from "../../../platform/api-clients"
import * as Field from "@maple/views/kit/field.helpers"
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
