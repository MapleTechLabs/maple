/**
 * AWS's Connect step (Effect UI), as `view-flow-aws`: the account form with what to collect, then the
 * role stack's script while Maple watches for the role, then the deployed role.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2AwsConnection, V2AwsIntegration, V2AwsSetup } from "@maple/domain/http/v2"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import * as Field from "@maple/views/kit/Field"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Option } from "effect"
import {
	AWS_OPT_IN_MODULES,
	type AwsOptInModule,
	decodeCreateRequest,
	normalizeAccountId,
	offeredModule,
} from "../../infra-integrations/model/aws/integration/aws"
import { METRICS_SPEC, moduleSpec } from "../../infra-integrations/model/aws/integration/view-aws"
import { catalogEntry } from "../model/catalog"
import { isoMs } from "../model/derive"
import {
	CHANGE_LATER_NOTE,
	FlowColumns,
	FlowRail,
	type RailItem,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import { type FeatureRow, FeatureList } from "../../../kit/FeatureList"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ModuleList } from "./aws-features"
import { awsFlowConnection } from "./aws-flow"
import { AwsCardMessage as Msg, type AwsCardModel } from "./aws-model"
import { type Clock, roleName, SMALL } from "./aws-steps"
import { MethodSelect, SetupBody, SetupPanel } from "./aws-view"

type H = Html.H<Msg>

const DOCS_HREF = catalogEntry("aws").docsUrl
export const docs = (label: string) => (DOCS_HREF === undefined ? null : { label, href: DOCS_HREF })

const ACCOUNT_IDS: Field.FieldIds = {
	control: "aws-account-id",
	label: "aws-account-id-label",
	error: "aws-account-id-error",
	description: "aws-account-id-description",
}

/** A relative time for an ISO stamp, or null without one. */
export const at = (h: H, clock: Clock, iso: string | null, prefix: string) => {
	const value = isoMs(iso)
	return value === null ? null : RelativeTime(h, { value, ...clock, prefix })
}

export type AwsFlowInputs = Readonly<{
	model: AwsCardModel
	status: V2AwsIntegration | null
	setup: Keyed<V2AwsSetup, LoadFailure>
	clock: Clock
	lockReason: string | undefined
}>

/** The policy each opt-in module adds to the stack. */
const MODULE_POLICIES = {
	deploys: {
		icon: "RocketIcon",
		title: "Builds and deploys policy",
		detail: "Reads CodeBuild's own log groups, for failed builds. An EventBridge rule sends builds, pipeline runs and ECS deployments",
	},
	cost: {
		icon: "CircleDollarIcon",
		title: "Cost policy",
		detail: "Read-only billing access (spend, savings recommendations, data exports), attached to the role",
	},
	audit: {
		icon: "HistoryIcon",
		title: "Audit log policy",
		detail: "Read-only access to CloudTrail management events, attached to the role",
	},
	security: {
		icon: "ShieldCheckIcon",
		title: "Security policy",
		detail: "Read-only access to GuardDuty, Security Hub, Inspector and Access Analyzer findings, attached to the role",
	},
} as const satisfies Record<AwsOptInModule, RailItem>

/** `modules`: the opt-in modules the stack carries a policy for (asked for, or ticked on the form). */
const StackRail = (h: H, connection: V2AwsConnection | null, modules: ReadonlyArray<AwsOptInModule>) =>
	FlowRail(h, {
		eyebrow: "What the stack creates",
		items: [
			{
				icon: "KeyIcon",
				title: `IAM role ${connection === null ? "MapleIntegration" : roleName(connection)}`,
				detail: "Read-only: it cannot create, change or delete anything",
			},
			{
				icon: "FingerprintIcon",
				title: "OIDC provider",
				detail: `${connection?.oidc_issuer ?? "Maple's issuer"}, one per account, shared by every Maple connection to it`,
			},
			...Arr.map(modules, (module) => MODULE_POLICIES[module]),
			{
				icon: "LayersIcon",
				title: "One CloudFormation stack",
				detail: "In us-east-1. IAM is global, so the role reads every region. Metric streams go to the regions you pick on Go live",
			},
		],
		trust: "The role trusts only short-lived tokens Maple signs for this connection. Maple stores no access keys. Delete the stack to revoke access.",
		timeNote: "Takes about 2 minutes. Needs IAM admin in the account",
		docs: docs("Setup docs"),
	})

