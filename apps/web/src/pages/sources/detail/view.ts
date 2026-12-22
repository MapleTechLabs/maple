/** `/sources/$sourceId`'s view (Effect UI), as the Foldkit source page's `view`. */
import type { Html } from "effect/ui/html"
import type { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Alert, AlertTitle } from "@maple/views/kit/Alert"
import { TextLink } from "@maple/views/kit/TextLink"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { encodeJson } from "@maple/views/data/request-key"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import type { SourceTab } from "../../../route/search"
import { platformMeta } from "../model/kit/platforms"
import { focusIdOf, hasToken, integrationPlatformOf, sourceHref } from "../model/kit/shared"
import { ingestionHref } from "../../settings/ingest-rule/hrefs"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle } from "../../../kit/DetailHeader"
import { UnderlineTabLabel, UnderlineTabLink, UnderlineTabStrip } from "../../../kit/LinkTabStrip"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { PlatformTile, SourceStatusBadge } from "../../../kit/SourceParts"
import { SetupPanel } from "../SetupPanel"
import { canManageOf, foundOf, grantsOf, shownTabsOf, SourceDetailDef, sourceIdOf, tabOf } from "./def"
import type { SourceDetailModel, SourceDetailProps } from "./def"
import { SourceDetailMessage as Msg } from "./messages"
import { SettingsTab } from "./SettingsTab"
import { SourceConnection } from "./SourceConnection"
import { type ActionChild, IntegrationActions, LockedSourceActions, SourceActions } from "./view-actions"
import { OverviewTab } from "./view-overview"

type H = Html.H<Msg>
type Queries = Parameters<Parameters<typeof SourceDetailDef.view>[0]>[0]["queries"]

const SOURCES_HREF = hrefOf(AppRoute.Sources({ search: {} }))
const TAB_LABELS = {
	overview: "Overview",
	setup: "Setup",
	connection: "Connection",
	settings: "Settings",
} as const

const NotFound = (h: H) =>
	ResourceNotFound(h, {
		title: "Source not found",
		description: "It may have been deleted, or the link is wrong.",
		back: { href: SOURCES_HREF, label: "Back to sources" },
	})

const Loading = (h: H) =>
	VStack(h, { gap: "3" }).children(
		Skeleton(h, { className: "h-10 w-72" }),
		Skeleton(h, { className: "h-40 w-full" }),
	)

/** Links, so the open tab is in the URL; the overview drops `tab`. */
const Tabs = (h: H, shown: ReadonlyArray<SourceTab>, source: V2Source, active: SourceTab) =>
	UnderlineTabStrip(h, "Source sections").children(
		...Arr.map(shown, (tab) => {
			const isActive = tab === active
			return UnderlineTabLink(h, {
				href: sourceHref(source, tab),
				isCurrent: isActive,
				isLinkActive: isActive,
			})
				.key(tab)
				.attrs({
					role: "tab",
					"aria-selected": isActive ? "true" : "false",
					"aria-current": isActive ? "page" : undefined,
				})
				.children(UnderlineTabLabel(h, TAB_LABELS[tab]))
		}),
	)

/** The one-time token after a roll, above whichever tab is open. */
const RolledBanner = (h: H, secret: string) =>
	Panel(h, { padded: true, className: "gap-3" }).children(
		Alert(h, { variant: "ok" }).children(
			AlertTitle(h).children(
				"Token rolled. Copy it now, it won't be shown again. The old one stops working within a minute.",
			),
		),
		CopyableField(h, { id: "source-rolled-token", value: secret, copyLabel: "Source token" }),
	)

type Ctx = Readonly<{
	props: SourceDetailProps
	model: SourceDetailModel
	queries: Queries
	source: V2Source
	parts: DetailParts
}>

const connectionProps = (ctx: Ctx, part: "card" | "actions") => {
	const platform = integrationPlatformOf(ctx.source)
	return platform === null
		? null
		: {
				integration: platform,
				part,
				orgId: ctx.props.context.orgId,
				timeZone: ctx.props.context.timeZone,
				nowMs: ctx.model.nowMs ?? 0,
				grants: grantsOf(ctx.props, ctx.queries.grants) ?? [],
				focusId: focusIdOf(ctx.source),
				requestsRemoval: part === "card" && ctx.model.removing,
			}
}

const Connection = (h: H, ctx: Ctx, part: "card" | "actions") => {
	const props = connectionProps(ctx, part)
	return props === null
		? null
		: SourceConnection(h, {
				key: `source-connection-${part}`,
				props,
				onEmit: (event) => Msg.GotConnectionEvent({ event }),
			})
}

const DetailActions = (h: H, children: ReadonlyArray<ActionChild>) =>
	HStack(h, { gap: "2", align: "center" }).children(...children)

/**
 * Token sources take their own actions; an integration source pauses and deletes beside its
 * integration's. Pause and delete need `sources:manage`; the integration's need `integrations:manage`.
 */
const HeaderActions = (h: H, ctx: Ctx) => {
	const { source, model } = ctx
	if (source.is_default) return undefined
	const grants = grantsOf(ctx.props, ctx.queries.grants)
	// Until the grants answer, nothing shows: a locked row that then unlocks would flash.
	const isLocked = grants !== null && !canManageOf(grants)
	if (hasToken(source)) {
		if (canManageOf(grants)) return DetailActions(h, SourceActions(h, model, source))
		return isLocked ? DetailActions(h, LockedSourceActions(h, source, true)) : undefined
	}
	const connection =
		grants !== null && Policy.can(grants, "integrations:manage") ? Connection(h, ctx, "actions") : null
	if (canManageOf(grants)) return DetailActions(h, IntegrationActions(h, model, source, connection))
	const own = isLocked ? LockedSourceActions(h, source, false) : []
	const all: ReadonlyArray<ActionChild> = connection === null ? own : [...own, connection]
	return all.length === 0 ? undefined : DetailActions(h, all)
}

