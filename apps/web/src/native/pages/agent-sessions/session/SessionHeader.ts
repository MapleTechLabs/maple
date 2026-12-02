// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session page's title block (Effect UI): the framework's mark, the agent, and the started,
 *  service and id meta, the id copying itself. */
import type { Html } from "@effect/ui/html"
import type { SessionSummary } from "@maple/agent-sessions"
import { traceSessionTraceId } from "@maple/domain/gen-ai"
import { shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { vendorColor, vendorIcon } from "@maple/views/lib/ai-vendor"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { CopyStatus } from "@maple/views/ui/copy-button.helpers"
import { sessionIdentity } from "../../../../page/agent-sessions/kit/session-name"
import { DetailTitle } from "../../../kit/DetailHeader"
import { RelativeTime } from "../../../kit/RelativeTime"
import { MoreChip } from "../Marks"

const ID_PREFIX_LENGTH = 32

/** "agent-runner +9": the first name, the rest as a chip that names them on hover. */
const FirstPlusRest = <M>(h: Html.H<M>, names: ReadonlyArray<string>) => {
	const [first, ...rest] = names
	return HStack(h, { gap: "1.5", align: "baseline", shrink: true, inline: true, as: "span" }).children(
		Typography(h, { truncate: true, className: "min-w-0" }).children(first ?? ""),
		rest.length > 0 && MoreChip(h, { count: rest.length, names: rest }),
	)
}

export type SessionHeaderOptions<M> = Readonly<{
	sessionId: string
	summary: SessionSummary
	nowMs: number
	timeZone: string
	copyStatus: CopyStatus
	/** The id was clicked: copy it. */
	onCopy: (text: string) => M
}>

export const SessionHeader = <M>(h: Html.H<M>, options: SessionHeaderOptions<M>) => {
	const { summary } = options
	const vendorId = summary.vendorIds[0] ?? ""
	const traceId = traceSessionTraceId(options.sessionId)
	const idLabel = traceId === undefined ? "Session ID" : "Trace ID"
	const id = traceId ?? options.sessionId
	const status = options.copyStatus
	return DetailTitle(h, {
		kind: [
			HStack(h, { gap: "1.5", inline: true, as: "span" }).children(
				Icon(h, vendorIcon(vendorId), {
					size: 12,
					className: "shrink-0",
					style: { color: vendorColor(vendorId) },
				}).attr("aria-hidden", "true"),
				"Agent session",
			),
		],
		title: [sessionIdentity(summary)],
		meta: [
			...(summary.failed ? [Badge(h, { variant: "crit" }).children("Failed")] : []),
			KeyValueList(h, { layout: "inline" }).children(
				KeyValue(h, { label: "Started" }, [
					RelativeTime(h, {
						value: summary.startMs,
						variant: "orDate",
						nowMs: options.nowMs,
						timeZone: options.timeZone,
						className: "",
					}),
				]),
				summary.serviceNames.length > 0 &&
					KeyValue(h, { label: "Service", mono: true }, [FirstPlusRest(h, summary.serviceNames)]),
				KeyValue(h, { label: idLabel, title: id }, [
					Pressable(h, {
						label: `Copy ${idLabel}`,
						className: cn(
							"-mx-0.5 rounded-sm px-0.5 text-left",
							status === "idle" && "hover:bg-surface-sunken active:bg-surface-sunken",
							status === "copied" && "bg-severity-info-a3",
							status === "error" && "bg-severity-error-a3",
							"inline-flex min-w-0 max-w-full items-center gap-1 font-mono",
						),
					})
						.attr("title", "Click to copy")
						.on("click", options.onCopy(id))
						.children(
							Typography(h, { truncate: true, className: "min-w-0" }).children(
								shortId(id, "generic", { length: ID_PREFIX_LENGTH, ellipsis: true }),
							),
							Icon(h, "CopyIcon", {
								size: 12,
								className: "shrink-0 text-muted-foreground",
							}).attr("aria-hidden", "true"),
						),
				]),
			),
		],
	})
}
