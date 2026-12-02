// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * AWS's card, as `view-aws` and `view-aws-setup`: one card per connection (its steps, ingest,
 * features and actions, and its setup when open), the stacks a disconnect left behind, Add another
 * account, and the card's own disconnect dialog.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2AwsConnection, V2AwsIngest, V2AwsIntegration, V2AwsSetup } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { AwsSetupMethod } from "../../../../page/infra-integrations/aws/integration/aws"
import { GCP_LINK } from "../../../../page/infra-integrations/gcp/integration/view-gcp-parts"
import { AWS_FLOW_HREF } from "../../../../page/infra-integrations/aws/integration/view-aws"
import {
	AWS_CONDITION_LABEL,
	type AwsConnectionCondition,
	awsConditionOf,
} from "../../../../page/integrations/derive"
import { providerBrand } from "../../../../page/kit/providers"
import { CodeBlock } from "../../../kit/CodeBlock"
import { MethodPicker } from "../../../kit/MethodPicker"
import { ConnectedIntegrationCard, DisconnectConfirm, IntegrationStatusCard } from "../detail/IntegrationCard"
import { ActionButton, ModuleList, SetupToggle } from "./aws-features"
import { type AwsCardModel, AwsCardMessage as Msg } from "./aws-model"
import { type Clock, deliveryStep, IngestPanel, roleStep, SMALL, StepList, streamStep } from "./aws-steps"

type Content<M> = View.Content<M>
type H = Html.H<Msg>

const BRAND = providerBrand("aws")

// The stack's region (`stack_region`, always us-east-1): the console opens where the scripts deploy.
const CLOUDSHELL_URL = "https://us-east-1.console.aws.amazon.com/cloudshell/home?region=us-east-1"
const CREATE_STACK_URL =
	"https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create"

const CONDITION_VARIANT = {
	setup: "muted",
	failing: "crit",
	"not-receiving": "crit",
	outdated: "warn",
	"metrics-off": "warn",
	stopped: "warn",
	waiting: "muted",
	receiving: "ok",
} satisfies Record<AwsConnectionCondition, "ok" | "warn" | "crit" | "muted">

const ROLE_METHODS: ReadonlyArray<AwsSetupMethod> = ["cloudshell", "console", "terraform"]

/** A link out of Maple, its icon kept on the last word's line. */
const ExternalLink = (h: H, href: string, text: string) =>
	h.a
		.attrs({
			href,
			target: "_blank",
			rel: "noreferrer",
			class: cn(GCP_LINK, text !== href && "whitespace-nowrap"),
		})
		.children(
			text,
			h.span
				.class("whitespace-nowrap")
				.children(
					"⁠",
					Icon(h, "ExternalLinkIcon", { size: 12, className: "ml-1 inline align-[-1px]" }),
				),
		)

/** A generated file to copy, its name in the header; a long one scrolls under its copy button. */
const FileBlock = (h: H, key: string, name: string, text: string) =>
	CodeBlock(h, {
		code: Str.trimEnd(text),
		fileName: name,
		scrollLabel: name,
		bodyClassName: "max-h-72 overflow-y-auto",
		copyKey: key,
	})

const roleBody = (
	h: H,
	method: AwsSetupMethod,
	connection: V2AwsConnection,
	setup: V2AwsSetup,
): ReadonlyArray<Content<Msg>> => {
	const account = connection.account_id
	switch (method) {
		case "cloudshell":
			return [
				h.p
					.class(SMALL)
					.children(
						"Open ",
						ExternalLink(h, CLOUDSHELL_URL, "AWS CloudShell"),
						` signed in to account ${account}, paste this, and press Enter. It deploys the stack ${setup.stack_name}.`,
					),
				FileBlock(h, "aws-setup-script", "setup.sh", setup.setup_script),
			]
		case "console":
			return [
				h.p
					.class(SMALL)
					.children(
						"Save this template, then ",
						ExternalLink(h, CREATE_STACK_URL, "create a stack"),
						` with it in account ${account}, region ${setup.stack_region}. Name it ${setup.stack_name} and acknowledge that it creates IAM resources.`,
					),
				FileBlock(h, "aws-template", `${setup.stack_name}.json`, setup.cloudformation_template),
			]
		case "terraform":
			return [
				h.p
					.class(SMALL)
					.children(`Apply this with the aws provider, using credentials for account ${account}.`),
				FileBlock(h, "aws-terraform", "maple-aws.tf", setup.terraform),
			]
	}
}

