import { chmodSync, statSync } from "node:fs"
import { READY_MIGRATION_TOOLS } from "@maple/domain/migration/model"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Array as Arr } from "effect"
import { expect, it, onTestFinished, vi } from "vitest"
import { setClock } from "./clock.mjs"
import { CODE, KEY, makeFakeMaple } from "./fake-maple"
import { dropped, here, repository, serve } from "./kit"

// Every test starts several processes.
vi.setConfig({ testTimeout: 60_000 })

const TOY_KEY = "toy-key-that-must-never-be-printed"
const TOY = ["--adapter", "toy.mjs"]
const dayBefore = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)

const setUp = async (maple: ReturnType<typeof makeFakeMaple>) => {
	const repo = repository([here("toy.mjs")])
	const api = await serve(maple.handler)
	const run = async (
		args: ReadonlyArray<string>,
		env: Readonly<Record<string, string>> = {},
		kill?: AbortSignal,
	) => {
		const ran = await repo.run(args, { TOY_KEY, ...env }, kill)
		expect(ran.output).not.toContain(KEY)
		expect(ran.output).not.toContain(TOY_KEY)
		return ran
	}
	expect(await run(["connect", CODE, "--api", api])).toMatchObject({ code: 0 })
	return { repo, run, api }
}

const HOUR = 3_600_000
/** Sets the clock for one test. */
const setTime = (time: string) => {
	const before = Date.now()
	onTestFinished(() => setClock(before))
	setClock(new Date(time).getTime())
}

const filePosts = (maple: ReturnType<typeof makeFakeMaple>) =>
	Arr.filter(maple.requests, (request) => new URL(request.url).pathname.endsWith("/files"))

it("connects once and keeps the key out of git", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run, api } = await setUp(maple)
	expect(repo.read(".gitignore")).toBe("node_modules\n.maple-migration/\n")
	expect(repo.read(".maple-migration/.gitignore")).toBe("*\n")
	expect(statSync(repo.path(".maple-migration/connection.json")).mode & 0o777).toBe(0o600)
	expect(maple.requests[0]?.headers.get("user-agent")).toBe("maple-migrate/1")

	const again = await run(["connect", CODE, "--api", api])
	expect(again.code).toBe(5)
	expect(again.output).toContain("copy the prompt in Maple again")
	expect(again.output).not.toContain(CODE)
})

it("says to connect again when Maple does not accept the saved key", async () => {
	const { repo, run, api } = await setUp(makeFakeMaple({ days: 1, services: [] }))
	const connected = repo.read(".maple-migration/connection.json")
	repo.write(".maple-migration/connection.json", JSON.stringify({ api, key: "maple_ak_of_an_old_agent" }))
	const refused = await run(["tool", "get_migration"])
	expect(refused.code).toBe(5)
	expect(refused.output).toContain(
		"If it is still open, run connect with the code from the prompt: it replaces the old connection.",
	)

	const next = await serve(makeFakeMaple({ days: 1, services: [] }).handler)
	expect(await run(["connect", CODE, "--api", next])).toMatchObject({ code: 0 })
	expect(repo.read(".maple-migration/connection.json")).toBe(connected.replace(api, next))
})

it("calls Maple's tools", async () => {
	let isDown = false
	const maple = makeFakeMaple({
		days: 1,
		services: [],
		before: () => (isDown ? dropped() : undefined),
	})
	const { repo, run } = await setUp(maple)
	expect(await run(["tool"])).toEqual({ code: 0, output: "get_migration: Read the migration.\n" })
	expect((await run(["tool", "get_migration", "--schema"])).output).toContain('"agent"')
	expect(await run(["tool", "get_migration", '{"agent":"Test"}'])).toEqual({
		code: 0,
		output: "Step: find. Look for observability tools in the code.\n",
	})
	repo.write("input.json", '{"tools":[]}')
	await run(["tool", "report_migration_tools", "@input.json"])
	expect(maple.calls).toEqual([
		{ name: "get_migration", input: { agent: "Test" } },
		{ name: "report_migration_tools", input: { tools: [] } },
	])

	// Waiting helps, so it is not the code of a refusal.
	expect(await run(["tool", "query_data", "{}"])).toMatchObject({ code: 6 })

	// A call that may have arrived is not sent twice.
	isDown = true
	const before = maple.requests.length
	expect(await run(["tool", "create_dashboard", "{}"])).toMatchObject({ code: 6 })
	expect(maple.requests).toHaveLength(before + 1)
})

