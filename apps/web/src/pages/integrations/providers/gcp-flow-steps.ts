// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud's Connect and Choose data steps (Effect UI), as `view-flow-gcp`: the scope by ID and
 * how to apply the setup, then what to collect and the create. Go live is `gcp-flow-view`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import * as Field from "@maple/views/kit/Field"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	GCP_SCOPE_NAMES,
	gcpOverlapNote,
	gcpScopeLabel,
	isGcpProjectId,
	isGcpResourceNumber,
} from "../../infra-integrations/model/gcp/connector-state"
import { PRETTY_LINES } from "../../infra-integrations/model/gcp/integration/gcp-classes"
import {
	DOCS,
	PROJECT_ID_RULE,
	SCOPE_TYPES,
	SCOPES,
} from "../../infra-integrations/model/gcp/integration/gcp-configure-copy"
import type { SetupMethod } from "../../infra-integrations/model/gcp/integration/gcp-configure-schema"
import {
	CHANGE_LATER_NOTE,
	ChoiceTiles,
	FlowColumns,
	FlowRail,
	FoundChips,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import { RuledSection } from "../../../kit/ConnectFlowParts"
import { CollectFields } from "./gcp-configure-choose"
import { LogFilter } from "./gcp-configure-filter"
import { createRequestOf } from "./gcp-flow-update"
import { collectsLabel, scopeCheck } from "./gcp-flow"
import { type GcpConfigure, GcpCardMessage as Msg, type GcpDraft, type ScopeField } from "./gcp-model"
import { GcpCommand, SMALL } from "./gcp-parts"

type H = Html.H<Msg>

const METHODS = [
	{
		value: "script",
		title: "Cloud Shell script",
		tag: "Recommended",
		description: "Runs a gcloud script in Cloud Shell. You can read it before it runs. About a minute.",
	},
	{
		value: "manual",
		title: "Console steps",
		tag: null,
		description: "Create each resource yourself in the Google Cloud console. About 15 minutes.",
	},
	{
		value: "terraform",
		title: "Terraform",
		tag: null,
		description: "A maple.tf for the google provider, to review and apply from your repo.",
	},
	{
		value: "alchemy",
		title: "Alchemy",
		tag: null,
		description: "A maple.ts for alchemy/GCP, to review and deploy from your repo.",
	},
] as const satisfies ReadonlyArray<
	Readonly<{ value: SetupMethod; title: string; tag: string | null; description: string }>
>

const MethodChoice = (h: H, configure: GcpConfigure) =>
	RuledSection(h).children(
		Heading(h, { level: 3, variant: "subsection" }).children("How do you want to apply the setup?"),
		ChoiceTiles(
			h,
			Arr.map(METHODS, (method) => ({
				title: method.title,
				description: method.description,
				tag: method.tag ?? undefined,
				isSelected: configure.method === method.value,
				onSelect: Msg.ClickedMethod({ method: method.value }),
			})),
		),
	)

const idsOf = (control: string): Field.FieldIds => ({
	control,
	label: `${control}-label`,
	description: `${control}-description`,
	error: `${control}-error`,
})

const IdField = (
	h: H,
	draft: GcpDraft,
	options: Readonly<{
		field: ScopeField
		control: string
		label: string
		description: ReadonlyArray<View.Content<Msg> | string>
		placeholder: string
		isInvalid: boolean
		rule: string
	}>,
) => {
	const model = draft[options.field]
	const state = Field.stateOf(model, options.isInvalid)
	const ids = idsOf(options.control)
	const { field } = options
	return Field.Field(h, { className: "items-stretch gap-2", state }).children(
		Field.FieldLabel(h, { ids, state }).children(options.label),
		Field.FieldDescription(h, { ids, state, className: PRETTY_LINES }).children(...options.description),
		Field.FieldInput(h, { ids, state, className: "font-mono" })
			.attrs({ autocomplete: "off", spellcheck: "false", placeholder: options.placeholder })
			.value(model.value)
			.on("input", ({ value }) => Msg.ChangedScopeField({ field, value }))
			.on("focus", Msg.FocusedScopeField({ field }))
			.on("blur", Msg.BlurredScopeField({ field })),
		options.isInvalid &&
			Field.FieldError(h, { ids, state, className: PRETTY_LINES }).children(options.rule),
	)
}

/** A rule turns red once its field was left, not while the first characters are being typed. */
const ScopeFields = (h: H, draft: GcpDraft, existing: ReadonlyArray<V2GcpConnector>) => {
	const scope = SCOPES[draft.scopeType]
	const aggregated = draft.scopeType !== "project"
	const scopeId = Str.trim(draft.scopeId.value)
	const hostProjectId = Str.trim(draft.hostProjectId.value)
	const scopeIdInvalid =
		draft.scopeId.isTouched &&
		scopeId.length > 0 &&
		!(aggregated ? isGcpResourceNumber(scopeId) : isGcpProjectId(scopeId))
	const hostInvalid =
		draft.hostProjectId.isTouched &&
		aggregated &&
		hostProjectId.length > 0 &&
		!isGcpProjectId(hostProjectId)
	const overlap = gcpOverlapNote(draft.scopeType, existing)
	const selected = Num.ReducerMax.combine(0, SCOPE_TYPES.indexOf(draft.scopeType))
	return [
		VStack(h, { gap: "2" }).children(
			Heading(h, { level: 3, variant: "subsection" }).children("What should Maple watch?"),
			ToggleGroup(h, {
				label: "What should Maple watch?",
				values: [draft.scopeType],
				highlightedIndex: selected,
				onClick: (value) => Msg.PickedScopeType({ value }),
				onArrow: (index) => Msg.PickedScopeType({ value: SCOPE_TYPES[index] ?? draft.scopeType }),
				items: Arr.map(SCOPE_TYPES, (scopeType) => ({
					value: scopeType,
					label: GCP_SCOPE_NAMES[scopeType],
				})),
				variant: "outline",
				// Shrinks on a phone, where "Organization" otherwise runs past the card.
				itemClassName: "min-w-0 flex-1 px-1 text-sm sm:px-3",
				className: "w-full",
			}),
			h.p.class(SMALL).children(scope.description),
		),
		IdField(h, draft, {
			field: "scopeId",
			control: "gcp-scope-id",
			label: scope.idLabel,
			description: [
				scope.hint,
				" To list them, run ",
				GcpCommand(h, `configure-${draft.scopeType}`, scope.listCommand),
			],
			placeholder: scope.placeholder,
			isInvalid: scopeIdInvalid,
			rule: scope.idRule,
		}),
		aggregated &&
			IdField(h, draft, {
				field: "hostProjectId",
				control: "gcp-host-project-id",
				label: "Host project ID",
				description: [
					"Holds Maple's Pub/Sub topic and read-only service account. A project inside the ",
					Str.toLowerCase(GCP_SCOPE_NAMES[draft.scopeType]),
					" with billing enabled that won't be deleted.",
				],
				placeholder: "acme-observability",
				isInvalid: hostInvalid,
				rule: PROJECT_ID_RULE,
			}),
		overlap !== null &&
			Alert(h, { size: "sm", role: "note" }).children(
				Icon(h, "CircleInfoIcon", { size: 14 }),
				AlertDescription(h, PRETTY_LINES).children(overlap),
			),
	]
}

const ConnectRail = (h: H) =>
	VStack(h, { gap: "3" }).children(
		FlowRail(h, {
			eyebrow: "Which scope to pick",
			items: [
				{
					icon: "CubeIcon",
					title: "Project",
					detail: "One project. Its ID, like acme-prod, not the name or number.",
				},
				{
					icon: "FolderIcon",
					title: "Folder",
					detail: "Every project in it, including new ones. Digits only.",
				},
				{ icon: "LayersIcon", title: "Organization", detail: "Every project you own. Digits only." },
			],
			trust: "An ID can't be changed later. To watch a different scope, add another account from the source page.",
		}),
		FlowRail(h, {
			eyebrow: "Before you start",
			items: [
				{
					icon: "UserIcon",
					title: "Owner on the host project",
					detail: "Or the roles listed in the docs",
				},
				{
					icon: "ChartLineIcon",
					title: "Billing linked for metrics",
					detail: "Logs work without it",
				},
			],
			timeNote: "Takes about 3 minutes",
			docs: { label: "Setup docs", href: DOCS },
		}),
	)

const ConnectStatus = (h: H, draft: GcpDraft, connector: V2GcpConnector | null) => {
	if (connector !== null)
		return StatusRow(
			h,
			{ tone: "ok", text: `${gcpScopeLabel(connector)} is saved as a source. An ID can't be changed.` },
			[
				FoundChips(h, [
					{ label: connector.scope_id, detail: connector.scope_type },
					...(connector.scope_type === "project"
						? []
						: [{ label: connector.project_id, detail: "host" }]),
				]),
			],
		)
	const label = SCOPES[draft.scopeType].idLabel
	switch (scopeCheck(draft)) {
		case "empty":
			return StatusRow(h, {
				tone: "idle",
				text: `Enter the ${label}. Maple checks access when the setup runs.`,
			})
		case "bad-id":
			return StatusRow(h, { tone: "error", text: `That doesn't look like a ${label}.` })
		case "bad-host":
			return StatusRow(h, {
				tone: Str.trim(draft.hostProjectId.value) === "" ? "idle" : "error",
				text: `${label} looks right. Waiting for a valid host project ID.`,
			})
		case "ready":
			return StatusRow(h, {
				tone: "ok",
				text: `${label} looks right. Maple checks access when the setup runs.`,
			})
	}
}

export type GcpStepInputs = Readonly<{
	draft: GcpDraft
	configure: GcpConfigure
	connector: V2GcpConnector | null
	connectors: ReadonlyArray<V2GcpConnector>
	metricsAvailable: boolean
}>

export const ConnectStep = (h: H, inputs: GcpStepInputs) =>
	FlowColumns(
		h,
		[
			StepCard(h, { icon: "GoogleCloudMonoIcon", title: "Enter what Maple should watch" }, [
				...(inputs.connector === null ? ScopeFields(h, inputs.draft, inputs.connectors) : []),
				MethodChoice(h, inputs.configure),
			]),
			ConnectStatus(h, inputs.draft, inputs.connector),
		],
		ConnectRail(h),
	)

const ChooseRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: [
			{
				icon: "UnorderedListIcon",
				title: "Google Cloud's logs",
				detail: "Request and managed-service logs, and admin activity for the audit log",
			},
			{
				icon: "ServerIcon",
				title: "Workloads, no agents",
				detail: "Cloud Run, GKE, Compute Engine, Cloud SQL and more",
			},
			{
				icon: "ClockIcon",
				title: "Every 5 minutes",
				detail: "Metrics and the resource list, read-only",
			},
		],
		trust: "Maple gets a read-only service account and a log sink, nothing else. Disconnect gives you the matching cleanup script.",
		docs: { label: "Docs", href: DOCS },
	})

