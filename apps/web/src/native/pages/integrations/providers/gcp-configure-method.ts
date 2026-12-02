// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Method step and the Set up step without the script, as `view-gcp-configure-method` and
 * `-method-choice`: how to apply (script, console, Terraform or Alchemy), then the console steps
 * or the file, what to delete by hand, and what Maple has confirmed.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { gcpSetupPlan } from "@maple/domain/gcp"
import type { V2GcpConnector, V2GcpSetupScripts } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { Radio, RadioGroup, type RadioGroupConfig, labelId } from "@maple/views/kit/RadioGroup"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import { gcpLogFilterChoice, gcpNothingSeen } from "../../../../page/infra-integrations/gcp/connector-state"
import { MANUAL_DOCS } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import type { SetupMethod } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { filterShort } from "../../../../page/infra-integrations/gcp/integration/view-gcp-configure-filter"
import { gcpManualSteps } from "../../../../page/infra-integrations/gcp/setup-steps"
import { toolMark } from "../../../../page/kit/tool-marks"
import { ConfigureFooter, ConfigureHeader, ConfigurePanel } from "./gcp-configure-choose"
import { CodeBody, RemovalSection } from "./gcp-configure-code"
import { RunSummary } from "./gcp-configure-run"
import { RunStatus } from "./gcp-configure-status"
import { FooterNote, GCP_TITLE, LoadFailureRow, type ScriptFailure, SMALL } from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"
import { ManualSteps } from "./gcp-setup-methods"

type H = Html.H<Msg>
type Children = ReadonlyArray<View.Content<Msg> | string>
type Row = "script" | "manual" | "code"

const METHODS = [
	{
		value: "script",
		title: "Cloud Shell script",
		badge: "Recommended",
		description: "Runs a gcloud script in Cloud Shell. You can read it before it runs. About a minute.",
	},
	{
		value: "manual",
		title: "Manual setup",
		badge: null,
		description: "Create each resource yourself in the Google Cloud console. About 15 minutes.",
	},
	{
		value: "code",
		title: "Infrastructure as code",
		badge: null,
		description: "Generate Terraform or Alchemy config to review and apply from your own repo.",
	},
] as const

const HINTS = { terraform: "maple.tf for the google provider", alchemy: "maple.ts for alchemy/GCP" } as const

const ITEMS = Arr.map(METHODS, (option) => ({
	value: option.value,
	id: `gcp-method-${option.value}`,
	inputId: `gcp-method-${option.value}-input`,
}))

const rowOf = (method: SetupMethod): Row => (method === "terraform" || method === "alchemy" ? "code" : method)

const methodOfRow = (value: string, flavour: "terraform" | "alchemy"): SetupMethod =>
	value === "code" ? flavour : value === "manual" ? "manual" : "script"

const FlavourToggle = (h: H, flavour: "terraform" | "alchemy") =>
	HStack(h, { gap: "3", wrap: true, align: "center", className: "pl-7" }).children(
		SegmentedSelect(h, {
			options: Arr.map(["terraform", "alchemy"] as const, (method) => {
				const mark = toolMark(method)
				return { value: method, label: mark.label, icon: Icon(h, mark.icon, { size: 14 }) }
			}),
			value: flavour,
			onChange: (method) => Msg.ClickedMethod({ method }),
			size: "sm",
			ariaLabel: "Infrastructure as code tool",
		}),
		h.span.class(SMALL).children(HINTS[flavour]),
	)

/** The Method step's choice; `changing` when something of the connection is set up already. */
const MethodChoice = (h: H, configure: GcpConfigure, changing: boolean) => {
	const row = rowOf(configure.method)
	const flavour = configure.method === "alchemy" ? "alchemy" : "terraform"
	const config: RadioGroupConfig<Msg> = {
		value: Option.some(row),
		items: ITEMS,
		onSelect: (value) => Msg.ClickedMethod({ method: methodOfRow(value, flavour) }),
		onMove: (item) => Msg.ClickedMethod({ method: methodOfRow(item.value, flavour) }),
	}
	return h.fieldset.class(vstackClass({ gap: "3" })).children(
		h.legend
			.class(cn(GCP_TITLE, "mb-3"))
			.children(changing ? "How do you want to apply the change?" : "How do you want to connect?"),
		RadioGroup(h, { className: "gap-0 divide-y divide-border-subtle rounded-md border" }).children(
			...Arr.map(METHODS, (option) =>
				VStack(h, { gap: "3", className: "p-4" })
					.key(option.value)
					.children(
						HStack(h, { gap: "3", align: "start" }).children(
							...Radio(h, config, option.value, "mt-0.5"),
							Label(h, {
								className:
									"flex min-w-0 cursor-pointer flex-col items-stretch gap-0.5 font-normal",
							})
								.attrs({
									id: labelId(`gcp-method-${option.value}-input`),
									for: `gcp-method-${option.value}-input`,
								})
								.children(
									HStack(h, {
										gap: "2",
										align: "baseline",
										as: "span",
										className: typographyClass({ size: "sm", weight: "medium" }),
									}).children(
										option.title,
										option.badge !== null &&
											Typography(h, {
												size: "xs",
												tone: "muted",
												weight: "normal",
											}).children(option.badge),
									),
									h.span.class(SMALL).children(option.description),
								),
						),
						option.value === "code" && row === "code" && FlavourToggle(h, flavour),
					),
			),
		),
	)
}