it("goes on after a crash and replaces the half sent day", async () => {
	const maple = makeFakeMaple({ days: 2, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const upload = ["upload", ...TOY]
	const first = dayBefore(2)
	const second = dayBefore(1)

	await run([...upload, "--day", first])
	const crash = new AbortController()
	const running = run(upload, { TOY_RECORDS: "120000", TOY_HANGS_AT: "110000" }, crash.signal)
	await vi.waitFor(() => expect(maple.files.size).toBe(3), 30_000)
	crash.abort()
	expect((await running).code).toBeNull()
	expect([...maple.files.keys()].toSorted()).toEqual([
		`toy logs ${first} 0`,
		`toy logs ${second} 0`,
		`toy logs ${second} 1`,
	])
	expect(maple.days.has(`toy logs ${second}`)).toBe(false)

	const resumed = await run(upload)
	expect(resumed.code).toBe(0)
	expect(resumed.output).not.toContain(first)
	expect(maple.recordsOf("toy", "logs", second)).toHaveLength(3)
	expect(maple.days.get(`toy logs ${second}`)).toMatchObject({ parts: 1, source_records: 3 })
})

it("splits a large day into parts", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const ran = await run(["upload", ...TOY], { TOY_RECORDS: "120000" })
	expect(ran.output).toContain(`toy logs ${dayBefore(1)} sent records=120000 parts=3 tool_count=120000\n`)
	expect(Arr.map([...maple.files.values()], (file) => file.records.length).toSorted()).toEqual([
		20000, 50000, 50000,
	])
	const bodies = new Set(Arr.map(maple.recordsOf("toy", "logs"), (record) => record.body))
	expect(bodies.size).toBe(120_000)
})

it("sends the rest of a day Maple opened again after it imported a part", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const large = { TOY_RECORDS: "120000" }
	await run(["upload", ...TOY], large)
	const day = `toy logs ${dayBefore(1)}`
	maple.finishImport(`${day} 0`)
	maple.days.delete(day)
	maple.files.delete(`${day} 1`)

	const ran = await run(["upload", ...TOY], large)
	expect(ran.output).toContain(`${day} sent records=120000 parts=3 tool_count=120000\n`)
	expect(ran.output).not.toContain("handed out other records")
	expect(maple.files.size).toBe(3)
	expect(maple.days.has(day)).toBe(true)
})

it("says when a day has other records than the part Maple imported before", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const large = { TOY_RECORDS: "120000" }
	await run(["upload", ...TOY], large)
	const day = `toy logs ${dayBefore(1)}`
	maple.finishImport(`${day} 0`)
	maple.days.delete(day)

	// As many as before, but each file starts one record later.
	const ran = await run(["upload", ...TOY], { ...large, TOY_SKIPS: "1" })
	expect(ran.output).toContain(
		`note: Toy handed out other records of ${day} than before: 120000 now, and Maple holds 120000.`,
	)
})

it("replaces the files Maple refused of a day it imported a part of", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	await run(["upload", ...TOY], { TOY_RECORDS: "120000" })
	const day = `toy logs ${dayBefore(1)}`
	maple.finishImport(`${day} 0`)
	maple.refuse(day)

	const again = ["upload", ...TOY, "--day", dayBefore(1), "--again"]
	const ran = await run(again, { TOY_RECORDS: "119999" })
	expect(ran.output).toContain(`${day} sent records=119999 parts=3`)
	expect(ran.output).not.toContain("handed out other records")

	// The first file stays as it was imported, whatever is read now.
	maple.refuse(day)
	const other = await run(again, { TOY_RECORDS: "4" })
	expect(other.output).toContain(
		`handed out other records of ${day} than before: 4 now, and Maple holds 50000.`,
	)
})