export const ChooseStep = (h: H, inputs: GcpStepInputs) => {
	const { draft, configure, connector } = inputs
	if (connector !== null)
		return FlowColumns(
			h,
			[
				connector.logs_enabled &&
					StepCard(h, { icon: "LayersIcon", title: "Which logs to forward" }, [
						LogFilter(h, configure, connector.applied_logs_enabled === true, undefined),
					]),
				StatusRow(h, {
					tone: "ok",
					text: `Saved: ${collectsLabel(connector)}. Change what it collects later with Edit data on the source page.`,
				}),
			],
			ChooseRail(h),
		)
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "ChartBarIcon", title: "Choose what to collect", note: CHANGE_LATER_NOTE }, [
				CollectFields(h, {
					flags: draft.newFlags,
					metricsAvailable: inputs.metricsAvailable,
					logFilter: LogFilter(h, configure, false, undefined),
				}),
				Button(
					h,
					{
						className: "w-fit",
						isLoading: draft.isCreating,
						isDisabled: Option.isNone(createRequestOf(draft)),
					},
					["Create connection"],
				).on("click", Msg.SubmittedCreate()),
			]),
			draft.isCreating
				? StatusRow(h, { tone: "working", text: "Creating the connection…" })
				: draft.createError !== null
					? StatusRow(h, { tone: "error", text: draft.createError })
					: StatusRow(h, {
							tone: "idle",
							text: "Nothing changes in Google Cloud yet. Creating the connection saves it as a source and prepares its setup.",
						}),
		],
		ChooseRail(h),
	)
}
