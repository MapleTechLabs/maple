// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Add a source" (Effect UI), as `page/infra/overview/view`: the sources not reporting yet, and the way in. */
import type { Html } from "effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { SourceMark } from "./SourceMark"
import { SOURCE_TITLE } from "./source-names"
import type { SourceId } from "./sources"

const MissingMark = <M>(h: Html.H<M>, id: SourceId, isLast: boolean) => [
	h.span
		.class("whitespace-nowrap")
		.children(SourceMark(h, id, 12, "inline align-[-2px]"), " ", SOURCE_TITLE[id], isLast ? "." : ","),
	" ",
]

/** The sources the org has not connected, with the collector install and the provider connect. */
export const AddSource = <M>(h: Html.H<M>, missing: ReadonlyArray<SourceId>, onInstall: M) =>
	EmptyMessage(h, { dashed: true, className: "@container px-4 py-4 text-left" }).children(
		h.div
			.class("flex flex-col gap-3 @2xl:flex-row @2xl:items-center @2xl:gap-4")
			.children(
				VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
					Typography(h, { size: "sm", tone: "foreground" }).children("Add a source"),
					Typography(h, { size: "xs", tone: "muted" }).children(
						"Not reporting yet:",
						" ",
						...Arr.flatMap(missing, (id, index) =>
							MissingMark(h, id, index === Num.decrement(missing.length)),
						),
					),
				),
				h.div
					.class("grid gap-2 @sm:flex @sm:shrink-0")
					.children(
						Button(h, { size: "sm", variant: "outline" }, [
							Icon(h, "SquareTerminalIcon"),
							"Install a collector",
						]).on("click", onInstall),
						LinkButton(h, { size: "sm", href: hrefOf(AppRoute.SourcesNew({ search: {} })) }, [
							"Connect a provider",
							Icon(h, "ArrowRightIcon"),
						]),
					),
			),
	)
