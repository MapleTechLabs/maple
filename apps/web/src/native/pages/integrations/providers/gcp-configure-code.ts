// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Set up step as code, and what to delete by hand, as `view-gcp-configure-method`'s `codeBody`
 * and `removalSection`: a file removes only what it created.
 */
import type { Html } from "@effect/ui/html"
import type { gcpSetupPlan } from "@maple/domain/gcp"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { IAC_DOCS, MANUAL_DOCS } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { gcpAgentPrompt, gcpRemovalList } from "../../../../page/infra-integrations/gcp/setup-steps"
import { FileCard } from "./gcp-configure-file"
import type { SetupState } from "./gcp-configure-method"
import { RunAs } from "./gcp-configure-run"
import { ExternalLink, Mono, SMALL } from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"
import { RemovalItem } from "./gcp-setup-methods"

type H = Html.H<Msg>
type Plan = ReturnType<typeof gcpSetupPlan>

/** A file removes only what it created: what a script or the console made is deleted by hand. */
export const RemovalSection = (h: H, configure: GcpConfigure, connector: V2GcpConnector, isCode: boolean) => {
	const removal = gcpRemovalList(connector)
	if (removal.length === 0) return []
	// Parts Maple never saw working may not exist: listed, but there is nothing to confirm.
	const confirmable = Arr.some(removal, (item) => item.confirmed)
	return [
		VStack(h, { gap: "3", as: "section" }).children(
			VStack(h, { gap: "0.5" }).children(
				Heading(h, { level: 3, variant: "subsection" }).children(
					isCode
						? "If your file didn't create these, delete them in the console"
						: confirmable
							? "Delete these in the Google Cloud console"
							: "If you created these, delete them in the console",
				),
				h.p
					.class(SMALL)
					.children(
						"In this order: Google keeps routing to the topic for a while.",
						" ",
						ExternalLink(h, `${MANUAL_DOCS}#removing`, "Details"),
					),
			),
			h.ol
				.class("flex list-decimal flex-col gap-2 pl-5 text-xs/5")
				.children(...Arr.map(removal, (item) => RemovalItem(h, item))),
			confirmable &&
				HStack(h, {
					align: "center",
					justify: "between",
					wrap: true,
					className: "gap-x-4 gap-y-2",
				}).children(
					h.p.class(SMALL).children("Maple can't see a removal. Tell it once it is done."),
					Button(h, { size: "sm", variant: "outline", isLoading: configure.isConfirmingRemoval }, [
						"I've removed them",
					]).on("click", Msg.ClickedConfirmRemoval()),
				),
		),
	]
}

export const CodeBody = (
	h: H,
	configure: GcpConfigure,
	connector: V2GcpConnector,
	state: SetupState & Readonly<{ plan: Plan | null }>,
) => {
	const isTerraform = configure.method === "terraform"
	const iac = isTerraform ? "tf" : "ts"
	const config = state.setup === null ? null : isTerraform ? state.setup.terraform : state.setup.alchemy
	const removing = gcpRemovalList(connector).length > 0
	return VStack(h, { gap: "3", as: "section" }).children(
		VStack(h, { gap: "0.5" }).children(
			Heading(h, { level: 3, variant: "subsection" }).children(
				isTerraform ? "Add this to your Terraform configuration" : "Add this to your Alchemy app",
			),
			h.p
				.class(SMALL)
				.children(
					removing
						? `Replace your earlier maple.${iac} with this version: applying it removes what that one created and this one no longer has.`
						: `Same resources as the script. Nothing changes in Google Cloud until you ${isTerraform ? "apply" : "deploy"}.`,
				),
		),
		FileCard(h, configure, {
			name: `maple.${iac}`,
			text: config,
			failure: state.failure,
			secret: false,
			prompt:
				state.plan === null || config === null
					? null
					: gcpAgentPrompt({
							flavour: isTerraform ? "terraform" : "alchemy",
							config,
							plan: state.plan,
							connector,
						}),
		}),
		h.p
			.class(SMALL)
			.children(
				...(isTerraform
					? ["Apply with ", Mono(h, "terraform apply"), " ", ...RunAs(h, connector)]
					: [
							"Deploy with the command in the file's header",
							" ",
							...RunAs(h, connector),
							...(connector.logs_enabled ? [" Fill in PROJECT_NUMBER at the top first."] : []),
						]),
				" ",
				ExternalLink(h, IAC_DOCS, "Details"),
			),
		...RemovalSection(h, configure, connector, true),
	)
}