/** The metric stream's files: the template per region from the console, else the CloudShell script. */
const streamBody = (
	h: H,
	method: AwsSetupMethod,
	connection: V2AwsConnection,
	setup: V2AwsSetup,
): ReadonlyArray<Content<Msg>> => {
	const regions = Arr.join(connection.metric_stream?.regions ?? [], ", ")
	return method === "console" && setup.metrics_cloudformation_template !== null
		? [
				h.p
					.class(SMALL)
					.children(
						"Save this template, then ",
						ExternalLink(h, CREATE_STACK_URL, "create a stack"),
						` with it in each of ${regions}, in account ${connection.account_id}. Name it ${setup.metrics_stack_name ?? ""} and set its AccessKey parameter to the one in the CloudShell script.`,
					),
				FileBlock(
					h,
					"aws-metrics-template",
					`${setup.metrics_stack_name ?? "maple-metrics"}.json`,
					setup.metrics_cloudformation_template,
				),
			]
		: [
				h.p
					.class(SMALL)
					.children(
						"Open ",
						ExternalLink(h, CLOUDSHELL_URL, "AWS CloudShell"),
						` signed in to account ${connection.account_id}, paste this, and press Enter. It updates the role and deploys the metric stream to ${regions}.`,
					),
				FileBlock(h, "aws-setup-script", "setup.sh", setup.setup_script),
			]
}

export type SetupPart = "role" | "stream"

// Terraform covers only the role, so the metric stream is set up from CloudShell or the console.
const STREAM_METHODS = Arr.filter(ROLE_METHODS, (method) => method !== "terraform")

/** The method picker for the role's setup or the metric stream's. */
export const MethodSelect = (h: H, model: AwsCardModel, part: SetupPart) =>
	MethodPicker(h, {
		methods: part === "role" ? ROLE_METHODS : STREAM_METHODS,
		value: part === "role" ? model.method : model.streamMethod,
		onChange: (method) =>
			part === "role" ? Msg.PickedMethod({ method }) : Msg.PickedStreamMethod({ method }),
		ariaLabel: "Setup method",
	})

/** The open setup's files for `part`, while they load, or why they failed to. */
export const SetupBody = (
	h: H,
	model: AwsCardModel,
	connection: V2AwsConnection,
	setup: Keyed<V2AwsSetup, LoadFailure>,
	part: SetupPart,
): ReadonlyArray<Content<Msg>> => {
	const body = (data: V2AwsSetup) =>
		part === "role"
			? roleBody(h, model.method, connection, data)
			: streamBody(h, model.streamMethod, connection, data)
	const loading = () => [Skeleton(h, { className: "h-40 w-full rounded-lg" })]
	return AsyncData.match(setup.data, {
		onIdle: loading,
		onLoading: loading,
		onFailure: (failure) => [
			ErrorState(h, { failure, title: "Couldn't load the setup", onRetry: Msg.ClickedRetrySetup() }),
		],
		onStale: ({ data }) => body(data),
		onRefreshing: body,
		onSuccess: body,
	})
}

/** The open setup: the stack's files by method, while they load, or why they failed to. */
export const SetupPanel = (
	h: H,
	model: AwsCardModel,
	connection: V2AwsConnection,
	setup: Keyed<V2AwsSetup, LoadFailure>,
) => {
	const waiting = connection.verified_at === null
	return VStack(h, { gap: "3", className: "mt-2 w-full rounded-md border bg-surface-faint p-3" }).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Heading(h, { level: 4, variant: "subsection" }).children(
				waiting ? "Deploy the stack" : "Deploy the stack again",
			),
			h.span.class("ml-auto").children(MethodSelect(h, model, "role")),
		),
		...SetupBody(h, model, connection, setup, "role"),
		h.p
			.class(SMALL)
			.children(
				waiting
					? "Maple checks the connection every 10 seconds while this is open."
					: "After changing what Maple reads, deploy the stack again and sync.",
			),
	)
}

/** What the card reads besides its Model: the setup and ingest reads, the clock, the viewer's lock. */
export type AwsViewInputs = Readonly<{
	setup: Keyed<V2AwsSetup, LoadFailure>
	ingestOf: (connection: V2AwsConnection) => AsyncData.AsyncData<V2AwsIngest, LoadFailure> | null
	clock: Clock
	lockReason: string | undefined
	/** The connection a source page stands for: shown alone, without Add another account. */
	focusId: string | null
}>

const ingestPanel = (h: H, connection: V2AwsConnection, inputs: AwsViewInputs) => {
	const panel = IngestPanel(h, connection, inputs.ingestOf(connection), inputs.clock, Msg.ClickedRetry())
	return panel === null ? [] : [panel]
}