it("cuts records over Maple's limits and says how many", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	for (const command of ["sample", "upload"]) {
		const ran = await run([command, ...TOY, "--signal", "logs"], {
			TOY_HUGE: "yes",
			TOY_RECORDS: "4",
		})
		expect(ran.code, ran.output).toBe(0)
		expect(ran.output).toContain(
			`toy logs ${dayBefore(1)} cut=3: these records were too large for Maple.`,
		)
	}
	const [many, long, wide, small] = maple.recordsOf("toy", "logs")
	const start = `${dayBefore(1)}T00:00:00.00`
	expect(many).toMatchObject({ service: "api", time: `${start}0Z`, body: "line 0" })
	// Four fields and `attributes` itself count too.
	expect(Object.keys(many?.attributes ?? {})).toEqual(Arr.makeBy(995, (index) => `key.${index}`))
	// Only the texts longer than the end that fits lose something.
	expect(long).toMatchObject({
		time: `${start}1Z`,
		source_id: "i".repeat(500),
		attributes: { payload: "ü".repeat(131_072), route: "/orders" },
	})
	expect(long?.body).toBe("b".repeat(131_072))
	expect(wide?.attributes).toEqual(
		Object.fromEntries(Arr.makeBy(256, (index) => [`key.${index}`, "界".repeat(512)])),
	)
	expect(small).toMatchObject({ body: "line 3" })
})

it("waits when Maple is busy", async () => {
	const answers = [
		() => VendorFake.json({ error: { message: "Slow down." } }, 429, { "retry-after": "0.2" }),
		() => VendorFake.json({ error: { message: "Slow down." } }, 429, { "retry-after": "soon" }),
		() => VendorFake.json({ error: { message: "Slow down." } }, 429, { "retry-after": "1" }),
		() => new Response("bad gateway", { status: 502 }),
		dropped,
	]
	const maple = makeFakeMaple({
		days: 1,
		services: ["api"],
		before: (request) => (request.url.includes("/files?") ? answers.shift()?.() : undefined),
	})
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	expect(await run(["upload", ...TOY])).toMatchObject({ code: 0 })
	expect(maple.recordsOf("toy", "logs")).toHaveLength(3)
	expect(filePosts(maple)).toHaveLength(6)
})

it("stops at wrong records and shows them", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	for (const command of ["sample", "upload"]) {
		const ran = await run([command, ...TOY], { TOY_BREAKS_AT: "1" })
		expect(ran.code).toBe(3)
		expect(ran.output).toContain(`wrong record: toy logs ${dayBefore(1)} part 0 line 2\n  field: time\n`)
		expect(ran.output).toContain(`problem: Not within ${dayBefore(1)} UTC.`)
		expect(ran.output).toContain('"body":"<500 characters>"')
	}
	expect(maple.files.size).toBe(0)
	expect(maple.days.size).toBe(0)
})

it("keeps going until every service is live", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api", "web"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const waiting = run(["upload", ...TOY, "--wait", "--every", "1"])
	await vi.waitFor(() => expect(maple.days.has(`toy logs ${dayBefore(1)}`)).toBe(true), 20_000)
	expect(maple.days.has(`toy logs ${dayBefore(0)}`)).toBe(false)
	maple.goLive("api", Date.now() - HOUR)
	maple.goLive("web", Date.now() - HOUR)
	const ended = await waiting
	expect(ended.code).toBe(0)
	expect(ended.output).toContain("complete: every selected day is sent\n")
	expect(maple.days.has(`toy logs ${dayBefore(0)}`)).toBe(true)
})

it("sends nothing when only live data moves", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	maple.decide({ scope: "live" })
	maple.goLive("api")
	const ran = await run(["upload", ...TOY])
	expect(ran).toMatchObject({ code: 0 })
	expect(ran.output).toContain("no history to send: only live data moves")
	expect(filePosts(maple)).toEqual([])
})

