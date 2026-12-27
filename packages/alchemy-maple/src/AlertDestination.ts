import { Record as Rec, Schema, String as Str, Option } from "effect"
import * as Effect from "effect/Effect"
import * as Config from "effect/Config"
import * as Redacted from "effect/Redacted"
import { deepEqual, isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { isOutput } from "alchemy/Output"
import { findManaged, refuseReplacingAdopted } from "./lifecycle"
import { listAll, MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"
import type { ExclusiveVariant } from "./variants"

/** A write-only channel secret: plain string or `Redacted` (recommended). */
type SecretInput = string | Redacted.Redacted

interface DestinationBaseProps {
	/**
	 * Adopt this existing `dest_…` destination instead of creating one. The API never returns
	 * credentials, so the ones declared here overwrite it. It cannot change after the first deploy.
	 */
	destinationId?: string
	/** Human-readable label for the destination. */
	name: string
	/** Whether the destination starts enabled. Defaults to `true`. */
	enabled?: boolean
}

/**
 * Alert destination props, discriminated on `type` — mirrors the v2
 * `POST /v2/alerts/destinations` body. Channel secrets are write-only:
 * the API never returns them, so drift on secret fields is detected from
 * prop changes only.
 */
type DestinationVariant =
	| (DestinationBaseProps & { type: "pagerduty"; integration_key: SecretInput })
	| (DestinationBaseProps & { type: "webhook"; url: string; signing_secret?: SecretInput })
	| (DestinationBaseProps & { type: "discord"; webhook_url: SecretInput })
	| (DestinationBaseProps & { type: "telegram"; bot_token: SecretInput; chat_id: string })
	/** A Google Chat space's incoming webhook URL. */
	| (DestinationBaseProps & { type: "google-chat"; webhook_url: SecretInput })
	/** A Teams channel's Workflows webhook URL (`*.environment.api.powerplatform.com`). */
	| (DestinationBaseProps & { type: "microsoft-teams"; webhook_url: SecretInput })
	/** An incident.io HTTP alert source: its config ID and secret token. */
	| (DestinationBaseProps & { type: "incident-io"; alert_source_config_id: string; token: SecretInput })
	| (DestinationBaseProps & { type: "email"; member_user_ids: string[] })
	/** A team in the Linear workspace connected on Maple's Integrations page. */
	| (DestinationBaseProps & { type: "linear"; team_id: string })
	/** A channel in a chat workspace linked in Maple (`chatw_…`). Changing the workspace replaces it. */
	| (DestinationBaseProps & { type: "chat"; workspace_id: string; channel_id: string })

export type AlertDestinationProps = ExclusiveVariant<DestinationVariant>

export type AlertDestination = Resource<
	"Maple.AlertDestination",
	AlertDestinationProps,
	{
		/** The `dest_…` public ID — reference it from `Maple.AlertRule` `destination_ids`. */
		destinationId: string
		name: string
		type: string
		enabled: boolean
		/**
		 * The non-secret channel handle (a Telegram chat ID, an incident.io alert source ID), or null.
		 * In the attributes so a change made outside IaC shows up as drift.
		 */
		channelLabel: string | null
	},
	never,
	Providers
>

/**
 * A notification channel (PagerDuty, incident.io, webhook, Discord, Telegram, Google Chat,
 * Microsoft Teams, workspace-member email, a Linear team or a linked chat workspace) that
 * `Maple.AlertRule`s deliver to. Linear and chat need the workspace connected in Maple first.
 *
 * @example
 * ```typescript
 * const oncall = yield* Maple.AlertDestination("oncall", {
 *   type: "pagerduty",
 *   name: "On-call PagerDuty",
 *   integration_key: Redacted.make(process.env.PAGERDUTY_ROUTING_KEY!),
 * })
 * ```
 */
export const AlertDestination = Resource<AlertDestination>("Maple.AlertDestination")

const WireDestination = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	type: Schema.String,
	enabled: Schema.Boolean,
	channel_label: Schema.NullOr(Schema.String),
	linear_team_id: Schema.optionalKey(Schema.String),
	chat_workspace_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeWireDestination = Schema.decodeUnknownEffect(WireDestination)

const unwrap = (value: SecretInput): string => (Redacted.isRedacted(value) ? Redacted.value(value) : value)

/** The create/update body: all declared props, secrets unwrapped. */
const desiredBody = (props: AlertDestinationProps): Record<string, unknown> => {
	const body: Record<string, unknown> = { type: props.type, name: props.name } satisfies Record<
		string,
		unknown
	>
	body.enabled = props.enabled ?? true
	switch (props.type) {
		case "pagerduty":
			body.integration_key = unwrap(props.integration_key)
			break
		case "webhook":
			body.url = props.url
			if (props.signing_secret !== undefined) body.signing_secret = unwrap(props.signing_secret)
			break
		case "discord":
		case "google-chat":
		case "microsoft-teams":
			body.webhook_url = unwrap(props.webhook_url)
			break
		case "incident-io":
			body.alert_source_config_id = Str.trim(props.alert_source_config_id)
			body.token = unwrap(props.token)
			break
		case "telegram":
			body.bot_token = unwrap(props.bot_token)
			body.chat_id = props.chat_id
			break
		case "email":
			body.member_user_ids = props.member_user_ids
			break
		case "linear":
			body.team_id = props.team_id
			break
		case "chat":
			body.workspace_id = props.workspace_id
			body.channel_id = props.channel_id
			break
	}
	return body
}

/** The API keeps a secret the body leaves out, so a signing secret removed from the props is cleared. */
const updateBody = (
	props: AlertDestinationProps,
	previous: AlertDestinationProps | undefined,
): Record<string, unknown> => ({
	// The workspace is only accepted on create.
	...Rec.filter(desiredBody(props), (_, key) => key !== "workspace_id"),
	...(props.type === "webhook" &&
	props.signing_secret === undefined &&
	previous?.type === "webhook" &&
	previous.signing_secret !== undefined
		? { signing_secret: "" }
		: undefined),
})

/**
 * Observable drift only — secrets are write-only, so the server can never
 * disagree with them; they change via prop changes (caught in `diff`).
 */
const drifted = (props: AlertDestinationProps, observed: typeof WireDestination.Type): boolean =>
	props.name !== observed.name ||
	(props.enabled ?? true) !== observed.enabled ||
	// The Linear team is not a secret, so a team changed outside IaC is drift like a rename.
	(props.type === "linear" && props.team_id !== observed.linear_team_id) ||
	// The alert source id comes back as `channel_label`; the token is write-only.
	(props.type === "incident-io" && Str.trim(props.alert_source_config_id) !== observed.channel_label)

const toAttributes = (observed: typeof WireDestination.Type) => ({
	destinationId: observed.id,
	name: observed.name,
	type: observed.type,
	enabled: observed.enabled,
	channelLabel: observed.channel_label,
})

export const AlertDestinationProvider = () =>
	Provider.effect(
		AlertDestination,
		Effect.gen(function* () {
			const api = yield* MapleApi
			const find = (props: AlertDestinationProps | undefined, deployed: string | undefined) =>
				findManaged(
					(id) =>
						api
							.get(`/v2/alerts/destinations/${encodeURIComponent(id)}`)
							.pipe(Effect.flatMap(decodeWireDestination)),
					MapleErrorTags.alertDestinationNotFound,
					props?.destinationId,
					deployed,
				)
			return {
				stables: ["destinationId" as const],
				diff: Effect.fn(function* ({ news, olds, output }) {
					if (isOutput(news) || Effect.isEffect(news) || Config.isConfig(news))
						// Replacing an adopted destination would delete it; `reconcile` checks it instead.
						return olds?.destinationId === undefined
							? ({ action: "replace" } as const)
							: undefined
					// `type` is immutable server-side — changing it replaces the destination.
					if (
						news.destinationId === undefined &&
						(output?.type ?? olds?.type) !== undefined &&
						(!isResolved(news.type) || news.type !== (output?.type ?? olds?.type))
					) {
						return { action: "replace" } as const
					}
					if (!isResolved(news)) return undefined
					if (
						news.destinationId === undefined &&
						news.type === "chat" &&
						olds?.type === "chat" &&
						news.workspace_id !== olds.workspace_id
					) {
						return { action: "replace" } as const
					}
					if (olds !== undefined && !deepEqual(olds, news, { stripNullish: true })) {
						return { action: "update", stables: ["destinationId"] } as const
					}
					return undefined
				}),
				reconcile: Effect.fn(function* ({ news, olds, output }) {
					let observed = yield* find(news, output?.destinationId)
					if (observed !== undefined && observed.type !== news.type) {
						return yield* refuseReplacingAdopted(observed.id, "type")
					}
					if (
						observed !== undefined &&
						news.type === "chat" &&
						(olds?.type === "chat"
							? news.workspace_id !== olds.workspace_id
							: // A raw UUID cannot be compared with the public ID the API returns.
								Str.startsWith("chatw_")(news.workspace_id) &&
								news.workspace_id !== observed.chat_workspace_id)
					) {
						return yield* refuseReplacingAdopted(observed.id, "workspace_id")
					}

					if (observed === undefined) {
						const created = yield* api.post("/v2/alerts/destinations", desiredBody(news))
						observed = yield* decodeWireDestination(created)
					} else if (
						drifted(news, observed) ||
						olds === undefined ||
						!deepEqual(olds, news, { stripNullish: true })
					) {
						// Write-only secrets must be pushed because they cannot be compared.
						const updated = yield* api.patch(
							`/v2/alerts/destinations/${observed.id}`,
							updateBody(news, olds),
						)
						observed = yield* decodeWireDestination(updated)
					}

					return toAttributes(observed)
				}),
				delete: Effect.fn(function* ({ output }) {
					yield* api
						.delete(`/v2/alerts/destinations/${output.destinationId}`)
						.pipe(Effect.catchTag(MapleErrorTags.alertDestinationNotFound, () => Effect.void))
				}),
				read: Effect.fn(function* ({ output, olds }) {
					const observed = yield* find(olds, output?.destinationId)
					return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(observed), toAttributes))
				}),
				list: Effect.fn(function* () {
					const items = yield* listAll(api, "/v2/alerts/destinations")
					return yield* Effect.forEach(items, (item) =>
						Effect.map(decodeWireDestination(item), toAttributes),
					)
				}),
			}
		}),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _alertDestinationCreateBody = desiredBody
