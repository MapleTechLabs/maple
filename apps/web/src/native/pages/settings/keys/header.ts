// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Keys tab's create button, drawn in the settings page header beside the `<h1>`. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView } from "@maple/views/kit/MenuView"
import { splitButtonClass } from "@maple/views/kit/SplitButton"
import { HStack } from "@maple/views/kit/Stack"
import { canCreateApiKey } from "./model"

/** Shown on the disabled create button when the session read failed. */
const ROLE_UNKNOWN_REASON =
	"Couldn't confirm your role, so creating keys is off. Reload the page to try again."

export type KeysHeaderOptions<M> = Readonly<{
	grants: ReadonlyArray<Policy.Permission>
	isRoleUnknown: boolean
	/** The main button: an API key when the viewer may make one, else an MCP key. */
	onCreate: M
	onPickKind: (kind: "standard" | "mcp") => M
}>

/** Members may create MCP keys only, engineers restricted API keys too; an unconfirmed role creates none. */
export const KeysHeaderActions = <M>(h: Html.H<M>, options: KeysHeaderOptions<M>) => {
	const plus = Icon(h, "PlusIcon").attr("data-icon", "inline-start")
	if (options.isRoleUnknown)
		return HStack(h, { align: "stretch", inline: true, as: "span" })
			.attr("title", ROLE_UNKNOWN_REASON)
			.children(Button(h, { size: "sm", isDisabled: true }, [plus, "Create MCP key"]))
	if (!canCreateApiKey(options))
		return Button(h, { size: "sm" }, [plus, "Create MCP key"]).on("click", options.onCreate)
	return HStack(h, { align: "stretch" }).children(
		Button(h, { size: "sm", className: splitButtonClass("lead") }, [plus, "New key"]).on(
			"click",
			options.onCreate,
		),
		Menu(h, {
			key: "keys-create-menu",
			props: { id: "keys-create-menu", align: "end" },
			onEmit: (event) =>
				event._tag === "SelectedItem"
					? options.onPickKind(event.value === "mcp" ? "mcp" : "standard")
					: undefined,
			view: (menu) =>
				MenuView(h, menu, {
					entries: [
						{ _tag: "Item", value: "standard", label: "API key" },
						{ _tag: "Item", value: "mcp", label: "MCP key" },
					],
					className: "min-w-40",
					toView: ({ trigger, withTrigger }) =>
						h.span
							.class("contents")
							.children(
								withTrigger(
									trigger(
										Button(h, { size: "icon-sm", className: splitButtonClass("tail") }, [
											Icon(h, "ChevronDownIcon", { className: "size-3.5" }),
										]).attr("aria-label", "Choose key type"),
									),
								),
							),
				}),
		}),
	)
}