it("sends nothing before the person starts the import, and stops when only live data moves", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	maple.decide({ started: false })
	const early = await run(["upload", ...TOY])
	expect(early).toMatchObject({ code: 0 })
	expect(early.output).toContain("waiting: the person has not started the import yet")
	const waiting = run(["upload", ...TOY, "--wait", "--every", "1"])
	await vi.waitFor(() => expect(maple.requests.length).toBeGreaterThan(8), 20_000)
	expect(filePosts(maple)).toEqual([])
	maple.decide({ started: true })
	maple.goLive("api")
	await vi.waitFor(() => expect(maple.days.size).toBeGreaterThan(0), 20_000)
	maple.decide({ scope: "live" })
	expect((await waiting).output).toContain("no history to send: only live data moves")
})

it("sends the issues again when Maple lost their file while it waits", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	const env = { TOY_ISSUES: "2" }
	await run(["inventory", ...TOY], env)
	const waiting = run(["upload", ...TOY, "--wait", "--every", "1"], env)
	const issues = `toy issues ${dayBefore(0)}`
	await vi.waitFor(() => expect(maple.days.has(`toy logs ${dayBefore(1)}`)).toBe(true), 20_000)
	expect(maple.days.has(issues)).toBe(true)
	maple.days.delete(issues)
	maple.files.delete(`${issues} 0`)
	await vi.waitFor(() => expect(maple.days.has(issues)).toBe(true), 20_000)
	expect(maple.recordsOf("toy", "issues")).toHaveLength(2)
	maple.goLive("api", Date.now() - 2 * HOUR)
	expect(await waiting).toMatchObject({ code: 0 })
})

it("keeps the definitions of two items apart whose ids give one file name", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run } = await setUp(maple)
	const boards = `["a/b", "a?b", "A_b"].map((id) => ({ kind: "dashboard", source_id: id, name: id, definition: { id } })),`
	repo.write(
		".maple-migration/toy.mjs",
		repo.read(".maple-migration/toy.mjs").replace("items: [", `items: [...${boards}`),
	)
	const ran = await run(["inventory", ...TOY])
	expect(ran.output).toContain("dashboard a?b is in dashboard-a_b_2.json\n")
	const files = ["dashboard-a_b", "dashboard-a_b_2", "dashboard-A_b_3"]
	expect(Arr.map(files, (file) => JSON.parse(repo.read(`.maple-migration/toy/${file}.json`)).id)).toEqual([
		"a/b",
		"a?b",
		"A_b",
	])
})

it("hides what an adapter prints of the environment", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run } = await setUp(maple)
	repo.write(".maple-migration/keys.env", `# access\nexport TOY_TALKS="yes"\n`)
	const ran = await run(["sample", ...TOY, "--signal", "logs"])
	expect(ran.code).toBe(1)
	expect(ran.output).toContain("the key is [TOY_KEY]")
	expect(ran.output).toContain("failed with [TOY_KEY]")
})

it("takes its keys out of the records", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	expect((await run(["upload", ...TOY], { TOY_LEAKS: "yes" })).code).toBe(0)
	const [record] = maple.recordsOf("toy", "logs")
	expect(record).toMatchObject({ body: "line 0", attributes: { url: "/?key=[TOY_KEY]" } })
})

it("reports the tools Maple ships an adapter for as ready", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run } = await setUp(maple)
	const toy = repo.read(".maple-migration/toy.mjs")
	for (const tool of [...READY_MIGRATION_TOOLS, "sentry-eu", "toy"]) {
		repo.write(".maple-migration/sentry-eu.env", "TOY_KEY=second-key-never-printed\n")
		repo.write(".maple-migration/named.mjs", toy.replace('tool: "toy"', `tool: "${tool}"`))
		await run(["check", "--adapter", "named.mjs"])
	}
	expect(Arr.map([...maple.tools.values()], (tool) => tool.adapter)).toEqual([
		...Arr.map(READY_MIGRATION_TOOLS, () => "ready"),
		"ready",
		"written",
	])
})

