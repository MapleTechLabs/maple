// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Linear's card on `/integrations?integration=linear`, as `page/integrations/view-linear` and
 * `update-linear`: the connect card, then the workspace with its feature switches, each saved at once.
 */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LinearFeatureSettingsRequest, type LinearIntegrationStatus } from "@maple/domain/http"
import { INTEGRATION_FEATURES } from "@maple/domain/integration-features"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Schema } from "effect"
import {
	completedSwitches,
	FeatureSwitchesModel,
	initFeatureSwitches,
	shownSwitches,
	toggledSwitches,
} from "../../../../page/integrations/feature-switches"
import {
	LinearFeatureFlag,
	LinearFeatureSwitches,
	savedLinearFeatures,
} from "../../../../page/integrations/linear"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { providerBrand } from "../../../../page/kit/providers"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { FeaturePanel, type FeatureRow } from "../../../kit/FeatureList"
import { GatedControl } from "../../../kit/GatedControl"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { StatusBadge } from "../../../kit/StatusBadge"
import { LinearStatus } from "../../../queries/integrations"
import { keyedOf } from "../statuses"
import { ConnectedIntegrationCard, IntegrationStatusCard } from "../detail/IntegrationCard"
import {
	disconnectStateOf,
	manageLockOf,
	type ProviderCardEvent,
	ProviderCardEvents,
	ProviderCardProps,
} from "../detail/provider-card"

const BRAND = providerBrand("linear")

export const LinearCardMessage = UiSchema.TaggedEnum({
	ToggledFeature: { flag: LinearFeatureFlag },
	CompletedFeatures: { failure: Schema.NullOr(LoadFailure) },
	ClickedConnect: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
})
export type LinearCardMessage = typeof LinearCardMessage.Type

/** `linearFeatures` with only the toggled switch, so a stale tab never rewrites the others. */
export class SaveLinearFeatures extends Command.Service<SaveLinearFeatures>()(
	"integrations/SaveLinearFeatures",
	{
		args: { flag: LinearFeatureFlag, enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [LinearStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ flag, enabled }) =>
				client.integrations
					.linearFeatures({ payload: new LinearFeatureSettingsRequest({ [flag]: enabled }) })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/**
 * The save, answered once the status re-read it invalidates has landed: the switch shows the draft
 * until then, as the Foldkit card held it until the current answer.
 */
export const saveLinearFeatures = (flag: typeof LinearFeatureFlag.Type, enabled: boolean) =>
	SaveLinearFeatures.make({ flag, enabled }).pipe(
		Command.match({
			onSuccess: () => LinearCardMessage.CompletedFeatures({ failure: null }),
			onFailure: (failure) => LinearCardMessage.CompletedFeatures({ failure }),
		}),
		Command.afterRefetch("10 seconds"),
	)

export const LinearCardDef = Html.component({
	name: "LinearCard",
	props: ProviderCardProps,
	model: Schema.Struct({ features: FeatureSwitchesModel(LinearFeatureSwitches) }),
	message: LinearCardMessage,
	events: ProviderCardEvents,
	queries: {
		status: { query: LinearStatus, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof LinearCardDef.make>[0]
type Queries = Parameters<Parameters<typeof LinearCardDef.view>[0]>[0]["queries"]
type Props = ProviderCardProps
type Model = Parameters<Parameters<typeof LinearCardDef.view>[0]>[1]
type H = Html.H<LinearCardMessage>

const savedOf = (queries: Queries) => savedLinearFeatures(successOf(keyedOf(queries.status).data))

const update: Impl["update"] = {
	// A switch flips on screen at once and saves; a second toggle waits for the first save.
	ToggledFeature: ($, { flag }) => {
		const step = toggledSwitches($.model.features, savedOf($.queries), (switches) => ({
			...switches,
			[flag]: !switches[flag],
		}))
		const next = $.evolve({ features: step.state })
		return step.save === null ? next : next.run(saveLinearFeatures(flag, step.save[flag]))
	},
	// The re-read already landed: a success drops the draft, a failure puts the switch back too.
	CompletedFeatures: ($, { failure }) =>
		$.evolve({
			features: (features) => {
				const done = completedSwitches(features, failure?.message ?? null)
				return { ...done, draft: null }
			},
		}),
	ClickedConnect: ($) => $.emit(ProviderCardEvents.ClickedConnect()),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "linear" })),
}

const notConnected = (h: H, props: Props) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, [
			{
				label: "Alert issues",
				title: "One issue per rule",
				description:
					"A firing rule opens one Linear issue in the team you pick. Severity sets its priority.",
			},
			{
				label: "Updates",
				title: "Comments as it changes",
				description:
					"Firing again, a severity change or a resolve comments on the same issue. A closed issue reopens if the rule fires within 24 hours.",
			},
			{
				label: "Attribution",
				title: "Created by Maple",
				description: "Issues and comments show Maple as the author, not a teammate.",
			},
		]),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, BRAND),
			IntegrationEmptyHint(h, [
				"Linear destinations will appear here after connecting your workspace.",
			]),
			GatedControl(h, props, "integrations:manage", (isLocked) =>
				Button(
					h,
					{
						isDisabled: isLocked || props.isStarting || props.disconnect.isPending,
						isLoading: props.isStarting,
					},
					[Icon(h, "LinearIcon"), "Connect Linear"],
				).on("click", LinearCardMessage.ClickedConnect()),
			),
			IntegrationEmptyFooter(h, ["You'll authorize Maple in your Linear workspace."]),
		),
	)

