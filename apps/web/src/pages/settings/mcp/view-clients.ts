/** The MCP tab's connected OAuth clients, with revoke behind a confirm. */
import type { Html } from "effect/ui/html"
import type { V2McpConnection } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { DividedList } from "@maple/views/kit/Rule"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionNote, SettingsSection } from "../../../kit/SettingsSection"
import { failureOf } from "../../../queries/result"
import { McpTabMessage, type McpTabModel, type McpTabProps } from "./McpTab"

type H = Html.H<McpTabMessage>

const connectionRow = (h: H, connection: V2McpConnection, props: McpTabProps) =>
	HStack(h, { gap: "4", as: "li", className: "px-4 py-3" })
		.key(connection.id)
		.children(
			h.div
				.class("min-w-0 flex-1")
				.children(
					Typography(h, { size: "sm", weight: "medium", truncate: true, as: "p" }).children(
						connection.client_name,
					),
					Typography(h, { size: "xs", tone: "muted", truncate: true, as: "p" }).children(
						connection.user_email ?? connection.user_id,
					),
				),
			h.p.class("hidden shrink-0 text-xs text-muted-foreground sm:block").children(
				"Connected ",
				Timestamp(h, {
					value: connection.connected_at,
					timeZone: props.timeZone,
					nowMs: props.nowMs,
					label: formatDateInTimezone(connection.connected_at, { timeZone: props.timeZone }),
				}),
			),
			h.p.class("hidden shrink-0 text-xs text-muted-foreground md:block").children(
				"Last refreshed ",
				RelativeTime(h, {
					value: connection.last_refreshed_at,
					nowMs: props.nowMs,
					timeZone: props.timeZone,
				}),
			),
			Button(h, { variant: "destructive-ghost", size: "sm", className: "shrink-0" }, ["Revoke"]).on(
				"click",
				McpTabMessage.ClickedRevoke({ connectionId: connection.id }),
			),
		)

const content = (
	h: H,
	props: McpTabProps,
	connections: AsyncResult.AsyncResult<ReadonlyArray<V2McpConnection>, LoadFailure>,
) => {
	const failure = failureOf(connections)
	return AsyncResult.isSuccess(connections)
		? connections.value.length === 0
			? SectionNote(h, "No clients connected yet. Connect one above.")
			: DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(connections.value, (row) => connectionRow(h, row, props)),
				)
		: failure !== null
			? ErrorState(h, {
					failure,
					variant: "inline",
					title: "Couldn't load connected clients",
					onRetry: McpTabMessage.ClickedRetryConnections(),
					className: "px-4",
				})
			: h.div.class("p-4").children(SkeletonList(h, { rows: 2 }))
}

export const connectedClientsSection = (
	h: H,
	model: McpTabModel,
	props: McpTabProps,
	connections: AsyncResult.AsyncResult<ReadonlyArray<V2McpConnection>, LoadFailure>,
) =>
	SettingsSection(
		h,
		{
			id: "mcp-clients-heading",
			title: "Connected clients",
			description: [
				Policy.can(props.grants, "mcp_connections:view_all")
					? "Clients that members approved with OAuth. Revoking one signs it out right away."
					: "Clients you approved with OAuth. Revoking signs the client out right away.",
			],
			padded: false,
		},
		[
			content(h, props, connections),
			ConfirmDialog(h, {
				id: "mcp-revoke",
				open: model.isRevokeOpen,
				onClose: McpTabMessage.ClosedRevoke(),
				title: "Revoke this client?",
				description:
					model.revoking === null
						? []
						: [
								Typography(h, { tone: "foreground", weight: "medium" }).children(
									model.revoking.client_name,
								),
								" loses access right away and has to be approved again to reconnect.",
							],
				confirmLabel: "Revoke client",
				onConfirm: McpTabMessage.ClickedConfirmRevoke(),
				isPending: model.isRevoking,
			}),
		],
	)