it("sends a day an hour after it ended, the newest first", async () => {
	setTime(`${dayBefore(-1)}T00:10:00Z`)
	const maple = makeFakeMaple({ days: 3, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const early = await run(["upload", ...TOY])
	expect(early.code).toBe(0)
	expect(early.output).not.toContain(dayBefore(1))
	expect(early.output).toMatch(new RegExp(`${dayBefore(2)}[^]*${dayBefore(3)}`))
	expect(early.output).toContain("waiting: toy logs")
	expect((await run(["upload", ...TOY, "--day", dayBefore(1)])).output).toContain(
		`toy logs ${dayBefore(1)} can be sent from ${dayBefore(0)}T01:00:00.000Z\nwaiting: toy logs.`,
	)

	setClock(new Date(`${dayBefore(0)}T01:01:00Z`).getTime())
	expect((await run(["upload", ...TOY])).output).toContain(`toy logs ${dayBefore(1)} sent records=3`)
})

it("sends the day of the switch an hour after the last service is live", async () => {
	const today = dayBefore(0)
	setTime(`${today}T12:00:00Z`)
	const maple = makeFakeMaple({ days: 1, services: ["api", "web"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	maple.goLive("api", Date.now() - 5 * HOUR)
	// The range is settled, but a service that is still silent can go live today.
	expect((await run(["upload", ...TOY])).output).toContain("waiting: toy logs")
	maple.goLive("web", Date.now() - HOUR / 2)
	expect((await run(["upload", ...TOY])).output).toContain("waiting: toy logs")
	expect(maple.days.has(`toy logs ${today}`)).toBe(false)
	setClock(Date.now() + HOUR / 2)
	expect((await run(["upload", ...TOY])).output).toContain(`toy logs ${today} sent records=3`)
})

it("says why a day it was asked for is not sent, and never replaces an imported one", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const day = ["upload", ...TOY, "--day", dayBefore(1)]
	expect((await run(day)).output).toContain("sent records=3")
	expect((await run(day)).output).toContain(`toy logs ${dayBefore(1)} is already sent. --again`)
	expect((await run(["upload", ...TOY, "--day", dayBefore(30)])).output).toContain(
		`toy logs ${dayBefore(30)} is outside the selected days, ${dayBefore(1)} to ${dayBefore(1)}`,
	)
	expect((await run([...day, "--again"], { TOY_RECORDS: "4" })).output).toContain("sent records=4")

	maple.finishImport(`toy logs ${dayBefore(1)}`)
	const again = await run([...day, "--again"], { TOY_RECORDS: "4" })
	expect(again).toMatchObject({ code: 0 })
	expect(again.output).toBe(`toy logs ${dayBefore(1)} already imported, not replaced\n`)
	const other = await run([...day, "--again"], { TOY_RECORDS: "120000" })
	expect(other.output).toContain("already imported, not replaced. Toy hands out other records for it now")
	expect(maple.days.get(`toy logs ${dayBefore(1)}`)).toMatchObject({ source_records: 4 })
})

const WAIT = ["upload", ...TOY, "--wait", "--every", "1"]
/** Every wait of the runner a hundred times shorter. */
const FAST = { CLOCK_SPEED: "100" }

it("takes no pause that is not a number of seconds", async () => {
	const { run } = await setUp(makeFakeMaple({ days: 1, services: ["api"] }))
	for (const every of ["5m", "0"]) {
		const refused = await run(["upload", ...TOY, "--wait", "--every", every])
		expect(refused.code).toBe(2)
		expect(refused.output).toContain(`--every takes a number of seconds, not ${every}.`)
	}
})

it("pauses while Maple or the old tool is down, and ends when Maple says no", async () => {
	// The runner tries a request 8 times. The first round ends on an answer, the second on a lost connection.
	const outage = Arr.makeBy(20, (index) =>
		index % 2 === 0 || index === 15 ? dropped : () => new Response("down", { status: 503 }),
	)
	let isOver = false
	const maple = makeFakeMaple({
		days: 1,
		services: ["api"],
		before: (request) => {
			if (!request.url.includes("/files?")) return undefined
			return isOver ? VendorFake.json({ error: { message: "It is over." } }, 409) : outage.shift()?.()
		},
	})
	maple.goLive("api", Date.now() - 2 * HOUR)
	const toolOutage = Arr.makeBy(10, () => () => new Response("down", { status: 502 }))
	const toolUrl = await serve(async () => toolOutage.shift()?.() ?? Response.json({}))
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const env = { ...FAST, TOY_URL: toolUrl }
	const ended = await run(WAIT, env)
	expect(ended.code, ended.output).toBe(0)
	expect(ended.output).toMatch(/paused: GET \S+ answered 502: down\n {2}It goes on by itself/)
	expect(ended.output).toContain("paused: Maple answered 503: down")
	expect(ended.output).toMatch(/paused: \S+ does not answer/)
	expect(ended.output).toContain("complete:")
	expect(maple.recordsOf("toy", "logs")).toHaveLength(6)

	isOver = true
	expect(await run([...WAIT, "--again"], env)).toMatchObject({ code: 5 })
})

it("leaves no part on its way when the old tool fails in the middle of a day", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	// The second part arrives long after a new attempt could have sent the whole day.
	let late: Promise<Response> | undefined
	const handler = async (request: Request) => {
		if (late !== undefined || !request.url.includes("part=1")) return maple.handler(request)
		late = new Promise((arrived) => setTimeout(arrived, 2000)).then(() => maple.handler(request))
		return late
	}
	const answers = [
		() => Response.json({}),
		...Arr.makeBy(8, () => () => new Response("down", { status: 502 })),
	]
	const toolUrl = await serve(async () => answers.shift()?.() ?? Response.json({}))
	const { run } = await setUp({ ...maple, handler })
	await run(["inventory", ...TOY])
	const day = dayBefore(1)
	const ended = await run([...WAIT, "--day", day], {
		...FAST,
		TOY_URL: toolUrl,
		TOY_RECORDS: "120000",
		TOY_ASKS_AT: "110000",
	})
	await late
	expect(ended.code, ended.output).toBe(0)
	expect(ended.output).toContain("answered 502")
	expect(ended.output).toContain(`toy logs ${day} sent records=120000 parts=3`)
	expect(maple.days.get(`toy logs ${day}`)).toMatchObject({ parts: 3, source_records: 120_000 })
})

it("sends nothing to another migration the folder is connected to while it waits", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const waiting = run(WAIT)
	await vi.waitFor(() => expect(maple.days.has(`toy logs ${dayBefore(1)}`)).toBe(true), 20_000)
	const sent = filePosts(maple).length
	maple.switchMigration()
	maple.goLive("api", Date.now() - 2 * HOUR)
	const ended = await waiting
	expect(ended.code, ended.output).toBe(5)
	expect(ended.output).toContain("connected to another migration than the one this upload began with")
	expect(filePosts(maple)).toHaveLength(sent)
})

it("waits as long as Maple asks while it imports, and says why once", async () => {
	const full = Arr.makeBy(
		20,
		() => () =>
			VendorFake.json({ error: { message: "Maple is importing." } }, 429, { "retry-after": "60" }),
	)
	const maple = makeFakeMaple({
		days: 1,
		services: ["api"],
		before: (request) => (request.url.includes("/files?") ? full.shift()?.() : undefined),
	})
	maple.goLive("api", Date.now() - 2 * HOUR)
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const ended = await run(WAIT, { CLOCK_SPEED: "1000" })
	expect(ended.code, ended.output).toBe(0)
	expect(ended.output.split("waiting: Maple is importing.")).toHaveLength(2)
	expect(ended.output).not.toContain("paused")
	expect(maple.recordsOf("toy", "logs")).toHaveLength(6)
})

it("does not take back that a tool is read", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["check", ...TOY])
	expect(maple.tools.get("toy")?.state).toBe("reading")
	await run(["inventory", ...TOY])
	const reports = maple.calls.length
	expect(await run(["check", ...TOY], { TOY_KEY: "" })).toMatchObject({ code: 4 })
	expect(await run(["check", ...TOY])).toMatchObject({ code: 0 })
	expect(maple.tools.get("toy")?.state).toBe("read")
	expect(maple.calls).toHaveLength(reports)
})

