// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DATA_SOURCE_KINDS, type DataSourceKind } from "@maple/domain/data-sources"
import type { V2DataSource } from "@maple/domain/http/v2"
import { Array as Arr } from "effect"
import { AdminOnlyNote, SettingsSection } from "../../../kit/SettingsSection"
import { DataSourcesTabMessage as Msg } from "./model"
import {
	agentAccessShort,
	environmentBadge,
	gatedSourceControl,
	type Inputs,
	kindIcon,
	kindLabel,
	kindLogo,
	statusLine,
} from "./view-parts"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CardButton } from "@maple/views/kit/CardButton"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Msg>

/** The list's primary action: in the page header beside the `<h1>`, and in the empty state. */
export const connectButton = <M>(h: Html.H<M>, canManage: boolean, onConnect: M) =>
	gatedSourceControl(h, canManage, (isLocked) =>
		isLocked
			? Button(h, { size: "sm", isDisabled: true }, [Icon(h, "PlugIcon"), "Connect a source"])
			: Button(h, { size: "sm", isDisabled: false }, [Icon(h, "PlugIcon"), "Connect a source"]).on(
					"click",
					onConnect,
				),
	)

const emptyState = (h: H, inputs: Inputs) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PlugIcon")),
			EmptyTitle(h).children("Query your own systems in place"),
			EmptyDescription(h).children(
				"Connect a database or an API and Maple queries it where it lives: nothing is copied or imported. ",
				"Dashboards, alerts and assistants can then read it next to your telemetry.",
			),
		),
		EmptyContent(h).children(
			connectButton(h, inputs.canManage, Msg.ClickedConnect()),
			inputs.canManage
				? []
				: [AdminOnlyNote(h, ["Ask an organization admin to connect a data source."])],
		),
	)

// The logo names the kind; the status and agent access share one short line so a phone row stays three lines.
const sourceRow = (h: H, source: V2DataSource) =>
	ListRow(h, {
		divided: true,
		className: "items-start py-3 [&>[data-slot=list-row-trailing]]:self-center",
		leading: kindLogo(h, source.kind),
		title: HStack(h, { gap: "2", className: "min-w-0" }).children(
			Typography(h, { mono: true, weight: "medium", truncate: true, className: "min-w-0" }).children(
				source.name,
			),
			h.span.class("shrink-0").children(environmentBadge(h, source.environment)),
		),
		meta: VStack(h, { gap: "1", align: "start", className: "whitespace-normal" }).children(
			HStack(h, { gap: "3", wrap: true, className: "gap-y-0.5" }).children(
				statusLine(h, source),
				Typography(h, { size: "xs", tone: "muted" }).children(agentAccessShort(source)),
			),
			source.status === "error" && source.last_error !== null
				? [
						Typography(h, {
							size: "xs",
							tone: "error",
							className: "line-clamp-2 break-words",
						}).children(source.last_error),
					]
				: [],
			source.description === ""
				? []
				: [
						Typography(h, {
							size: "xs",
							tone: "muted",
							className: "line-clamp-2 font-prose",
						}).children(source.description),
					],
		),
		trailing: Icon(h, "ChevronRightIcon", { size: 16, className: "text-muted-foreground" }),
		as: "button",
	}).on("click", Msg.ClickedOpen({ id: source.id }))

export const listView = (h: H, sources: ReadonlyArray<V2DataSource>, inputs: Inputs) =>
	SettingsSection(
		h,
		{
			id: "data-sources",
			title: "Data sources",
			isLead: true,
			framed: false,
		},
		[
			sources.length === 0
				? Panel(h).children(emptyState(h, inputs))
				: Panel(h, { className: "overflow-hidden" }).children(
						DividedList(h, { as: "div" }).children(
							Arr.map(sources, (source) => sourceRow(h, source)),
						),
					),
		],
	)

const KIND_HINT = {
	clickhouse: "A ClickHouse database over its HTTP interface. Maple runs read-only SQL.",
	clerk: "Your Clerk users, organizations and sessions, read through Clerk's API.",
} as const satisfies Record<DataSourceKind, string>

export const pickKindView = (h: H) =>
	SettingsSection(
		h,
		{
			id: "data-sources-pick",
			title: "Connect a data source",
			description: ["What do you want to connect?"],
		},
		[
			VStack(h, { gap: "4" }).children(
				Grid(h, { sm: 2, gap: "3" }).children(
					Arr.map(DATA_SOURCE_KINDS, (kind) =>
						CardButton(h, { className: "p-4 text-left" })
							.on("click", Msg.ClickedKind({ kind }))
							.children(
								VStack(h, { gap: "2", align: "start" }).children(
									HStack(h, { gap: "2" }).children(
										Icon(h, kindIcon(kind)),
										Typography(h, { weight: "medium" }).children(kindLabel(kind)),
									),
									Typography(h, {
										size: "xs",
										tone: "muted",
										className: "font-prose",
									}).children(KIND_HINT[kind]),
								),
							),
					),
				),
				HStack(h).children(
					Button(h, { variant: "ghost", size: "sm" }, [
						Icon(h, "ArrowLeftIcon"),
						"Back to data sources",
					]).on("click", Msg.ClickedBack()),
				),
			),
		],
	)