/** "Choose what to collect": the stream is scoped on Choose data; each module is a policy on the role. */
const CollectCard = (h: H, body: ReadonlyArray<View.Content<Msg>>) =>
	StepCard(h, { icon: "ChartBarIcon", title: "Choose what to collect", note: CHANGE_LATER_NOTE }, [
		h.p
			.class(SMALL)
			.children(
				"Metrics stream from the regions and services you pick on the next step. Each other switch adds a read-only policy to the role, so the stack carries it.",
			),
		...body,
	])

/** What the account sends: the metric stream (scoped next), then the opt-in modules, off until turned on. */
const NewModuleCard = (h: H, inputs: AwsFlowInputs) => {
	const { model } = inputs
	const rows: ReadonlyArray<FeatureRow<Msg>> = [
		{ spec: METRICS_SPEC, note: { _tag: "Info", text: "Picked on the next step" }, control: [] },
		...Arr.flatMap(AWS_OPT_IN_MODULES, (module) =>
			Option.match(offeredModule(inputs.status, module), {
				onNone: () => [],
				onSome: (info) => [
					{
						spec: moduleSpec(module, info),
						isChecked: model.newModules.includes(module),
						isDisabled: model.isCreating,
						onToggle: Msg.ToggledNewModule({ module }),
					},
				],
			}),
		),
	]
	return CollectCard(h, [FeatureList(h, { idPrefix: "aws-new", rows, lockReason: inputs.lockReason })])
}

const AccountForm = (h: H, inputs: AwsFlowInputs) => {
	const { model } = inputs
	const isValid = Option.isSome(
		decodeCreateRequest({ account_id: normalizeAccountId(model.accountId.value) }),
	)
	const state = Field.stateOf(model.accountId, model.createError !== null)
	return h.form
		.class(vstackClass({ gap: "2" }))
		.on("submit", Msg.SubmittedAccount())
		.children(
			Field.Field(h, { className: "items-stretch gap-2", state }).children(
				Field.FieldLabel(h, { ids: ACCOUNT_IDS, state }).children("AWS account ID"),
				HStack(h, { gap: "2", wrap: true }).children(
					Input(h, {
						id: ACCOUNT_IDS.control,
						className: "min-w-48 flex-1",
						controlClassName: typographyClass({ mono: true }),
						fieldState: state,
					})
						.attrs({ autocomplete: "off", placeholder: "123456789012", inputmode: "numeric" })
						.value(model.accountId.value)
						.on("input", ({ value }) => Msg.ChangedAccountId({ value }))
						.on("focus", Msg.FocusedAccountId())
						.on("blur", Msg.BlurredAccountId())
						.attrs({
							"aria-labelledby": ACCOUNT_IDS.label,
							"aria-invalid": model.createError === null ? undefined : "true",
						}),
					Button(h, { type: "submit", isDisabled: !isValid, isLoading: model.isCreating }, [
						"Build the role stack",
					]),
					inputs.status?.connections.length !== 0 &&
						Button(h, { variant: "outline", isDisabled: model.isCreating }, ["Cancel"]).on(
							"click",
							Msg.ClickedAddCancel(),
						),
				),
				model.createError === null
					? Field.FieldDescription(h, { ids: ACCOUNT_IDS, state }).children(
							"12 digits, from the account menu at the top right of the AWS console.",
						)
					: Field.FieldError(h, { ids: ACCOUNT_IDS, state })
							.attr("role", "alert")
							.children(model.createError),
			),
		)
}

const ROLE_CARD = {
	icon: "AwsIcon",
	title: "Deploy a read-only role",
	note: "Template in your cloud",
} as const

const NewAccount = (h: H, inputs: AwsFlowInputs) => [
	StepCard(h, ROLE_CARD, [
		h.p
			.class(SMALL)
			.children(
				"A CloudFormation stack creates one IAM role that trusts Maple through OIDC. Nothing is stored on our side.",
			),
		AccountForm(h, inputs),
	]),
	NewModuleCard(h, inputs),
	inputs.model.isCreating
		? StatusRow(h, { tone: "working", text: "Building the role stack for this account…" })
		: StatusRow(h, {
				tone: "idle",
				text: "Enter the account ID. Maple builds its stack, then watches for the role.",
			}),
]

const AccountLine = (h: H, connection: V2AwsConnection) =>
	HStack(h, { gap: "2", align: "center", wrap: true, className: "text-sm" }).children(
		Icon(h, "CircleCheckIcon", { size: 14, className: "text-severity-info" }),
		h.span.children("AWS account ID"),
		Typography(h, { mono: true }).children(connection.account_id),
		Button(h, { size: "sm", variant: "ghost" }, ["Change"]).on("click", Msg.ClickedAdd()),
	)