it("sends nothing of a tool the person left out", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY], { TOY_ISSUES: "2" })
	const toy = maple.tools.get("toy")
	if (toy) maple.tools.set("toy", { ...toy, state: "skipped" })
	expect((await run(["upload", ...TOY], { TOY_ISSUES: "2" })).output).toContain("toy is left out")
	expect(maple.files.size).toBe(0)
})

it("says when no adapter is for the tool it was asked for", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	const ran = await run(["upload", ...TOY, "--tool", "toi"])
	expect(ran.code).toBe(2)
	expect(ran.output).toContain("No adapter named here is for toi. They are for toy.")
})

it("hides a token that stands alone in an address", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	const listed = await run(["inventory", ...TOY], {
		TOY_ADDRESS: "https://ghp_0123456789@shop.example/hook",
	})
	expect(listed.code, listed.output).toBe(0)
	const name = maple.items.get("toy alert a-1")?.name
	expect(name).toContain("[TOY_ADDRESS]@shop.example")
	expect(name).not.toContain("ghp_0123456789")
})

it("keeps two accounts of one tool apart", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api", "api-eu"] })
	const { repo, run } = await setUp(maple)
	const named = (tool: string) =>
		repo.read(".maple-migration/toy.mjs").replace('tool: "toy"', `tool: "${tool}"`)
	repo.write(".maple-migration/sentry.mjs", named("sentry"))
	repo.write(".maple-migration/sentry-eu.mjs", named("sentry-eu"))
	const both = ["--adapter", "sentry.mjs", "--adapter", "sentry-eu.mjs"]
	// The key of the first account is not used for the second.
	const missing = await run(["check", ...both])
	expect(missing.code).toBe(4)
	expect(missing.output).toContain("put it as NAME=value into")
	expect(missing.output).toContain(".maple-migration/sentry-eu.env")

	repo.write(".maple-migration/sentry-eu.env", "TOY_KEY=second-key-never-printed\nTOY_RECORDS=2\n")
	repo.write(".maple-migration/services.json", '{"sentry-eu":{"api":"api-eu"}}')
	for (const command of ["check", "inventory", "upload"]) {
		const ran = await run([command, ...both])
		expect(ran.code, ran.output).toBe(0)
		expect(ran.output).not.toContain("second-key-never-printed")
	}
	const servicesOf = (tool: string) => Arr.map(maple.recordsOf(tool, "logs"), (record) => record.service)
	expect(servicesOf("sentry")).toEqual(["api", "api", "api"])
	expect(servicesOf("sentry-eu")).toEqual(["api-eu", "api-eu"])
})

