import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgSupportChannels, type OrgSupportChannelRow } from "@maple/db/tables"
import type { OrgId } from "@maple/domain/http"
import { SupportChannelUnavailableError } from "@maple/domain/support-channel"
import { SupportSlackBotToken } from "@maple/infra/secrets"
import { Context, Effect, Layer, Option } from "effect"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"

export type SupportChannelView =
	| { readonly status: "unavailable" }
	| { readonly status: "not_created" }
	| {
			readonly status: "active"
			readonly channelId: string
			readonly channelName: string
			readonly createdAtMs: number
	  }

export const toActive = (
	row: Pick<OrgSupportChannelRow, "slackChannelId" | "slackChannelName" | "createdAt">,
): SupportChannelView =>
	row.slackChannelId !== null && row.slackChannelName !== null
		? {
				status: "active",
				channelId: row.slackChannelId,
				channelName: row.slackChannelName,
				createdAtMs: row.createdAt,
			}
		: { status: "not_created" }

export const persistenceError = (operation: string) => (cause: unknown) =>
	new SupportChannelUnavailableError({
		message: "Support channel persistence failed",
		operation,
		cause,
	})

/** Creation and status reads must agree on when a reservation becomes an active channel. */
export const makeSupportChannelReads = (database: DatabaseApi, configured: boolean) => {
	const execute = makeDbExecute(database, "SupportChannelService", persistenceError("find"))
	const find = (orgId: OrgId) =>
		execute((db) =>
			db.run(
				PG.from(OrgSupportChannels)
					.select("slackChannelId", "slackChannelName", "createdAt")
					.where(($) => [$.orgId.eq(orgId)]),
			),
		).pipe(Effect.map(([row]): SupportChannelView => (row ? toActive(row) : { status: "not_created" })))

	const retrieve = Effect.fn("SupportChannelService.retrieve")(function* (orgId: OrgId) {
		if (!configured) return { status: "unavailable" } satisfies SupportChannelView
		return yield* find(orgId)
	})
	return { find, retrieve }
}

/** Onboarding only needs token presence and the persisted channel, without acquiring a Slack client. */
export class SupportChannelReads extends Context.Service<SupportChannelReads>()(
	"@maple/backend/services/lifecycle/SupportChannelReads",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const configured = yield* SupportSlackBotToken.pipe(Effect.map(Option.isSome))
			const { retrieve } = makeSupportChannelReads(database, configured)
			return { retrieve }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
