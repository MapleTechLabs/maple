// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SSO & SCIM tab's reads: the enterprise SSO document, and the members break-glass picks from. */
import { ceil } from "@maple/math"
import { Query } from "effect/ui"
import { EnterpriseSsoDocument } from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, Schema } from "effect"
import { memberDisplayName } from "../pages/settings/shared/members"
import { MapleInternalApiClient } from "../platform/api-clients"
import { clerkTry, currentClerkOrganization } from "../platform/clerk"

/** Any SSO write answers with the whole document: it reads again. */
export const EnterpriseSsoTag = Query.Tag("enterpriseSso")
export const SsoMembersTag = Query.Tag("ssoMembers")

export class ReadEnterpriseSso extends Query.Service<ReadEnterpriseSso>()("maple/ReadEnterpriseSso", {
	args: { orgId: Schema.String },
	success: EnterpriseSsoDocument,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [EnterpriseSsoTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.enterpriseSso.get(), toLoadFailure),
		),
	)
}

/** An org member the break-glass picker offers. */
export const SsoMemberOption = Schema.Struct({
	userId: Schema.String,
	name: Schema.String,
	identifier: Schema.String,
})
export type SsoMemberOption = typeof SsoMemberOption.Type

/** Clerk's page cap; past `MAX_MEMBER_PAGES` the picker stops listing (the API still accepts anyone it allows). */
const MEMBERS_PAGE_SIZE = 100
const MAX_MEMBER_PAGES = 50

type MembershipPage = {
	readonly total_count: number
	readonly data: ReadonlyArray<{
		readonly publicUserData?: {
			readonly userId?: string
			readonly identifier: string
			readonly firstName: string | null
			readonly lastName: string | null
		} | null
	}>
}

const toMemberOption = (member: MembershipPage["data"][number]): ReadonlyArray<SsoMemberOption> => {
	const user = member.publicUserData
	return user === null || user === undefined || user.userId === undefined
		? []
		: [
				{
					userId: user.userId,
					name: memberDisplayName(user) ?? user.identifier,
					identifier: user.identifier,
				},
			]
}

/** Every member: the first page says how many, the rest load four at a time, capped at 50 pages. */
export const fetchAllMembers = <E>(
	page: (initialPage: number) => Effect.Effect<MembershipPage, E>,
): Effect.Effect<ReadonlyArray<SsoMemberOption>, E> =>
	Effect.gen(function* () {
		const first = yield* page(1)
		const pageCount = Num.ReducerMin.combine(
			ceil(Num.divideUnsafe(first.total_count, MEMBERS_PAGE_SIZE)),
			MAX_MEMBER_PAGES,
		)
		const rest = yield* Effect.forEach(pageCount > 1 ? Arr.range(2, pageCount) : [], page, {
			concurrency: 4,
		})
		return Arr.flatMap([first, ...rest], (result) => Arr.flatMap(result.data, toMemberOption))
	})

export class ListSsoMembers extends Query.Service<ListSsoMembers>()("maple/ListSsoMembers", {
	args: { orgId: Schema.String },
	success: Schema.Array(SsoMemberOption),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SsoMembersTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			currentClerkOrganization.pipe(
				Effect.flatMap((organization) =>
					fetchAllMembers((initialPage) =>
						clerkTry("Couldn't load members", () =>
							organization.getMemberships({ initialPage, pageSize: MEMBERS_PAGE_SIZE }),
						),
					),
				),
				Effect.mapError(toLoadFailure),
			),
		),
	)
}