it("takes the keys of any tool from its own file when it has one", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run } = await setUp(maple)
	const toy = repo.read(".maple-migration/toy.mjs")
	repo.write(".maple-migration/toy-eu.mjs", toy.replace('tool: "toy"', 'tool: "toy-eu"'))
	repo.write(".maple-migration/toy-eu.env", "TOY_KEY=second-key-never-printed\nTOY_RECORDS=2\n")
	const both = [...TOY, "--adapter", "toy-eu.mjs"]
	for (const command of ["inventory", "upload"]) {
		expect(await run([command, ...both])).toMatchObject({ code: 0 })
	}
	expect(maple.recordsOf("toy", "logs")).toHaveLength(3)
	expect(maple.recordsOf("toy-eu", "logs")).toHaveLength(2)
})

it("leaves words alone that a short value is part of", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	expect((await run(["check", ...TOY], { TOY_KEY: "toy" })).output).toBe("access: ok for Toy\n")
	expect(maple.tools.get("toy")?.state).toBe("reading")
})

it("sends a key to no other server", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	await run(["inventory", ...TOY])
	const strangers: Array<Request> = []
	const stranger = await serve(async (request) => {
		strangers.push(request)
		return Response.json({})
	})
	const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })
	const server = await serve(async (request) => {
		const { pathname } = new URL(request.url)
		if (pathname === "/here") return redirect("/there")
		return pathname === "/away" ? redirect(stranger) : Response.json({})
	})
	const away = await run(["upload", ...TOY], { TOY_URL: `${server}/away` })
	expect(away.code).toBe(1)
	expect(away.output).toContain(`${server} redirects to ${stranger}. The key was not sent there.`)
	expect(strangers).toHaveLength(0)
	expect(await run(["upload", ...TOY], { TOY_URL: `${server}/here` })).toMatchObject({ code: 0 })
})

