/** The Members tab's fixture people, invitations and roles, shared by its baselines and parity tests. */
import * as Num from "effect/Number"
import { roleList, ON_CALL } from "../roles/test-roles"

export const MEMBERS_NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const DAY = 86_400_000

export const VIEWER_ID = "user_ada"

type Row = Readonly<{
	id: string
	name: string
	identifier: string
	imageUrl: string
	userId: string
	role: string
	customRoleId: string | null
	createdAtMs: number
	isCurrentUser: boolean
}>

const person = (
	id: string,
	name: string,
	role: string,
	daysAgo: number,
	customRoleId: string | null = null,
): Row => ({
	id: `mem_${id}`,
	name,
	identifier: `${id}@acme.test`,
	imageUrl: "",
	userId: `user_${id}`,
	role,
	customRoleId,
	createdAtMs: Num.subtract(MEMBERS_NOW, Num.multiply(daysAgo, DAY)),
	isCurrentUser: `user_${id}` === VIEWER_ID,
})

export const fixtureMembers = (): ReadonlyArray<Row> => [
	person("ada", "Ada Lovelace", "org:admin", 400),
	person("grace", "Grace Hopper", "org:member", 120),
	person("alan", "Alan Turing", "org:engineer", 30),
	person("katherine", "Katherine Johnson", "org:custom", 12, ON_CALL.id),
	person("bob", "Bob Unassigned", "org:custom", 2),
]

export const fixtureInvitations = () => [
	{
		id: "inv_dijkstra",
		email: "edsger@acme.test",
		role: "org:member",
		createdAtMs: Num.subtract(MEMBERS_NOW, Num.multiply(3, DAY)),
	},
	{
		id: "inv_liskov",
		email: "barbara@acme.test",
		role: "org:admin",
		createdAtMs: Num.subtract(MEMBERS_NOW, Num.multiply(9, DAY)),
	},
]

export const fixtureRoles = () => roleList([ON_CALL])

export { ON_CALL }
