// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The screens shown in place of the views when the server is unreachable or refuses this page. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Separator } from "@maple/views/kit/Display"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { HStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import type { LocalEnv } from "../../env"
import { DEFAULT_LOCAL_PORT } from "../../lib/constants"
import { DOCS_CLI_REFERENCE, DOCS_LOCAL_MODE_INSTALL, INSTALL_METHODS } from "../../lib/links"
import type { Rejection } from "../../server/state"

/** `startCommand`: the command that starts a server on the port this page expects. */
const startCommand = (port: string): string =>
	port === DEFAULT_LOCAL_PORT ? "maple start" : `maple start --port ${port}`

/** A hosted page (local.maple.dev) reaches the binary across the local-network gate. */
const HostedHint = <M>(h: Html.H<M>) =>
	Typography(h, { as: "p", size: "xs", tone: "muted", className: "text-left" }).children(
		"This page runs on local.maple.dev and talks to your machine directly, so your browser may ask to allow access to devices on your local network: allow it. Running on another port? Add ",
		InlineCode(h).children("?port=<n>"),
		" to the URL. To skip the prompt, run",
		" ",
		InlineCode(h).children("maple start --offline"),
		" and open the URL it prints.",
	)

const Retry = <M>(h: Html.H<M>, onRetry: M, className?: string) =>
	Button(h, { variant: "outline", size: "sm", className }, ["Try again"]).on("click", onRetry)

/** The server answered but turned this page away (403 origin rejected, 400, ...). */
export const RejectedState = <M>(h: Html.H<M>, rejection: Rejection, onRetry: M) =>
	Empty(h, "h-full").children(
		EmptyMedia(h, { variant: "icon" }).children(
			Icon(h, "CircleWarningIcon", { className: "text-destructive" }),
		),
		EmptyHeader(h).children(
			EmptyTitle(h).children("Maple Local refused this page (", String(rejection.status), ")"),
			EmptyDescription(h).children(
				rejection.status === 403
					? "The server only accepts the dashboard it was started for. Open the URL that maple start printed, or restart it without a custom UI origin."
					: "The server rejected the status request.",
			),
		),
		EmptyContent(h, "w-full max-w-md items-stretch gap-3").children(
			rejection.detail !== "" &&
				h.pre
					.class(
						"whitespace-pre-wrap break-all rounded-md border bg-surface-sunken px-3 py-2 text-left font-mono text-2xs",
					)
					.children(rejection.detail),
			Retry(h, onRetry, "self-center"),
		),
	)

const DocsLink = <M>(h: Html.H<M>, href: string, label: string) =>
	TextLink(h, {
		href,
		tone: "inherit",
		className: "inline underline hover:no-underline active:no-underline",
	})
		.attrs({ target: "_blank", rel: "noopener noreferrer" })
		.children(label)

export type DisconnectedInputs<M> = Readonly<{
	env: LocalEnv
	/** The install tab on show. */
	installMethod: string
	onSelectInstall: (method: string) => M
	onRetry: M
}>

/** Homebrew or the install script, for a machine without the CLI. */
const InstallCommands = <M>(h: Html.H<M>, inputs: DisconnectedInputs<M>) =>
	TabsView(h, {
		key: "install-tabs",
		idBase: 0,
		values: Arr.map(INSTALL_METHODS, (method) => method.id),
		selected: inputs.installMethod,
		onSelect: inputs.onSelectInstall,
		variant: "underline",
		labels: Arr.map(INSTALL_METHODS, (method) => method.label),
		className: "gap-2",
		listClassName: "justify-start",
		panelClassName: "mt-0",
		panel: (value) =>
			Option.getOrUndefined(
				Option.map(
					Arr.findFirst(INSTALL_METHODS, (entry) => entry.id === value),
					(method) => [
						CopyableField(h, {
							id: `install-${method.id}`,
							value: method.command,
							copyLabel: "Command",
						}),
					],
				),
			),
	})

/** Shown in place of the views when nothing answers on the expected port. */
export const DisconnectedState = <M>(h: Html.H<M>, inputs: DisconnectedInputs<M>) =>
	Empty(h, "h-full overflow-auto").children(
		EmptyMedia(h, { variant: "icon" }).children(
			Icon(h, "ConnectionIcon", { className: "text-muted-foreground" }),
		),
		EmptyHeader(h).children(
			EmptyTitle(h).children("Can't reach Maple Local"),
			EmptyDescription(h).children(
				"Nothing is answering on port ",
				inputs.env.port,
				". Start the local server and this page connects on its own.",
			),
		),
		EmptyContent(h, "w-full max-w-md items-stretch gap-3 text-left").children(
			InstallCommands(h, inputs),
			Separator(h, "horizontal"),
			Eyebrow(h, { variant: "label", className: "text-left" }, ["Already installed?"]),
			CopyableField(h, {
				id: "start-maple",
				label: "Start Maple",
				value: startCommand(inputs.env.port),
			}),
			CopyableField(h, { id: "expecting", label: "Expecting", value: inputs.env.otlpEndpoint }),
			inputs.env.isHosted && HostedHint(h),
			HStack(h, { justify: "between", gap: "2" }).children(
				Retry(h, inputs.onRetry),
				HStack(h, {
					as: "span",
					gap: "2",
					className: typographyClass({ size: "xs", tone: "muted" }),
				}).children(
					DocsLink(h, DOCS_LOCAL_MODE_INSTALL, "Local mode"),
					h.span.attr("aria-hidden", "true").children("·"),
					DocsLink(h, DOCS_CLI_REFERENCE, "CLI reference"),
				),
			),
		),
	)