it("closes its folder on every start and reports no key to Maple", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run } = await setUp(maple)
	const keys = repo.path(".maple-migration/keys.env")
	repo.write(".maple-migration/keys.env", "OTHER_API_KEY=another-key-to-hide\n")
	chmodSync(keys, 0o644)
	chmodSync(repo.path(".maple-migration"), 0o755)
	await run(["tool"])
	expect(statSync(keys).mode & 0o777).toBe(0o600)
	expect(statSync(repo.path(".maple-migration")).mode & 0o777).toBe(0o700)

	const listed = await run(["inventory", ...TOY], { TOY_ADDRESS: "http://reader:pass%2Fword@toy.example" })
	expect(listed.code, listed.output).toBe(0)
	expect(listed.output).not.toContain("pass%2Fword")
	expect(maple.items.get("toy alert a-1")).toMatchObject({
		name: "Calls http://reader:[TOY_ADDRESS]@toy.example",
		reason: "It sends [TOY_KEY] along.",
	})
	const bare = await run(["inventory", ...TOY], { TOY_ADDRESS: "http://reader:100%secret@toy.example" })
	expect(bare.code, bare.output).toBe(0)
	expect(bare.output).not.toContain("100%secret")
	await run(["tool", "report_migration_problem", '{"problem":"another-key-to-hide and pass/word"}'])
	expect(maple.calls.at(-1)?.input).toEqual({ problem: "[OTHER_API_KEY] and pass/word" })
})

it("stops at the number of issues Maple takes and says so", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	const env = { TOY_ISSUES: "20010" }
	await run(["inventory", ...TOY], env)
	expect(maple.items.get("toy other older-issues")).toMatchObject({
		name: "10 older issues",
		state: "cannot_move",
	})
	const ran = await run(["upload", ...TOY], env)
	expect(ran.code, ran.output).toBe(0)
	expect(ran.output).toContain("note: Maple takes 20000 issues per migration.")
	expect(maple.recordsOf("toy", "issues")).toHaveLength(20_000)
	expect(maple.recordsOf("toy", "issues").at(-1)).toMatchObject({ source_id: "19999" })
})

it("says that issues asked for by an older day are sent as they are now", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { run } = await setUp(maple)
	const env = { TOY_ISSUES: "2" }
	await run(["inventory", ...TOY], env)
	const ran = await run(["upload", ...TOY, "--signal", "issues", "--day", dayBefore(3)], env)
	expect(ran.output).toContain(
		`toy issues have no past days: they are sent as they are now, as ${dayBefore(0)}`,
	)
	expect(ran.output).toContain(`toy issues ${dayBefore(0)} sent records=2`)

	// The day alone is what Maple tells the agent to send again when it refused the file.
	maple.files.clear()
	const again = await run(["upload", ...TOY, "--day", dayBefore(0), "--again"], env)
	expect(again.output).toContain(`toy issues ${dayBefore(0)} sent records=2`)
})

it("counts the issues of the other tools again after a restart, and says nothing about missing history", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["api"] })
	const { repo, run } = await setUp(maple)
	const other = repo.read(".maple-migration/toy.mjs").replace('tool: "toy"', 'tool: "other"')
	// It has issues and nothing else.
	repo.write(
		".maple-migration/other.mjs",
		other.replace('{ signal: "logs", days: 30, records: 30 * Number(ctx.env.TOY_RECORDS) },', ""),
	)
	await run(["inventory", ...TOY], { TOY_ISSUES: "15000" })
	await run(["upload", ...TOY], { TOY_ISSUES: "15000" })

	const adapter = ["--adapter", "other.mjs"]
	const env = { TOY_ISSUES: "6000" }
	await run(["inventory", ...adapter], env)
	const ran = await run(["upload", ...adapter], env)
	expect(ran.code, ran.output).toBe(0)
	expect(ran.output).toContain(`other issues ${dayBefore(0)} sent records=5000`)
	expect(ran.output).toContain("complete: every selected day is sent")
	expect(ran.output).not.toContain("no history to send")
	expect(maple.recordsOf("other", "issues")).toHaveLength(5000)
})
