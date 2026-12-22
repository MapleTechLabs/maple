import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Output from "alchemy/Output"
import * as Arr from "effect/Array"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { mapleDbEnv, refMapleDbHyperdrives } from "./maple-db.ts"
import type { MapleDbResources } from "./stack.ts"
import { type MapleDbConsumer, parseMapleStage } from "./stage.ts"
import { MAPLE_DB_BINDING } from "./worker-runtime.ts"

const CONSUMERS: ReadonlyArray<MapleDbConsumer> = [
	"api",
	"ai",
	"alerting",
	"pollers",
	"security-audit",
	"chat-bot",
]

const login = { id: Output.literal("role"), url: Output.literal(Redacted.make("postgres://role")) }

const fakeConnection = (id: string) => Cloudflare.Hyperdrive.Connection.lookup({ hyperdriveId: id })

const prdDb = (): MapleDbResources => ({
	branch: Output.literal("main"),
	hyperdrives: {
		api: fakeConnection("db-api"),
		ai: fakeConnection("db-ai"),
		alerting: fakeConnection("db-alerting"),
		pollers: fakeConnection("db-pollers"),
		"security-audit": fakeConnection("db-api"),
		"chat-bot": fakeConnection("db-api"),
	},
	ingest: login,
	electric: undefined,
})

describe("US prd MAPLE_DB", () => {
	it("binds the dashboard configs, background workers apart from the request-facing ones", () => {
		const db = { ...prdDb(), hyperdrives: refMapleDbHyperdrives(parseMapleStage("prd")) }
		const idOf = (consumer: MapleDbConsumer) => mapleDbEnv(db, consumer)?.[MAPLE_DB_BINDING]?.LogicalId
		const api = "ad4c487838594b89810b23e5fb14e129"
		const background = "f473167201af4d2cae494f9989f1d742"
		expect(Arr.map(CONSUMERS, idOf)).toEqual([api, api, background, background, api, api])
	})

	it("has no dashboard configs outside prd", () => {
		expect(refMapleDbHyperdrives(parseMapleStage("pr-1"))).toBeUndefined()
	})
})

describe("declared MAPLE_DB", () => {
	it("binds each consumer's Hyperdrive config as MAPLE_DB, ordered after the migrations", () => {
		const db = prdDb()
		for (const consumer of CONSUMERS) {
			const env = mapleDbEnv(db, consumer)
			expect.soft(env?.[MAPLE_DB_BINDING]?.Type, String(consumer)).toBe("Cloudflare.Hyperdrive")
			expect.soft(env?.MAPLE_DB_BRANCH, String(consumer)).toBe(db.branch)
		}
		expect(mapleDbEnv(db, "ai")?.[MAPLE_DB_BINDING]?.LogicalId).toBe("db-ai")
		expect(mapleDbEnv(db, "pollers")?.[MAPLE_DB_BINDING]?.LogicalId).toBe("db-pollers")
	})

	it("returns undefined when no declared database is present (dev managed mode)", () => {
		expect(mapleDbEnv(undefined, "api")).toBeUndefined()
	})
})