const featureRows = (
	model: Model,
	status: LinearIntegrationStatus,
): ReadonlyArray<FeatureRow<LinearCardMessage>> => {
	const shown = shownSwitches(model.features, savedLinearFeatures(status))
	return Arr.map(INTEGRATION_FEATURES.linear, (spec) => {
		const flag = `${spec.id}Enabled` as const
		return {
			spec,
			isChecked: shown[flag],
			isDisabled: model.features.isSaving,
			onToggle: LinearCardMessage.ToggledFeature({ flag }),
		}
	})
}

const connectedCard = (h: H, props: Props, status: LinearIntegrationStatus) => {
	const busy = props.isStarting || props.disconnect.isPending
	return ConnectedIntegrationCard(h, {
		disconnect: {
			provider: "linear",
			...disconnectStateOf<LinearCardMessage>(props, {
				onClose: LinearCardMessage.ClosedDisconnect(),
				onConfirm: LinearCardMessage.ConfirmedDisconnect(),
			}),
		},
		brand: BRAND,
		title: "Linear",
		badge: status.revoked ? StatusBadge(h, "revoked") : StatusBadge(h, "connected"),
		titleWraps: false,
		summary: [
			status.revoked
				? "Linear rejected Maple's access, so incidents no longer open or update issues. Reconnect to resume."
				: "Maple opens one Linear issue per alert rule, then comments as it fires again, changes severity or resolves. Choose which of these it does below. Create a Linear destination to pick the team.",
		],
		summaryLayout: "tight",
		body:
			status.workspaceName !== null && status.workspaceName !== ""
				? [
						h.div
							.class("rounded-md bg-surface-sunken px-3 py-2 text-2xs text-muted-foreground")
							.children(
								h.div
									.class("[overflow-wrap:anywhere]")
									.children(
										"Workspace ",
										Typography(h, { tone: "foreground" }).children(status.workspaceName),
									),
							),
					]
				: [],
		actions: HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
			GatedControl(h, props, "integrations:manage", (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: status.revoked ? "default" : "outline",
						isDisabled: isLocked || busy,
						isLoading: props.isStarting,
					},
					["Reconnect"],
				).on("click", LinearCardMessage.ClickedConnect()),
			),
			GatedControl(h, props, "integrations:manage", (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: "outline",
						isDisabled: isLocked || busy,
						isLoading: props.disconnect.isPending,
					},
					["Disconnect"],
				).on("click", LinearCardMessage.ClickedDisconnect()),
			),
		),
	})
}

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	return IntegrationStatusCard(h, keyedOf(queries.status), {
		failureTitle: "Couldn't load the Linear integration",
		onRetry: LinearCardMessage.ClickedRetry(),
		render: (status) =>
			status.connected
				? VStack(h, { gap: "4" }).children(
						connectedCard(h, props, status),
						FeaturePanel(h, {
							idPrefix: "linear-feature",
							title: "What Maple does in Linear",
							rows: featureRows(model, status),
							error: model.features.error,
							lockReason: manageLockOf(props),
						}),
					)
				: notConnected(h, props),
	})
}

export const linearCardImpl: Impl = { init: ($) => $.set({ features: initFeatureSwitches }), update, view }

export const LinearCard = LinearCardDef.make(linearCardImpl)

export const mountLinearCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => LinearCard(h, { key: "linear-card", props, onEmit: onEvent })