const SetupBody = (h: H, ctx: Ctx) => {
	const { source, model } = ctx
	if (source.is_default)
		return Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
			"The default source receives everything sent with your organization's ingest keys. Setup steps are on the ",
			TextLink(h, { href: ingestionHref(), tone: "foreground", isUnderlined: true }).children(
				"Ingestion",
			),
			" page.",
		)
	const revealed =
		model.revealed !== null && model.revealed.sourceId === source.id ? model.revealed.secret : null
	return h.div.class("max-w-3xl").children(
		SetupPanel(h, {
			key: `source-setup-${source.id}`,
			props: {
				platform: source.platform,
				name: source.name,
				token: revealed,
				keyPrefix: source.key_prefix,
				idPrefix: "source-setup",
			},
		}),
	)
}

/** The tab components the page mounts; tests and the lab pass seeded ones. */
export type DetailParts = Readonly<{ Settings: typeof SettingsTab }>

const DEFAULT_PARTS: DetailParts = { Settings: SettingsTab }

/** Rebuilds the form when what it edits changed; a pause or a rolled token keeps the draft. */
export const settingsKeyOf = (source: V2Source): string =>
	`source-settings-${source.id}-${encodeJson([
		source.name,
		source.description,
		source.allowed_signals,
		source.rate_limit_rps,
		source.resource_attributes,
		source.expires_at,
	])}`

const SettingsBody = (h: H, ctx: Ctx) => {
	const grants = grantsOf(ctx.props, ctx.queries.grants)
	// Settings waits for the grants: an engineer gets the form, a member the overview.
	if (grants === null || !canManageOf(grants)) return Loading(h)
	const { source } = ctx
	return ctx.parts.Settings(h, {
		key: settingsKeyOf(source),
		props: {
			source,
			orgId: ctx.props.context.orgId,
			grants,
			nowMs: ctx.model.nowMs ?? 0,
			timeZone: ctx.props.context.timeZone,
			busy: ctx.model.busy,
		},
		onEmit: (event) =>
			event._tag === "ClickedPause"
				? Msg.ClickedPauseUntilResumed()
				: event._tag === "ClickedResume"
					? Msg.ClickedResume()
					: Msg.ClickedDelete(),
	})
}

const Found = (h: H, ctx: Ctx, nowMs: number) => {
	const { source, props, queries, model } = ctx
	const timeZone = props.context.timeZone
	const grants = grantsOf(props, queries.grants)
	const tab = tabOf(props, source, queries.grants)
	const theme =
		AsyncResult.isSuccess(queries.chartRuntime) && AsyncResult.isSuccess(queries.themeColors)
			? queries.themeColors.value
			: null
	const rolled =
		model.revealed !== null && model.revealed.sourceId === source.id ? model.revealed.secret : null
	return DashboardPage(
		h,
		{
			titleContent: DetailTitle(h, {
				kind: [
					"Source",
					platformMeta(source.platform).label,
					source.is_default
						? "Default"
						: integrationPlatformOf(source) === null
							? null
							: "Integration",
				],
				title: [source.name],
				adornment: PlatformTile(h, platformMeta(source.platform), "sm"),
				meta: [
					SourceStatusBadge(h, source, { nowMs, timeZone }),
					...(source.key_prefix === null
						? []
						: [
								Typography(h, { size: "xs", tone: "muted", mono: true }).children(
									source.key_prefix,
									"…",
								),
							]),
				],
			}),
			actions: HeaderActions(h, ctx),
			tabs: Tabs(h, shownTabsOf(grants, source), source, tab),
			gap: "md",
		},
		[
			rolled === null ? null : RolledBanner(h, rolled),
			tab === "overview"
				? OverviewTab(h, {
						source,
						usage: queries.usage,
						grants,
						timeZone,
						nowMs,
						chart: model.chart,
						theme,
					})
				: null,
			tab === "setup" ? SetupBody(h, ctx) : null,
			// The card under one column, as the Foldkit `cardEmbed` drew it.
			tab === "connection"
				? VStack(h, { gap: "4" }).children(Connection(h, ctx, "card") ?? Loading(h))
				: null,
			tab === "settings" ? SettingsBody(h, ctx) : null,
		],
	)
}

/** The page under one `display: contents` root, as the Foldkit page's (which held its theme Mount). */
export const SourceDetailView = (
	h: H,
	model: SourceDetailModel,
	props: SourceDetailProps,
	queries: Queries,
	parts: DetailParts = DEFAULT_PARTS,
) => h.div.class("contents").children(Body(h, model, props, queries, parts))

const Body = (
	h: H,
	model: SourceDetailModel,
	props: SourceDetailProps,
	queries: Queries,
	parts: DetailParts,
) => {
	if (Option.isNone(sourceIdOf(props))) return DashboardPage(h, {}, [NotFound(h)])
	const failed = (failure: ReturnType<typeof toLoadFailure>) =>
		DashboardPage(h, {}, [
			ErrorState(h, { failure, title: "Couldn't load this source", onRetry: Msg.ClickedRetry() }),
		])
	return AsyncResult.matchWithError(queries.list, {
		onInitial: () => DashboardPage(h, {}, [Loading(h)]),
		onError: (failure) => failed(failure),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: () => {
			const source = foundOf(props, queries.list)
			if (source === null) return DashboardPage(h, {}, [NotFound(h)])
			return model.nowMs === null
				? DashboardPage(h, {}, [Loading(h)])
				: Found(h, { props, model, queries, source, parts }, model.nowMs)
		},
	})
}
