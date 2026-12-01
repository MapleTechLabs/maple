// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr, Cause } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AsyncData } from "foldkit"
import { describe, expect, it } from "vitest"
import {
	type CommitDetail,
	type CommitFailure,
	commitAvatar,
	commitDetailBody,
} from "../../page/kit/commit-card"
import { CommitAvatar, CommitDetailBody } from "./CommitCard"

const CLOCK = { nowMs: Date.UTC(2026, 9, 1, 12), timeZone: "UTC" }

const COMMIT: CommitDetail = {
	provider: "github",
	sha: "4f1c2a9be07d3c5a8e61f2b9d0c47a3e5b8f1d26",
	message: "feat: express pay\n\nAdds the express checkout button.\nBehind the expressPay flag.",
	authorName: "Ada Lovelace",
	authorLogin: "ada",
	authorAvatarUrl: "https://avatars.example.com/ada.png",
	committedAt: Date.UTC(2026, 9, 1, 9, 30),
	htmlUrl: "https://github.com/acme/shop/commit/4f1c2a9be07d3c5a8e61f2b9d0c47a3e5b8f1d26",
	repoFullName: "acme/shop",
}

/** No body, no login, no avatar, no repo, another provider. */
const BARE: CommitDetail = {
	...COMMIT,
	provider: "gitlab",
	message: "fix: retry checkout",
	authorLogin: null,
	authorName: null,
	authorAvatarUrl: null,
	repoFullName: "",
}

const failed = (tag: string) => AsyncResult.failure<CommitDetail, CommitFailure>(Cause.fail({ tag }))

describe("commit card parity", () => {
	it("draws the commit, with and without its optional parts, and with a copy action", async () => {
		const cases = [
			[COMMIT, true],
			[COMMIT, false],
			[BARE, true],
		] as const
		await Promise.all(
			Arr.map(cases, async ([commit, hasCopy]) =>
				expect(
					await parityDifference(
						(h) =>
							commitDetailBody(
								h,
								AsyncData.Success({ data: commit }),
								CLOCK,
								hasCopy ? (sha: string) => ({ copied: sha }) : undefined,
							),
						(h) =>
							CommitDetailBody(
								h,
								AsyncResult.success(commit),
								CLOCK,
								hasCopy ? (sha: string) => ({ copied: sha }) : undefined,
							),
					),
				).toBeNull(),
			),
		)
	})

	it("draws the skeleton while the lookup runs", async () => {
		expect(
			await parityDifference(
				(h) => commitDetailBody(h, AsyncData.Loading(), CLOCK),
				(h) => CommitDetailBody(h, AsyncResult.initial(true), CLOCK),
			),
		).toBeNull()
	})

	it("says why a lookup failed, with the integrations link where it helps", async () => {
		const tags = [
			"@maple/http/errors/VcsCommitShaInvalidError",
			"@maple/http/errors/VcsCommitNotFoundError",
			"@maple/http/errors/IntegrationsNotConnectedError",
			"Timeout",
		]
		await Promise.all(
			Arr.map(tags, async (tag) =>
				expect(
					await parityDifference(
						(h) => commitDetailBody(h, AsyncData.Failure({ error: { tag } }), CLOCK),
						(h) => CommitDetailBody(h, failed(tag), CLOCK),
					),
				).toBeNull(),
			),
		)
	})

	it("draws the avatar, or the initials, compact or not", async () => {
		const cases = [
			["https://avatars.example.com/ada.png", true],
			[null, true],
			[null, false],
		] as const
		await Promise.all(
			Arr.map(cases, async ([url, isCompact]) =>
				expect(
					await parityDifference(
						(h) => commitAvatar(h, url, "ada", isCompact),
						(h) => CommitAvatar(h, url, "ada", isCompact),
					),
				).toBeNull(),
			),
		)
	})
})
