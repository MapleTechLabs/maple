import { type UserListItem, type UsersListKeyset, UsersListResponse } from "@maple/domain/http"
import { Array as Arr, Effect } from "effect"
import { expect, it } from "vitest"
import { fillUsersPage } from "./users"

const user = (userId: string): UserListItem => ({
	userId,
	name: null,
	email: null,
	groupId: null,
	groupName: null,
	namespaces: [],
	firstSeenMs: 0,
	lastSeenMs: 0,
	sessions: 0,
	errors: 0,
	requests: 0,
	topRoute: null,
	activity: [],
	signals: [],
	channels: [],
})

const nextAt = (page: number): UsersListKeyset => ({ lastSeen: "2026-11-01 09:00:00", userId: `u${page}` })
const NEXT = nextAt(0)

/** Answers the pages in order, and records the limit each read asked for. */
const directory = (pages: ReadonlyArray<typeof UsersListResponse.Encoded>, limit: number) => {
	const limits: Array<number> = []
	const filled = Effect.runSync(
		fillUsersPage((_after, asked) => {
			limits.push(asked)
			return Effect.succeed(
				UsersListResponse.make(
					pages[limits.length - 1] ?? { users: [], next: nextAt(limits.length) },
				),
			)
		}, limit),
	)
	return { ids: Arr.map(filled.users, (row) => row.userId), limits }
}

it("a short or empty page is followed to the users behind its cursor", () => {
	const pages = [{ users: [], next: NEXT }, { users: [user("a")], next: nextAt(1) }, { users: [user("b")] }]
	expect(directory(pages, 3)).toEqual({ ids: ["a", "b"], limits: [3, 3, 2] })
})

it("a full page is one read, and endless short pages stop", () => {
	expect(directory([{ users: [user("a"), user("b")], next: NEXT }], 2).limits).toEqual([2])
	expect(directory([], 2).limits).toHaveLength(5)
	const stuck = { users: [], next: NEXT }
	expect(directory([stuck, stuck, stuck], 2).limits).toHaveLength(2)
})
