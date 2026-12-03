// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { SettingsSection } from "./SettingsSection"

// `DangerZone` (Effect UI), as `page/kit/danger-zone`: a destructive-edged panel of rows, each a
// title, what it does, and its action.

type Children<M> = ReadonlyArray<View.Content<M> | string>

export const DangerZone = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; description?: Children<M> | undefined }>,
	rows: ReadonlyArray<View.Content<M>>,
) =>
	SettingsSection(
		h,
		{ id: options.id, title: "Danger zone", description: options.description, framed: false },
		[Panel(h, { className: "divide-y border-destructive-a4" }).children(rows)],
	)

export const DangerRow = <M>(
	h: Html.H<M>,
	options: Readonly<{
		title: string
		description: Children<M>
		/** Below the description: a list of what the action takes with it. */
		details?: View.Content<M> | undefined
		action: View.Content<M>
	}>,
) =>
	HStack(h, { gap: "6", align: "start", justify: "between", className: "p-4" }).children(
		VStack(h, { gap: "1", shrink: true, grow: true }).children(
			Typography(h, { size: "sm", tone: "foreground", weight: "medium", as: "p" }).children(
				options.title,
			),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
				options.description,
			),
			options.details !== undefined && h.div.class("pt-1").children(options.details),
		),
		h.div.class("shrink-0").children(options.action),
	)