const ConnectionCard = (
	h: H,
	model: AwsCardModel,
	status: V2AwsIntegration,
	connection: V2AwsConnection,
	inputs: AwsViewInputs,
) => {
	const condition = awsConditionOf(connection, inputs.clock.nowMs)
	const isChecking = Arr.some(model.checking, (entry) => entry.id === connection.id)
	return ConnectedIntegrationCard(h, {
		disconnect: null,
		brand: BRAND,
		title: connection.account_id,
		titleClassName: typographyClass({ mono: true }),
		badge: Badge(h, { variant: CONDITION_VARIANT[condition] }).children(AWS_CONDITION_LABEL[condition]),
		summary: null,
		body: [
			StepList(h, [
				roleStep(h, connection, inputs.clock),
				streamStep(connection),
				deliveryStep(h, connection, inputs.clock),
			]),
			...ingestPanel(h, connection, inputs),
			ModuleList(h, model, status, connection, inputs.lockReason),
		],
		actions: HStack(h, { gap: "2", align: "stretch", wrap: true, className: "pt-1" }).children(
			// The stack's script: it finishes a setup, which is the one thing to do then, and updates an old one.
			connection.verified_at === null
				? SetupToggle(h, model.setupId, connection, "Finish setup", "default")
				: SetupToggle(h, model.setupId, connection, "Reconnect"),
			ActionButton(h, "Sync now", Msg.ClickedCheck({ id: connection.id }), { isLoading: isChecking }),
			// Apart from the routine actions: it ends the connection.
			h.span.class("ml-auto").children(
				ActionButton(h, "Disconnect", Msg.ClickedDisconnect({ id: connection.id }), {
					variant: "destructive-outline",
				}),
			),
		),
		afterActions: model.setupId === connection.id ? [SetupPanel(h, model, connection, inputs.setup)] : [],
		contentGap: "gap-3",
	})
}

/** Each stack a disconnect left in AWS, with the script that deletes it, until dismissed. */
const RemovedPanels = (h: H, model: AwsCardModel) =>
	Arr.map(model.removed, (stack) =>
		VStack(h, { gap: "3", className: "rounded-md border p-4" }).children(
			HStack(h, { gap: "2", wrap: true }).children(
				Heading(h, { level: 4, variant: "subsection" }).children(
					`Delete the stack in ${stack.accountId}`,
				),
				h.span
					.class("ml-auto")
					.children(
						Button(h, { size: "sm", variant: "ghost" }, ["Dismiss"]).on(
							"click",
							Msg.DismissedRemoved({ connectionId: stack.connectionId }),
						),
					),
			),
			h.p
				.class(SMALL)
				.children(
					"Maple no longer assumes the role, but it exists until you delete its stack. Paste this into ",
					ExternalLink(h, CLOUDSHELL_URL, "AWS CloudShell"),
					".",
				),
			FileBlock(h, `aws-cleanup-${stack.connectionId}`, "cleanup.sh", stack.cleanupScript),
		),
	)

const DisconnectDialog = (h: H, model: AwsCardModel, status: V2AwsIntegration) => {
	const disconnect = model.disconnect
	const accountId = Arr.findFirst(status.connections, (entry) => entry.id === disconnect?.id).pipe(
		(found) => (found._tag === "Some" ? found.value.account_id : ""),
	)
	return DisconnectConfirm(h, {
		provider: "aws",
		id: "aws-disconnect",
		subject: `AWS account ${accountId}`,
		open: disconnect?.isOpen === true,
		isPending: disconnect?.isPending === true,
		onClose: Msg.ClosedDisconnect(),
		onConfirm: Msg.ConfirmedDisconnect(),
	})
}

const isShown = (focusId: string | null) => (entry: { readonly id: string }) =>
	focusId === null || entry.id === focusId

const byStatus = (h: H, model: AwsCardModel, status: V2AwsIntegration, inputs: AwsViewInputs) => {
	const shown = Arr.filter(status.connections, isShown(inputs.focusId))
	const removed = RemovedPanels(h, {
		...model,
		removed: Arr.filter(model.removed, (stack) => isShown(inputs.focusId)({ id: stack.connectionId })),
	})
	return shown.length === 0
		? VStack(h, { gap: "3" }).children(
				...removed,
				// A source whose connection was removed: the way back is the connect flow.
				h.p.class(SMALL).children(
					"This AWS account is no longer connected. ",
					h.a
						.attrs({
							href: AWS_FLOW_HREF,
							class: typographyClass({ tone: "foreground", hoverUnderline: true }),
						})
						.children("Reconnect"),
				),
				// A source page's removal can still be confirming once its connection is gone.
				inputs.focusId === null ? null : DisconnectDialog(h, model, status),
			)
		: VStack(h, { gap: "3" }).children(
				...removed,
				...Arr.map(shown, (connection) => ConnectionCard(h, model, status, connection, inputs)),
				inputs.focusId === null && status.available
					? h.div.children(
							LinkButton(h, { size: "sm", variant: "outline", href: AWS_FLOW_HREF }, [
								Icon(h, "PlusIcon", { size: 14 }),
								"Add another account",
							]),
						)
					: null,
				DisconnectDialog(h, model, status),
			)
}

export const awsCardView = (
	h: H,
	model: AwsCardModel,
	status: Keyed<V2AwsIntegration, LoadFailure>,
	inputs: AwsViewInputs,
) =>
	h.div.class("contents").children(
		IntegrationStatusCard(h, status, {
			failureTitle: "Couldn't load the AWS integration",
			onRetry: Msg.ClickedRetry(),
			render: (data) => byStatus(h, model, data, inputs),
		}),
	)