/** The Method step: UI only, nothing is saved. */
export const MethodStage = (h: H, configure: GcpConfigure, connector: V2GcpConnector, title: Children) => {
	const choice = gcpLogFilterChoice(configure.filter, connector.applied_logs_enabled === true)
	const nothingSeen = gcpNothingSeen(connector)
	return [
		ConfigureHeader(h, title, 2),
		ConfigurePanel(h, vstackClass({ gap: "5" })).children(
			RunSummary(h, connector, filterShort(choice), false),
			MethodChoice(h, configure, !nothingSeen),
		),
		ConfigureFooter(h).children(
			FooterNote(h, [
				nothingSeen
					? "Each method creates the same resources."
					: "Each method makes the same change.",
			]),
			Button(h, { variant: "outline" }, ["Back"]).on("click", Msg.ClickedRunEdit()),
			Button(h, {}, ["Continue"]).on("click", Msg.ClickedMethodContinue()),
		),
	]
}

export type SetupState = Readonly<{ setup: V2GcpSetupScripts | null; failure: ScriptFailure | null }>

const planOf = (connector: V2GcpConnector, setup: V2GcpSetupScripts | null) =>
	setup === null
		? null
		: gcpSetupPlan({
				connectorId: connector.id,
				scopeType: connector.scope_type,
				scopeId: connector.scope_id,
				projectId: connector.project_id,
				pushEndpoint: setup.push_endpoint,
				mapleServiceAccountEmail: setup.maple_service_account_email ?? undefined,
				logsEnabled: connector.logs_enabled,
				metricsEnabled: connector.metrics_enabled,
				securityEnabled: connector.security_enabled,
				logFilter: setup.log_filter,
				securityPushEndpoint: setup.security_push_endpoint,
			})

const ManualBody = (h: H, configure: GcpConfigure, connector: V2GcpConnector, state: SetupState) => {
	const plan = planOf(connector, state.setup)
	return [
		...RemovalSection(h, configure, connector, false),
		state.failure !== null
			? LoadFailureRow(h, state.failure, Msg.ClickedScriptRetry())
			: plan === null
				? Skeleton(h, { className: "h-60 w-full" })
				: !(plan.logs === null && plan.reader === null) &&
					ManualSteps(h, configure, {
						heading: "Create these in the Google Cloud console",
						detail:
							connector.scope_type === "project"
								? `In ${connector.project_id}. Names are generated for this connection.`
								: `Resources go in ${connector.project_id}; the sink and read-only roles on the ${connector.scope_type}.`,
						steps: gcpManualSteps(plan),
						docsHref: MANUAL_DOCS,
					}),
	]
}

/** The console steps or the setup file, for a method other than the script. */
export const MethodSetup = (h: H, configure: GcpConfigure, connector: V2GcpConnector, state: SetupState) =>
	configure.method === "manual"
		? ManualBody(h, configure, connector, state)
		: [CodeBody(h, configure, connector, { ...state, plan: planOf(connector, state.setup) })]

/** The Set up step without the script: the console steps or the file, and what Maple has confirmed. */
export const MethodApplyStage = (
	h: H,
	configure: GcpConfigure,
	connector: V2GcpConnector,
	options: Readonly<{ title: Children; nowMs: number; state: SetupState }>,
) => {
	const opened = configure.opened
	const choice = gcpLogFilterChoice(configure.filter, configure.sinkExisted)
	// Without the script there is no filter to keep.
	const logFilter = choice.keep ? "Recommended filter, replaces the current one" : filterShort(choice)
	return [
		ConfigureHeader(h, options.title, 3),
		ConfigurePanel(h, vstackClass({ gap: "5" })).children(
			RunSummary(h, connector, logFilter, false),
			choice.keep &&
				connector.logs_enabled &&
				h.p
					.class(SMALL)
					.children(
						"Sets the recommended filter. If you customised the sink's filter, paste yours instead.",
					),
			...(configure.method === "manual"
				? ManualBody(h, configure, connector, options.state)
				: [
						CodeBody(h, configure, connector, {
							...options.state,
							plan: planOf(connector, options.state.setup),
						}),
					]),
		),
		opened !== null &&
			RunStatus(h, connector, {
				opened,
				overdue: false,
				nowMs: options.nowMs,
				method: configure.method,
			}),
		ConfigureFooter(h).children(
			FooterNote(h, ["Saved. Close this any time and come back to it."]),
			Button(h, { variant: "outline" }, ["Close"]).on("click", Msg.ClosedConfigure()),
		),
	]
}
