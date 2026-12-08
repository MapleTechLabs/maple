// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { denialReason } from "../../../kit/session-grants"
import { CredentialRow, CredentialRowEvents } from "../../../kit/CredentialRow"
import {
	canRollKeys,
	canViewKeys,
	failureOf,
	type IngestionCtx,
	IngestionTabMessage as Msg,
	type IngestKeyKind,
} from "./model"

type H = Html.H<Msg>

const KEY_ROWS = [
	{
		kind: "public",
		label: "Public key",
		badge: "Client",
		badgeClass: "text-severity-debug",
		description: "For browser and client-side telemetry SDKs",
	},
	{
		kind: "private",
		label: "Private key",
		badge: "Server",
		badgeClass: "text-severity-warn",
		description: "For server-side ingestion and backend services",
	},
] as const satisfies ReadonlyArray<{ kind: IngestKeyKind; [key: string]: string }>

/** The org's pair, masked until revealed. Admin-only. */
export const ingestKeyRows = (h: H, ctx: IngestionCtx) => {
	const result = ctx.queries.keys
	// Only a settled read has keys; a failed refetch drops them.
	const keys = AsyncResult.isSuccess(result) ? result.value : null
	const failure = failureOf(result)
	// One error row stands in for the pair, so a failed read never looks like two blank keys.
	if (failure !== null)
		return ErrorState(h, {
			variant: "row",
			failure,
			title: "Couldn't load the ingest keys",
			onRetry: Msg.ClickedRetryIngestKeys(),
			// A row of the keys card: the card draws the frame, not the dashed border.
			className: "rounded-none border-0 px-4 py-3",
		})
	const canRoll = canRollKeys(ctx.props)
	const showPrivate = canViewKeys(ctx.props) && (keys === null || keys.private_key !== null)
	const visibleRows = showPrivate ? KEY_ROWS : Arr.filter(KEY_ROWS, (row) => row.kind === "public")
	return Arr.map(visibleRows, (row) =>
		CredentialRow(h, {
			key: `key-${row.kind}`,
			props: {
				label: row.label,
				badge: row.badge,
				badgeClass: row.badgeClass,
				value: keys === null ? null : row.kind === "public" ? keys.public_key : keys.private_key,
				isMasked: true,
				description: row.description,
				isVisible: ctx.model.revealedKeys.includes(row.kind),
				hasReveal: true,
				regenerate: canRoll
					? { _tag: "Enabled" }
					: { _tag: "Locked", denial: denialReason("ingest_keys:roll") },
				isDisabled: keys === null || ctx.model.isRolling,
			},
			onEmit: (event) =>
				CredentialRowEvents.match(event, {
					ToggledVisibility: () => Msg.ToggledKeyReveal({ kind: row.kind }),
					ClickedRegenerate: () => Msg.ClickedRegenerateKey({ kind: row.kind }),
				}),
		}),
	)
}
