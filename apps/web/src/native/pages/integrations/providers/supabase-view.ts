// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Supabase's card view, as `view-supabase`: connect, then the organization's projects and switches. */
import type { Html } from "@effect/ui/html"
import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { INTEGRATION_FEATURES, type IntegrationFeatureId } from "@maple/domain/integration-features"
import { countLabel } from "@maple/ui/lib/format"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { SUPABASE_BRAND, SUPABASE_NOT_CONFIGURED } from "../../../../page/infra-integrations/supabase/connect"
import type { SupabaseSwitchKind } from "../../../../page/infra-integrations/supabase/integration/supabase"
import { featureAcross } from "../../../../page/infra-integrations/supabase/integration/supabase-features"
import { SUPABASE_LOGS_NOTE } from "../../../../page/infra-integrations/supabase/integration/view-supabase"
import { AppRoute, hrefOf } from "../../../../route"
import { IntegrationNotice } from "../../../kit/ConnectFlowParts"
import { FeatureList, FeaturePanel, type FeatureRow } from "../../../kit/FeatureList"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatusBadge } from "../../../kit/StatusBadge"
import {
	ConnectedIntegrationCard,
	DisconnectButton,
	IntegrationActions,
	IntegrationAlertNotice,
	IntegrationErrorNotice,
	IntegrationStatusCard,
} from "../detail/IntegrationCard"
import { disconnectStateOf, manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import { SupabaseCardMessage as Msg, type SupabaseCardModel } from "./supabase-model"
import { ProjectsTable, type SupabaseMetricsSlot } from "./supabase-rows"

type H = Html.H<Msg>
type Props = ProviderCardProps
type Status = SupabaseIntegrationStatus

/** The Features row's switch kind, by catalog id. */
const FEATURE_KIND = {
	metrics: "metrics",
	logs: "logs",
	logDrain: "drain",
} as const satisfies Record<IntegrationFeatureId<"supabase">, SupabaseSwitchKind>

/**
 * Each feature across the organization's projects: a switch sets it on every project. A titled panel
 * on the card, a plain list in the connect flow's Choose data step.
 */
export const Features = (
	h: H,
	props: Props,
	model: SupabaseCardModel,
	status: Status,
	place: "card" | "flow" = "card",
) => {
	const rows: ReadonlyArray<FeatureRow<Msg>> = Arr.map(INTEGRATION_FEATURES.supabase, (spec) => {
		const kind = FEATURE_KIND[spec.id]
		const across = featureAcross(model.pending, status.projects, kind)
		return {
			spec,
			isChecked: across.isChecked,
			isDisabled: across.isSaving || across.targets.length === 0,
			onToggle: Msg.ToggledFeature({ kind }),
			note: across.isSaving
				? { _tag: "Pending", text: "Saving" }
				: {
						_tag: "Info",
						text:
							across.blockedReason ??
							`${across.onCount} of ${countLabel(across.total, "project")}`,
					},
		}
	})
	return place === "card"
		? FeaturePanel(h, {
				idPrefix: "supabase-feature",
				rows,
				error: null,
				lockReason: manageLockOf(props),
			})
		: FeatureList(h, { idPrefix: "supabase-feature", rows, lockReason: manageLockOf(props) })
}

const Footer = (h: H) =>
	HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-4 gap-y-1 px-4 text-2xs text-muted-foreground",
	}).children(
		h.p.children(SUPABASE_LOGS_NOTE),
		h.a
			.attrs({
				href: hrefOf(AppRoute.InfraSupabase({ search: {} })),
				class: typographyClass({ hoverTone: "foreground", className: "shrink-0" }),
			})
			.children("View in Infrastructure"),
	)

const connectedView = (
	h: H,
	props: Props,
	model: SupabaseCardModel,
	metrics: SupabaseMetricsSlot,
	status: Status,
	nowMs: number,
) =>
	ConnectedIntegrationCard(h, {
		disconnect: {
			provider: "supabase",
			...disconnectStateOf<Msg>(props, {
				onClose: Msg.ClosedDisconnect(),
				onConfirm: Msg.ConfirmedDisconnect(),
			}),
		},
		brand: SUPABASE_BRAND,
		title: "Supabase",
		badge: status.revoked
			? StatusBadge(h, "revoked", { label: "Access revoked" })
			: StatusBadge(h, status.lastDiscoveryError !== null ? "needs-attention" : "connected"),
		summary: [
			status.organization === null ? "" : `${status.organization.name} · `,
			countLabel(status.projects.length, "project"),
			...(status.lastDiscoveryAt !== null
				? [
						" · ",
						RelativeTime(h, {
							value: status.lastDiscoveryAt,
							nowMs,
							timeZone: props.timeZone,
							prefix: "synced",
						}),
					]
				: []),
		],
		notice: status.revoked
			? IntegrationAlertNotice(
					h,
					"Supabase no longer accepts Maple's access, so discovery and metrics are paused. Reconnect to resume.",
				)
			: status.lastDiscoveryError !== null
				? IntegrationErrorNotice(h, "Last discovery failed: ", status.lastDiscoveryError)
				: null,
		actions: IntegrationActions(h, [
			status.revoked
				? Button(h, { size: "sm", isLoading: props.isStarting }, ["Reconnect"]).on(
						"click",
						Msg.ClickedConnect(),
					)
				: Button(h, { size: "sm", variant: "outline", isLoading: model.isSyncing }, [
						Icon(h, "ArrowRotateAnticlockwiseIcon"),
						"Sync now",
					]).on("click", Msg.ClickedSync()),
			DisconnectButton(h, { isPending: props.disconnect.isPending, onClick: Msg.ClickedDisconnect() }),
		]),
		table: VStack(h, { gap: "4" }).children(
			Features(h, props, model, status),
			ProjectsTable(h, model.pending, metrics, status, { nowMs, timeZone: props.timeZone }),
		),
		actionsAtEnd: true,
		footer: Footer(h),
	})

/** A source page whose organization was disconnected: the way back is the connect flow. */
const supabaseReconnect = (h: H, isConfigured: boolean) =>
	IntegrationNotice(h, {
		message: isConfigured ? "Supabase is not connected." : SUPABASE_NOT_CONFIGURED,
		action: isConfigured
			? LinkButton(
					h,
					{
						size: "sm",
						href: hrefOf(AppRoute.SourcesNew({ search: { integration: "supabase" } })),
					},
					["Reconnect"],
				)
			: undefined,
	})

export const supabaseCardView = (
	h: H,
	props: Props,
	model: SupabaseCardModel,
	status: Keyed<Status, LoadFailure>,
	metrics: SupabaseMetricsSlot,
) =>
	IntegrationStatusCard(h, status, {
		failureTitle: "Couldn't load the Supabase integration",
		onRetry: Msg.ClickedRetry(),
		render: (loaded) =>
			loaded.connected
				? connectedView(h, props, model, metrics, loaded, model.clockMs ?? props.nowMs)
				: supabaseReconnect(h, loaded.configured),
	})
