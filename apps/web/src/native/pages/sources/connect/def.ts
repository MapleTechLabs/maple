// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/new`'s component: props from the route, its reads, and what it derives from them. */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { V2Source } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { PushSourcePlatform } from "@maple/primitives"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SourcesNewSearch } from "../../../../route/search"
import { type DataIntegration, isDataIntegration } from "../../../../route/data-integrations"
import { nativePageProps } from "../../../context"
import { ReadDataSourcesFlag, ReadIntegrationsClock } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListSources } from "../../../queries/sources"
import { STATUS_QUERY } from "../../integrations/hub-messages"
import { grantsOf, hasDataSourcesOf } from "../../integrations/statuses"
import { ConnectMessage, ConnectModel, ReadCreatedSource } from "./messages"

export const ConnectProps = nativePageProps({
	search: SourcesNewSearch,
	/** Onboarding's drawer: no links away, Done closes it. */
	host: Schema.optionalKey(Schema.Literals(["page", "drawer"])),
})
export type ConnectProps = typeof ConnectProps.Type

/**
 * What the flow tells its host: leaving it (its first step's Back, the drawer's Done), a push source
 * made (its one-time token is on screen) and an integration connected.
 */
export const ConnectEvents = UiSchema.TaggedEnum({ Exited: {}, Created: {}, Connected: {} })
export type ConnectEvents = typeof ConnectEvents.Type

type Args = { readonly props: ConnectProps; readonly model: ConnectModel }

/** `?integration=` when it names a data integration and no push platform is picked. */
export const integrationOf = (props: Pick<ConnectProps, "search">): DataIntegration | null => {
	const raw = props.search.integration
	return props.search.platform === undefined && raw !== undefined && isDataIntegration(raw) ? raw : null
}

export const platformOf = (props: Pick<ConnectProps, "search">): PushSourcePlatform | null =>
	props.search.platform ?? null

const org = ({ props }: Args) => ({ orgId: props.context.orgId })
/** The picker's connected badges read every status, as the integrations hub does. */
const onPicker = (args: Args) =>
	platformOf(args.props) === null && integrationOf(args.props) === null ? org(args) : undefined

export const ConnectDef = Html.component({
	name: "SourcesConnectPage",
	props: ConnectProps,
	model: ConnectModel,
	message: ConnectMessage,
	events: ConnectEvents,
	queries: {
		// Self-hosted mode has no session and holds every permission; the drawer never reads them.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: Args) =>
				props.context.requiresSession && props.host !== "drawer"
					? { orgId: props.context.orgId }
					: undefined,
		},
		// The push form and an integration's step read it: Go live links to the source it made.
		list: {
			query: ListSources,
			args: (args: Args) => (onPicker(args) === undefined ? org(args) : undefined),
		},
		created: {
			query: ReadCreatedSource,
			args: ({ model }: Args) => (model.created === null ? undefined : { id: model.created.source.id }),
		},
		clock: { query: ReadIntegrationsClock, args: onPicker },
		cloudflare: { query: STATUS_QUERY.cloudflare, args: onPicker },
		railway: { query: STATUS_QUERY.railway, args: onPicker },
		vercel: { query: STATUS_QUERY.vercel, args: onPicker },
		planetscale: { query: STATUS_QUERY.planetscale, args: onPicker },
		planetscaleDatabases: { query: STATUS_QUERY.planetscaleDatabases, args: onPicker },
		gcp: { query: STATUS_QUERY.gcp, args: onPicker },
		aws: { query: STATUS_QUERY.aws, args: onPicker },
		supabase: { query: STATUS_QUERY.supabase, args: onPicker },
		linear: { query: STATUS_QUERY.linear, args: onPicker },
		github: { query: STATUS_QUERY.github, args: onPicker },
		searchConsole: { query: STATUS_QUERY.searchConsole, args: onPicker },
		fleet: { query: STATUS_QUERY.fleet, args: onPicker },
		chat: { query: STATUS_QUERY.chat, args: onPicker },
		scrapeTargets: { query: STATUS_QUERY.scrapeTargets, args: onPicker },
		dataSourcesFlag: {
			query: ReadDataSourcesFlag,
			args: (args: Args) => (args.props.context.requiresSession ? onPicker(args) : undefined),
		},
		// Only behind the org's `dataSources` flag: the API refuses everyone else with a 403.
		dataSources: {
			query: STATUS_QUERY.dataSources,
			args: ({ props, model, queries }) =>
				hasDataSourcesOf(props.context.requiresSession, queries.dataSourcesFlag)
					? onPicker({ props, model })
					: undefined,
		},
	},
})

export type ConnectQueries = Parameters<Parameters<typeof ConnectDef.view>[0]>[0]["queries"]

/** The viewer's grants, or `null` while the session's are still out. */
export const grantsOrNull = (
	props: ConnectProps,
	queries: ConnectQueries,
): ReadonlyArray<Policy.Permission> | null =>
	props.context.requiresSession && props.host !== "drawer" && !AsyncResult.isSuccess(queries.grants)
		? null
		: props.host === "drawer"
			? grantsOf(false, queries.grants)
			: grantsOf(props.context.requiresSession, queries.grants)

/** The polled source, else the one the create answered. */
export const latestOf = (model: ConnectModel, queries: ConnectQueries): V2Source | null =>
	model.created === null
		? null
		: AsyncResult.isSuccess(queries.created)
			? queries.created.value
			: model.created.source

export const isReceiving = (model: ConnectModel, queries: ConnectQueries): boolean =>
	(latestOf(model, queries)?.last_used_at ?? null) !== null

/** The sources the list read answered (none while it is out). */
export const sourcesOf = (queries: ConnectQueries): ReadonlyArray<V2Source> =>
	AsyncResult.isSuccess(queries.list) ? queries.list.value : []
