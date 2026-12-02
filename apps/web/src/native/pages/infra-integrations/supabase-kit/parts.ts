// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Supabase pages' shared pieces (Effect UI), as `supabase/connect`, `health` and `panel`: the
 * connect on-ramp, a project's health pill, and the panels' links, rows skeleton and load states.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { TextLink } from "@maple/views/kit/TextLink"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SUPABASE_BRAND, SUPABASE_NOT_CONFIGURED } from "../../../../page/infra-integrations/supabase/connect"
import { pillOf, type ProjectHealth } from "../../../../page/infra-integrations/supabase/health"
import { AppRoute, hrefOf } from "../../../../route"
import {
	IntegrationConnectCta,
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { valueOf } from "../../infra/kit/results"

const FEATURES = [
	{
		label: "Projects",
		title: "Projects in your organization",
		description: "Maple lists the projects in the connected organization and keeps the list current.",
	},
	{
		label: "Resources",
		title: "CPU, memory and disk",
		description: "Scraped every minute from each project's metrics endpoint. You pick which projects.",
	},
	{
		label: "Postgres",
		title: "Connections and transactions",
		description: "Backends, pooler clients, commits, rollbacks, cache hit ratio and database size.",
	},
]

/** The feature row and one way into the connect flow; a deployment without the OAuth app says so. */
export const SupabaseConnectCta = <M>(h: Html.H<M>, isConfigured: boolean) =>
	isConfigured
		? IntegrationConnectCta(h, {
				brand: SUPABASE_BRAND,
				features: FEATURES,
				hint: "Connect an organization, then pick the projects to collect metrics and logs from.",
				label: "Connect Supabase",
				href: hrefOf(AppRoute.SourcesNew({ search: { integration: "supabase" } })),
			})
		: IntegrationEmpty(h).children(
				IntegrationEmptyFeatures(h, FEATURES),
				IntegrationEmptyCard(h).children(
					IntegrationEmptyMedia(h, SUPABASE_BRAND),
					IntegrationEmptyHint(h, [SUPABASE_NOT_CONFIGURED]),
				),
			)

/** A health as its pill; a degraded one says why on hover. */
export const HealthPill = <M>(h: Html.H<M>, health: ProjectHealth) => {
	const pill = pillOf(health)
	return Badge(h, { variant: pill.variant, className: "shrink-0" })
		.attr("title", health._tag === "Degraded" ? health.reason : undefined)
		.children(pill.label)
}

export const PanelLink = <M>(h: Html.H<M>, href: string, label: string) =>
	TextLink(h, { size: "2xs", href, tone: "muted" }).children(`${label} →`)

export const PanelMeta = <M>(h: Html.H<M>, text: string, className?: string) =>
	h.span.class(cn(typographyClass({ size: "2xs", tone: "muted", numeric: true }), className)).children(text)

export const RowsLoading = <M>(h: Html.H<M>, count: number) =>
	h.div
		.attrs({ class: "space-y-3 p-4", "aria-busy": "true" })
		.children(...Arr.makeBy(count, () => Skeleton(h, { className: "h-4 w-full" })))

export const PanelEmpty = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M> | string>) =>
	h.div.class("p-4").children(EmptyMessage(h, {}).children(...children))

export const PanelError = <M>(h: Html.H<M>, failure: LoadFailure, title: string, onRetry: M) =>
	h.div.class("p-4").children(ErrorState(h, { failure, title, variant: "inline", onRetry }))

/** A read's panel body: rows while loading, the failure with a retry, else `render` (stale data stays). */
export const ResultBody = <A, M>(
	h: Html.H<M>,
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	options: Readonly<{
		rows: number
		failureTitle: string
		onRetry: M
		render: (data: A) => View.Content<M>
	}>,
) => {
	const stale = valueOf(result)
	return AsyncResult.matchWithError(result, {
		onInitial: () => RowsLoading(h, options.rows),
		onError: (failure) =>
			stale === null
				? PanelError(h, failure, options.failureTitle, options.onRetry)
				: options.render(stale),
		onDefect: (defect) => PanelError(h, toLoadFailure(defect), options.failureTitle, options.onRetry),
		onSuccess: ({ value }) => options.render(value),
	})
}
