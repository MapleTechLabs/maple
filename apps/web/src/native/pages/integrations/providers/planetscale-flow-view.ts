// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** PlanetScale's Choose data and Go live steps and the flow's step switch (Effect UI). */
import type { Html } from "@effect/ui/html"
import type {
	V2PlanetScaleDatabaseList,
	V2PlanetScaleIntegration,
	V2PlanetScaleOrganizationList,
} from "@maple/domain/http/v2"
import { INTEGRATION_FEATURES } from "@maple/domain/integration-features"
import { countLabel } from "@maple/ui/lib/format"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { shownSwitches } from "../../../../page/integrations/feature-switches"
import { savedPlanetscaleFeatures } from "../../../../page/infra-integrations/planetscale/integration/planetscale"
import {
	derivePlanetScaleSetup,
	metricsAuthOf,
} from "../../../../page/infra-integrations/planetscale/setup-steps"
import {
	CHANGE_LATER_NOTE,
	connectionTabItem,
	FlowColumns,
	FlowRail,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import { FeatureList } from "../../../kit/FeatureList"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import type { FlowStage } from "../../sources/connect/flow"
import { manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import { flowPickerOf, hasUnsavedChoice, planetscaleChoice } from "./planetscale-flow"
import { ConnectButton, ConnectStep, DOCS } from "./planetscale-flow-steps"
import { PlanetscaleCardMessage as Msg, type PlanetscaleCardModel } from "./planetscale-model"
import { inventoryCountsOf } from "./planetscale-parts"
import { BranchFields, branchPreviewOf, OrgChoices } from "./planetscale-picker"

type H = Html.H<Msg>

export type PlanetscaleFlowInputs = Readonly<{
	stage: FlowStage
	props: ProviderCardProps
	model: PlanetscaleCardModel
	status: V2PlanetScaleIntegration | null
	databases: V2PlanetScaleDatabaseList | null
	organizations: Keyed<V2PlanetScaleOrganizationList, LoadFailure>
	nowMs: number
}>

const ChooseRail = (h: H, inputs: PlanetscaleFlowInputs, picker: PlanetscaleCardModel) => {
	const counts = inventoryCountsOf(inputs.databases)
	const preview = branchPreviewOf(picker, inputs.databases)
	const viaToken = inputs.status !== null && metricsAuthOf(inputs.status) === "service_token"
	return FlowRail(h, {
		eyebrow: "You are about to collect",
		items: [
			{
				icon: "PlanetScaleIcon",
				title: "Organization",
				detail: picker.selectedOrg ?? "Not picked yet",
			},
			{
				icon: "DatabaseIcon",
				title: "Databases",
				detail:
					counts === null
						? "Listed after the first inventory"
						: countLabel(counts.databases, "database"),
			},
			{
				icon: "BranchForkIcon",
				title: "Branches",
				detail: preview === null ? "Every branch" : `${preview.kept} of ${preview.total} matched`,
			},
			{
				icon: "ChartBarIcon",
				title: "Branch metrics",
				detail: viaToken ? "Scraped with the service token" : "Polled every 5 minutes",
			},
			{ icon: "ChartLineIcon", title: "Query insights", detail: "Every database in the organization" },
		],
		trust: "New branches that match the patterns are picked up on the next inventory refresh. Change any of this later from Edit data.",
		docs: DOCS,
	})
}

const ChooseStatus = (h: H, inputs: PlanetscaleFlowInputs, picker: PlanetscaleCardModel) => {
	const { status } = inputs
	if (picker.isSelecting) return StatusRow(h, { tone: "working", text: "Saving the selection…" })
	if (status === null || picker.selectedOrg === null)
		return StatusRow(h, { tone: "idle", text: "Pick the organization Maple collects from." })
	if (!status.connected || hasUnsavedChoice(picker, status))
		return StatusRow(h, { tone: "idle", text: "Save to apply the selection." })
	return StatusRow(h, {
		tone: "ok",
		text: `Collecting from ${status.organization ?? ""}: ${planetscaleChoice(status, inputs.databases)}.`,
	})
}

const FeatureChoice = (h: H, inputs: PlanetscaleFlowInputs, status: V2PlanetScaleIntegration) => {
	const features = inputs.model.features
	const shown = shownSwitches(features, savedPlanetscaleFeatures(status))
	return FeatureList(h, {
		idPrefix: "planetscale-choose",
		rows: Arr.map(INTEGRATION_FEATURES.planetscale, (spec) => {
			const flag = `${spec.id}Enabled` as const
			return {
				spec,
				isChecked: shown[flag],
				isDisabled: features.isSaving,
				onToggle: Msg.ToggledFeature({ flag }),
			}
		}),
		lockReason: manageLockOf(inputs.props),
	})
}

const ChooseStep = (h: H, inputs: PlanetscaleFlowInputs) => {
	const { status } = inputs
	const picker = flowPickerOf(inputs.model, status)
	const organizations = inputs.organizations.data
	const orgCount =
		AsyncData.isSuccess(organizations) || AsyncData.isRefreshing(organizations)
			? organizations.data.organizations.length
			: null
	const isBound = status !== null && status.connected
	const canSave =
		picker.selectedOrg !== null && (!isBound || (status !== null && hasUnsavedChoice(picker, status)))
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "PlanetScaleIcon", title: "Organization" }, [
				Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					orgCount !== null && orgCount > 1
						? `Your grant covers ${orgCount} organizations. One source watches one organization.`
						: "The organization this grant covers. One source watches one organization.",
				),
				OrgChoices(h, picker, inputs.organizations),
			]),
			StepCard(h, { icon: "BranchForkIcon", title: "Which branches?" }, [
				BranchFields(h, picker, inputs.databases),
				Button(h, { className: "w-fit", isDisabled: !canSave, isLoading: picker.isSelecting }, [
					isBound ? "Save" : "Start collecting",
				]).on("click", Msg.SubmittedOrganization()),
			]),
			StepCard(
				h,
				{ icon: "ChartBarIcon", title: "Choose what to collect", note: CHANGE_LATER_NOTE },
				status !== null && status.connected
					? [
							FeatureChoice(h, inputs, status),
							inputs.model.features.error !== null &&
								StatusRow(h, {
									tone: "error",
									text: `Couldn't save: ${inputs.model.features.error}`,
								}),
						]
					: [
							Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
								"Branch metrics and events are both on. Switch either off here once the organization is saved.",
							),
						],
			),
			ChooseStatus(h, inputs, picker),
		],
		ChooseRail(h, inputs, picker),
	)
}

const ShowsUpRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ServerIcon",
				title: "Infrastructure, PlanetScale",
				detail: "One row per database, health per branch",
			},
			{
				icon: "LayersIcon",
				title: "Service map",
				detail: "Databases linked to the services that query them",
			},
			connectionTabItem("Edit data, Reconnect, Disconnect"),
		],
		timeNote: "First metrics within 10 minutes",
		docs: DOCS,
	})

const LiveStep = (h: H, inputs: PlanetscaleFlowInputs) => {
	const { status } = inputs
	const setup =
		status === null || !status.connected
			? null
			: derivePlanetScaleSetup(status, inputs.nowMs, inventoryCountsOf(inputs.databases))
	const rows: ReadonlyArray<CheckRow<Msg>> =
		setup === null
			? [{ state: "waiting", title: "Waiting for PlanetScale's status" }]
			: Arr.map(setup.checks, (check) =>
					check.id === "access" && check.state === "failed"
						? { ...check, extra: ConnectButton(h, inputs.props, "Reconnect", "outline") }
						: check,
				)
	return FlowColumns(
		h,
		[
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; collection keeps running.",
				title: setup?.live === "healthy" ? "PlanetScale is live" : "Checking the connection",
				rows,
			}),
		],
		ShowsUpRail(h),
	)
}

export const PlanetscaleFlowView = (h: H, inputs: PlanetscaleFlowInputs) =>
	inputs.stage === "live"
		? LiveStep(h, inputs)
		: inputs.stage === "choose"
			? ChooseStep(h, inputs)
			: ConnectStep(h, inputs.props, inputs.model, inputs.status, inputs.databases)