export const CheckButton = (h: H, model: AwsCardModel, connection: V2AwsConnection, label: string) =>
	Button(
		h,
		{
			size: "sm",
			variant: "outline",
			className: "w-fit",
			isLoading: Arr.some(model.checking, (entry) => entry.id === connection.id),
		},
		[label],
	).on("click", Msg.ClickedCheck({ id: connection.id }))

const WaitingForRole = (h: H, inputs: AwsFlowInputs, connection: V2AwsConnection) => {
	const { model } = inputs
	const isOpen = model.setupId === connection.id
	const checked = at(h, inputs.clock, connection.last_checked_at, "checked")
	return [
		StepCard(h, ROLE_CARD, [
			AccountLine(h, connection),
			HStack(h, { gap: "2", align: "center", justify: "between", wrap: true }).children(
				Heading(h, { level: 3, variant: "subsection" }).children(
					`Run the role stack in ${connection.account_id}`,
				),
				MethodSelect(h, model, "role"),
			),
			...(isOpen
				? SetupBody(h, model, connection, inputs.setup, "role")
				: [
						Button(h, { size: "sm", className: "w-fit" }, ["Show the role script"]).on(
							"click",
							Msg.ClickedSetup({ id: connection.id }),
						),
					]),
		]),
		connection.last_check_error !== null
			? StatusRow(
					h,
					{
						tone: "error",
						text: `Maple can't assume the role in ${connection.account_id}. ${connection.last_check_error}`,
						meta: checked ?? "",
					},
					[CheckButton(h, model, connection, "Check again")],
				)
			: isOpen
				? StatusRow(
						h,
						{
							tone: "working",
							text: `Waiting for the role in ${connection.account_id}. Maple checks every 10 seconds.`,
							meta: checked ?? "",
						},
						[CheckButton(h, model, connection, "Check now")],
					)
				: StatusRow(h, {
						tone: "idle",
						text: "Show the script and run it. Maple watches for the role while it is open.",
					}),
	]
}

const RoleDeployed = (h: H, inputs: AwsFlowInputs, connection: V2AwsConnection) => {
	const { model } = inputs
	const verified = at(h, inputs.clock, connection.verified_at, "")
	const modules =
		inputs.status === null
			? null
			: ModuleList(h, model, inputs.status, connection, inputs.lockReason, "flow")
	return [
		StepCard(h, { ...ROLE_CARD, title: "Read-only role deployed" }, [
			h.p
				.class(SMALL)
				.children(
					`Maple can read account ${connection.account_id}. Nothing else is created until Go live.`,
				),
			h.dl
				.class(
					"grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 rounded-md border border-border p-3 text-sm",
				)
				.children(
					h.dt.class("text-muted-foreground").children("Account"),
					h.dd.class(typographyClass({ mono: true })).children(connection.account_id),
					h.dt.class("text-muted-foreground").children("Role"),
					h.dd.class("font-mono text-xs [overflow-wrap:anywhere]").children(connection.role_arn),
				),
			Button(h, { size: "sm", variant: "outline", className: "w-fit" }, ["Connect another account"]).on(
				"click",
				Msg.ClickedAdd(),
			),
		]),
		// The same switches as the source's card: turning one on here is not lost on the way out.
		modules !== null &&
			CollectCard(h, [
				modules,
				// Deploying the stack changes nothing Maple sees until the role is checked again.
				...(model.setupId === connection.id
					? [
							SetupPanel(h, model, connection, inputs.setup),
							CheckButton(h, model, connection, "Check now"),
						]
					: []),
			]),
		StatusRow(h, {
			tone: "ok",
			text: `Role found. Maple assumed ${roleName(connection)} through OIDC.`,
			meta: verified ?? "",
		}),
	]
}

export const ConnectStep = (h: H, inputs: AwsFlowInputs) => {
	const { model, status } = inputs
	const flow = awsFlowConnection(model, status)
	const connection = flow._tag === "found" ? flow.connection : null
	const main =
		status === null || flow._tag === "loading"
			? [Skeleton(h, { className: "h-48 w-full rounded-lg" })]
			: !status.available
				? [
						StepCard(h, ROLE_CARD, []),
						StatusRow(h, {
							tone: "error",
							text: "AWS can't be connected on this Maple deployment yet.",
						}),
					]
				: connection === null
					? NewAccount(h, inputs)
					: connection.verified_at === null
						? WaitingForRole(h, inputs, connection)
						: RoleDeployed(h, inputs, connection)
	const policies = Arr.filter(AWS_OPT_IN_MODULES, (module) =>
		connection === null
			? Option.isSome(offeredModule(status, module)) && model.newModules.includes(module)
			: connection.modules.includes(module),
	)
	return FlowColumns(h, main, StackRail(h, connection, policies))
}
