/** "Embed chart": the chart's public link, an iframe snippet, and the link's URL options. */
import type { DashboardDocument } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { ALL_VALUE, type VariableValues } from "@maple/query-client"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { DateTime, Number as Num, Array as Arr, String as Str } from "effect"
import type { OptionsState } from "../model/kit/variables"
import {
	boardShareOf,
	chartShareOf,
	embedUrl,
	isShareExpired,
	type ShareLinkRange,
	type ShareRow,
} from "./lib/share"
import { REFRESH_INTERVAL_OPTIONS } from "../../../route/dashboard-controls"
import { CodeBlock } from "../../../kit/CodeBlock"
import { ViewMessage } from "./messages"
import { ShareLinkRow } from "./view-share"

type H = Html.H<ViewMessage>
type Variable = NonNullable<DashboardDocument["variables"]>[number]

export const EMBED_DIALOG_ID = "dashboard-embed-dialog"

export type EmbedDialogOptions = Readonly<{
	open: boolean
	isReplaceOpen: boolean
	widgetId: string
	shares: ReadonlyArray<ShareRow>
	/** Why the share list could not be read, if it could not. */
	listError: string | null
	error: string | null
	isBusy: boolean
	origin: string
	link: ShareLinkRange
	tab: "html" | "react"
	nowMs: number
	variables: ReadonlyArray<Variable>
	values: VariableValues
	optionsByName: Readonly<Record<string, OptionsState>>
}>

/** `YYYY-MM-DD HH:MM:SS` in UTC, the only shape the share API accepts. */
const warehouseDateTime = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const IframeSnippet = (h: H, url: string, tab: "html" | "react") => {
	const html = Arr.join(
		[
			"<iframe",
			`  src="${url}"`,
			'  width="100%"',
			'  height="400"',
			'  style="border: 0"',
			'  loading="lazy"',
			"></iframe>",
		],
		"\n",
	)
	const jsx = Arr.join(
		[
			"<iframe",
			`  src="${url}"`,
			'  width="100%"',
			"  height={400}",
			"  style={{ border: 0 }}",
			'  loading="lazy"',
			"/>",
		],
		"\n",
	)
	return TabsView(h, {
		key: "dashboard-embed-tabs",
		idBase: 400,
		values: ["html", "react"],
		selected: tab,
		variant: "underline",
		labels: ["HTML", "React"],
		className: "gap-2",
		wrapList: (list) =>
			HStack(h, { gap: "3", justify: "between" }).children(
				Typography(h, { size: "xs", weight: "medium", as: "div" }).children("Embed in a page"),
				list,
			),
		panel: (value) =>
			value === "html"
				? [CodeBlock(h, { code: html, language: "html", copyKey: "embed-snippet-html" })]
				: [CodeBlock(h, { code: jsx, language: "jsx", copyKey: "embed-snippet-react" })],
		onSelect: (value) => ViewMessage.PickedEmbedTab({ value }),
	})
}

const NOT_PUBLIC = {
	off: "This dashboard isn't shared",
	org: "This dashboard is shared with your organization only",
	expired: "This dashboard's link expired",
} as const

const NotPublicNotice = (h: H, reason: keyof typeof NOT_PUBLIC, isBusy: boolean) =>
	Panel(h, { tone: "muted", className: "space-y-3 px-3.5 py-3" }).children(
		HStack(h, { gap: "3", align: "start" }).children(
			Icon(h, "GlobeIcon", {
				size: 16,
				className: typographyClass({ tone: "muted", className: "mt-0.5 shrink-0" }),
			}),
			h.div.class("space-y-1").children(
				Typography(h, { size: "sm", weight: "medium", as: "div" }).children(NOT_PUBLIC[reason]),
				Typography(h, {
					size: "xs",
					tone: "muted",
					as: "p",
					className: "leading-relaxed",
				}).children(
					reason === "expired"
						? "Embeds stop with the dashboard's link. Making it public again removes the expiry and lets anyone with the link view all of it, not just this chart."
						: "Embeds only work on public dashboards. Making it public lets anyone with the dashboard's link view all of it, not just this chart.",
				),
			),
		),
		h.ol
			.class("ml-7 list-decimal space-y-0.5 pl-4 text-muted-foreground text-xs leading-relaxed")
			.children(
				h.li.children("Open the ⋮ menu in the dashboard header and choose Share…"),
				h.li.children(
					reason === "expired"
						? 'Pick a new expiry under "Link expires"'
						: 'Select "Anyone with the link"',
				),
				h.li.children("Reopen Embed chart from this chart's menu"),
			),
		h.div
			.class("ml-7")
			.children(
				Button(h, { size: "sm", variant: "destructive", isDisabled: isBusy }, [
					Icon(h, "GlobeIcon"),
					reason === "expired" ? "Make public again" : "Make dashboard public",
				]).on("click", ViewMessage.ClickedMakePublic()),
			),
	)

type UrlOption = Readonly<{
	key: string
	icon: IconName
	param: string
	description: string
	example: string
	unavailable?: boolean
}>

/** An example for a variable: its current value, else its first option, else its default. */
const exampleValue = (variable: Variable, options: EmbedDialogOptions) => {
	const resolved = options.values[variable.name]
	return resolved !== undefined && !resolved.isAll && resolved.value !== ""
		? resolved.value
		: options.optionsByName[variable.name]?.options[0] ||
				variable.defaultValue ||
				(variable.type === "textbox" ? "value" : ALL_VALUE)
}

const UrlOptions = (h: H, options: EmbedDialogOptions) => {
	const now = options.nowMs
	const rows: ReadonlyArray<UrlOption> = [
		{
			key: "theme",
			icon: "SunIcon",
			param: "theme",
			description: "light or dark",
			example: "&theme=light",
		},
		{
			key: "range",
			icon: "ClockIcon",
			param: "range",
			description: "Relative window: 30m, 24h, 7d, 2w or today. Defaults to the dashboard's range",
			example: "&range=7d",
		},
		{
			key: "from-to",
			icon: "ClockIcon",
			param: "from, to",
			description: "Fixed window in UTC, set both. Overrides range",
			example: `&from=${warehouseDateTime(Num.subtract(now, Num.multiply(12, 3600_000)))}&to=${warehouseDateTime(now)}`,
		},
		{
			key: "refresh",
			icon: "ArrowRotateClockwiseIcon",
			param: "refresh",
			description: `Seconds: ${Arr.join(
				Arr.map(
					Arr.filter(REFRESH_INTERVAL_OPTIONS, (value) => value > 0),
					String,
				),
				", ",
			)}. 0 turns it off`,
			example: "&refresh=60",
		},
		...(options.variables.length === 0
			? [
					{
						key: "var",
						icon: "BracketsCurlyIcon" as const,
						param: "var-<name>",
						description: "Not available, this dashboard has no variables",
						example: "&var-service=checkout",
						unavailable: true,
					},
				]
			: Arr.map(options.variables, (variable) => ({
					key: `var-${variable.name}`,
					icon: "BracketsCurlyIcon" as const,
					param: `var-${variable.name}`,
					description: variable.label ?? "Dashboard variable",
					example: `&var-${variable.name}=${exampleValue(variable, options)}`,
				}))),
	]
	return h.div.class("space-y-2").children(
		h.div.children(
			Typography(h, { size: "xs", weight: "medium", as: "div" }).children("URL options"),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Append any of these to the embed link.",
			),
		),
		DividedList(h, { as: "ul", className: "overflow-hidden" }).children(
			...Arr.map(rows, (option) =>
				h.li
					.key(option.key)
					.class(
						cn(
							"grid grid-cols-[1rem_6.5rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 px-3 py-2.5 text-xs leading-5",
							option.unavailable === true && "opacity-60",
						),
					)
					.children(
						HStack(h, {
							align: "center",
							as: "span",
							className: "h-5 text-muted-foreground",
						}).children(Icon(h, option.icon, { size: 14 })),
						TruncatedText(h, {
							text: option.param,
							className: typographyClass({ weight: "medium", mono: true }),
						}),
						Typography(h, { tone: "muted" }).children(option.description),
						InlineCode(h, {
							size: "2xs",
							tone: "muted",
							className: "col-start-3 w-fit max-w-full truncate px-1.5",
						}).children(option.example),
					),
			),
		),
	)
}

const EmbedContent = (h: H, options: EmbedDialogOptions) => {
	const board = boardShareOf(options.shares)
	// A board shared with the organization keeps its expiry, which is not why embeds do not work.
	const notPublic =
		board?.mode !== "public"
			? (board?.mode ?? "off")
			: isShareExpired(board, options.nowMs)
				? "expired"
				: null
	const share = chartShareOf(options.shares, options.widgetId)
	const error = options.listError ?? options.error
	const url = share === undefined ? "" : embedUrl(options.origin, share.token, options.link)
	const body =
		options.listError !== null
			? []
			: notPublic !== null
				? [NotPublicNotice(h, notPublic, options.isBusy)]
				: share !== undefined
					? [
							...ShareLinkRow(h, {
								url,
								replaceWarning:
									"Every existing embed of this chart stops working until it is updated with the new link.",
								isReplaceOpen: options.isReplaceOpen,
							}),
							IframeSnippet(h, url, options.tab),
							UrlOptions(h, options),
						]
					: options.error !== null
						? []
						: [Skeleton(h, { className: "h-8 rounded-lg sm:h-7" })]
	return [...body, error !== null && Typography(h, { as: "p", size: "xs", tone: "error" }).children(error)]
}

export const EmbedDialog = (h: H, options: EmbedDialogOptions) =>
	Dialog(h, {
		key: EMBED_DIALOG_ID,
		props: { id: EMBED_DIALOG_ID, kind: "dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? ViewMessage.ClosedEmbedDialog() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				hasDescription: true,
				className: "sm:max-w-xl",
				nestedDialogs: options.isReplaceOpen ? 1 : 0,
			})?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", EMBED_DIALOG_ID).children("Embed chart"),
					DialogDescription(h, "dialog", EMBED_DIALOG_ID).children(
						"Anyone with the link can view this chart. It stops working while the dashboard is not public.",
					),
				),
				DialogPanel(h, "dialog", EMBED_DIALOG_ID, { className: "space-y-4" }).children(
					...EmbedContent(h, options),
				),
				DialogFooter(h, "dialog").children(
					Button(h, { variant: "outline" }, ["Done"]).on("click", ViewMessage.ClosedEmbedDialog()),
				),
			) ?? h.text(""),
	})
