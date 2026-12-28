#!/usr/bin/env node
// Moves history from another observability tool to Maple. One file, no dependencies, Node 18.17+ or Bun.
// How to use it: https://maple.dev/migrate.md
// How to write an adapter for a tool Maple has none for: https://maple.dev/migrate/spec.md
import { createHash } from "node:crypto"
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { createGzip, gunzipSync } from "node:zlib"

const USAGE = `node .maple-migration/run.mjs <command>

  connect <code> [--api <url>]        connect this folder with the code from the prompt
  tool                                list Maple's tools
  tool <name> --schema                what a tool takes
  tool <name> '<json>' | @file.json   call a tool and print its answer
  check     --adapter <file>          is the access to the old tool enough
  inventory --adapter <file>          count its data, list its dashboards and alerts, report both
  sample    --adapter <file>          check a few records per signal, nothing is stored
  upload    --adapter <file> [--wait] send every selected day Maple does not have yet

  --adapter can be given more than once. --tool, --signal and --day narrow a command down.
  --wait    wait for the person to start the import, then keep going until the last day is sent
  --every   seconds between two looks while waiting (60)
  --again   send days again that Maple has and has not imported yet`

const EXIT = { failed: 1, usage: 2, records: 3, access: 4, refused: 5, later: 6 }
const USER_AGENT = "maple-migrate/1"
/** Tools whose adapter comes from Maple. */
const READY = ["sentry", "posthog", "signoz"]
const SIGNALS = ["logs", "traces", "metrics", "events", "issues"]
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Maple takes 8 MiB packed, 64 MiB unpacked and 50,000 records per file. Stay a little below. */
const PART = { packed: 7 * 1024 * 1024, unpacked: 60 * 1024 * 1024, records: 50_000 }
const PARTS_AT_ONCE = 3
/** One record: 1 MiB as JSON and 1,000 keys, with those inside its fields. */
const RECORD = { bytes: 1024 * 1024, keys: 1000 }
/** Maple takes this many issues per migration. */
const ISSUES_MAX = 20_000
const SAMPLE_RECORDS = 200
const SAMPLE_DAYS_BACK = 7

const SCRIPT = fileURLToPath(import.meta.url)
const SCRIPT_DIR = dirname(SCRIPT)
/** Key, notes and definitions live here, next to the script when it was put there. */
const HOME =
	basename(SCRIPT_DIR) === ".maple-migration" ? SCRIPT_DIR : join(process.cwd(), ".maple-migration")
const CONNECTION = join(HOME, "connection.json")
const KEYS = join(HOME, "keys.env")
/** A second account of a tool Maple has an adapter for, such as `datadog-eu`. */
const isSecondAccount = (tool) => READY.some((ready) => tool.startsWith(`${ready}-`))
/** A tool with a file of its own only has the keys in it. A second account always needs one. */
const keysFileOf = (tool) => {
	const own = join(HOME, `${tool}.env`)
	return isSecondAccount(tool) || existsSync(own) ? own : KEYS
}
const SERVICES = join(HOME, "services.json")
/** What the files of a day held when Maple took them. */
const sentFileOf = (migration, tool, signal, day) =>
	join(HOME, "sent", `${migration.id}-${tool}-${signal}-${day}.json`)

/** Ends the run with a message an agent can act on. */
class Stop extends Error {
	constructor(code, message) {
		super(message)
		this.code = code
	}
}

/** An answer that is not a success, thrown by `ctx.json`. */
class HttpError extends Error {
	constructor(method, url, status, text) {
		super(`${method} ${url.origin}${url.pathname} answered ${status}: ${text.slice(0, 300)}`)
		this.status = status
		this.text = text
	}
}

// ---------------------------------------------------------------------------------------------
// Output

/** Value to name. None of these values is ever printed or reported to Maple. */
const hidden = new Map()
const hide = (value, name) => {
	hidden.set(value, name)
	hidden.set(encodeURIComponent(value), name)
	hidden.set(JSON.stringify(value).slice(1, -1), name)
}
/**
 * The keys as they stand in a line of JSON, and what the records get instead. That is never longer than
 * the key, so a text at Maple's limit stays within it.
 */
const keysInLines = new Map()
/** A short value is no key, and hiding it would garble other words. */
const hideKey = (value, name) => {
	if (value.length <= 7) return
	hide(value, name)
	keysInLines.set(JSON.stringify(value).slice(1, -1), `[${name}]`.slice(0, value.length))
}
/** The password of an address such as `http://user:password@host`, or what stands alone there: `https://token@host`. */
const hidePasswordIn = (address, name) => {
	if (!URL.canParse(address)) return
	const { username, password: given } = new URL(address)
	const password = given || (username.length > 7 ? username : "")
	if (password === "") return
	hidden.set(password, name)
	try {
		hide(decodeURIComponent(password), name)
	} catch {
		// A bare `%` stands for itself.
	}
}
const clean = (text) => {
	let shown = text
	// The longest first: an address before the password in it.
	const values = [...hidden].sort(([one], [other]) => other.length - one.length)
	for (const [value, name] of values) shown = shown.split(value).join(`[${name}]`)
	return shown
}
/** Ends a text that is too long between two words. */
const cutText = (text, most) =>
	text.length <= most ? text : `${text.slice(0, most - 1).replace(/\s+\S*$/, "")}…`
const print = (text) => process.stdout.write(`${clean(text)}\n`)

/** The record without its long values. */
const shorten = (record) =>
	JSON.stringify(record, (_, value) =>
		typeof value === "string" && value.length > 200 ? `<${value.length} characters>` : value,
	)

// ---------------------------------------------------------------------------------------------
// Requests

const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, ms)))

/** How long a server asks to wait, from `retry-after` or a rate limit reset header. */
const askedWait = (headers) => {
	const after = headers.get("retry-after")
	if (after) {
		const wait = /^[\d.]+$/.test(after) ? Number(after) * 1000 : new Date(after).getTime() - Date.now()
		if (!Number.isNaN(wait)) return wait
	}
	for (const [name, value] of headers) {
		if (!/rate-?limit-reset$/i.test(name) || !/^[\d.]+$/.test(value)) continue
		// A point in time in seconds, or seconds from now.
		return Number(value) > 1e9 ? Number(value) * 1000 - Date.now() : Number(value) * 1000
	}
	return null
}
const isUsedUp = (headers) => {
	for (const [name, value] of headers) if (/rate-?limit-remaining$/i.test(name)) return Number(value) <= 0
	return false
}

/** A 501 stays: the server does not have what was asked for. */
const isDown = (status) => status >= 500 && status !== 501

/** Whether waiting helps: no network, a busy server or one that is down. Everything else needs somebody. */
const isPassing = (error) =>
	error instanceof Stop
		? error.code === EXIT.later
		: error.status === 429 ||
			isDown(error.status) ||
			/^(ECONN|ENOTFOUND|ENETDOWN|ENETUNREACH|EHOSTUNREACH|EAI_|ETIMEDOUT|EPIPE|UND_ERR)/.test(
				error.cause?.code ?? error.code ?? "",
			)

const reasonOf = (error) => error.cause?.message || error.cause?.code || error.message

/** Per server: no request before this time, because its limit is used up. */
const pausedUntil = new Map()

/** `fetch` that follows a redirect only on the same server, so no key ends up on another one. */
const fetchThere = async (url, init) => {
	let at = url
	let asked = init
	for (let hops = 0; hops < 10; hops++) {
		const response = await fetch(at, { ...asked, redirect: "manual" })
		const location = response.headers.get("location")
		if (init.redirect === "manual" || !location || response.status < 300 || response.status > 399) {
			return response
		}
		await response.body?.cancel()
		at = new URL(location, at)
		if (at.origin !== url.origin) {
			throw new Stop(
				EXIT.failed,
				`${url.origin} redirects to ${at.origin}. The key was not sent there. If that is the right server, use its address.`,
			)
		}
		if (response.status < 307) asked = { ...asked, method: "GET", body: undefined }
	}
	throw new Stop(EXIT.failed, `${url.origin}${url.pathname} redirects in a circle`)
}

/** Why Maple asks to wait, said once each. */
const saidWaits = new Set()

/**
 * A request that waits for rate limits and tries again after 429, 5xx and a lost connection.
 * `once` is for calls that must not run twice: a lost connection ends them. `stream` leaves the
 * body unread, for answers too large for memory. `toMaple` says why Maple asks to wait, and with
 * `--wait` does so for as long as it asks.
 */
const request = async (address, init = {}, { once = false, stream = false, toMaple = false } = {}) => {
	const url = new URL(address)
	const headers = new Headers(init.headers)
	if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT)
	for (let attempt = 1; ; attempt++) {
		await sleep((pausedUntil.get(url.origin) ?? 0) - Date.now())
		let response
		let text
		let lost
		try {
			response = await fetchThere(url, { ...init, headers })
			if (!stream) text = await response.text()
		} catch (error) {
			if (error instanceof Stop) throw error
			lost = error
		}
		let isAskedByMaple = false
		if (lost === undefined) {
			const wait = askedWait(response.headers)
			if (wait !== null && isUsedUp(response.headers)) pausedUntil.set(url.origin, Date.now() + wait)
			const isBusy = response.status === 429 || (once ? response.status === 503 : isDown(response.status))
			isAskedByMaple = toMaple && response.status === 429 && response.headers.has("retry-after")
			if (isAskedByMaple && options.wait) attempt = 1
			if (!isBusy || attempt === 8) {
				return { url, status: response.status, headers: response.headers, text, response }
			}
			if (stream) await response.body?.cancel()
		} else if (once || attempt === 8) {
			throw new Stop(EXIT.later, `${url.origin} does not answer: ${reasonOf(lost)}`)
		}
		// Some servers send their rate limit headers with every answer. After an error they only count
		// when the limit is used up.
		const isAsked =
			lost === undefined &&
			(response.status === 429 || response.headers.has("retry-after") || isUsedUp(response.headers))
		const pause =
			(isAsked ? askedWait(response.headers) : null) ??
			Math.min(500 * 2 ** (attempt - 1), 30_000) * (0.75 + Math.random() / 2)
		if (isAskedByMaple) {
			const line = `waiting: ${messageOf(text)}`
			if (!saidWaits.has(line)) print(line)
			saidWaits.add(line)
		} else if (pause > 10_000) print(`  waiting ${Math.ceil(pause / 1000)} s for ${url.host}`)
		await sleep(pause)
	}
}

const parseJson = (text) => {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

/** What an answer of Maple says in words. */
const messageOf = (text) => {
	const body = parseJson(text)
	return body?.error?.message ?? body?.message ?? text.slice(0, 300)
}

const json = async (address, init = {}) => {
	const { url, status, headers, text } = await request(address, init)
	const body = parseJson(text)
	if (status >= 400 || body === null) throw new HttpError(init.method ?? "GET", url, status, text)
	return { body, headers }
}

// ---------------------------------------------------------------------------------------------
// Maple

/** The connection of a command that must not go on with another one, should somebody connect meanwhile. */
let pinned

const connection = () => {
	if (pinned) return pinned
	if (!existsSync(CONNECTION)) {
		throw new Stop(EXIT.refused, "Not connected. Run: node .maple-migration/run.mjs connect <code from the prompt>")
	}
	const saved = JSON.parse(readFileSync(CONNECTION, "utf8"))
	hideKey(saved.key, "MAPLE_KEY")
	return saved
}

const maple = async (path, init = {}, options) => {
	const { api, key } = connection()
	const { status, text } = await request(
		`${api}${path}`,
		{ ...init, headers: { authorization: `Bearer ${key}`, accept: "application/json", ...init.headers } },
		{ ...options, toMaple: true },
	)
	const body = parseJson(text)
	if (status < 400 && body !== null) return body
	const said = messageOf(text)
	if (status === 401) {
		throw new Stop(
			EXIT.refused,
			`Maple does not accept the saved key: ${said}\nThe key ends when the migration is finished or stopped in Maple. If it is still open, run connect with the code from the prompt: it replaces the old connection. If that code is used up, ask the person to copy the prompt in Maple again.`,
		)
	}
	throw new Stop(status === 429 || status >= 500 ? EXIT.later : EXIT.refused, `Maple answered ${status}: ${said}`)
}

const post = (body) => ({
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
})

const rpc = async (method, params, options) => {
	const init = post({ jsonrpc: "2.0", id: 1, method, params })
	const answer = await maple(
		"/mcp",
		{ ...init, headers: { ...init.headers, accept: "application/json, text/event-stream" } },
		options,
	)
	if (answer.error) throw new Stop(EXIT.refused, `Maple refused ${params?.name ?? method}: ${answer.error.message}`)
	return answer.result
}

const callTool = async (name, input, options) => {
	const cleaned = JSON.parse(
		JSON.stringify(input, (_, value) => (typeof value === "string" ? clean(value) : value)),
	)
	const result = await rpc("tools/call", { name, arguments: cleaned }, options)
	const text = (result.content ?? []).map((part) => part.text ?? "").join("\n")
	// What Maple says of an error that passes by itself.
	const isLater = /\bRetry(?:ing)? in about \d+ ?s/.test(text)
	if (result.isError) throw new Stop(isLater ? EXIT.later : EXIT.refused, `${name} failed: ${text}`)
	return text
}

const currentMigration = async () => {
	const { migration } = await maple("/v2/migrations/current")
	if (migration === null) throw new Stop(EXIT.refused, "There is no migration. Start one in Maple.")
	if (migration.stopped_at || migration.finished_at) {
		throw new Stop(
			EXIT.refused,
			`This migration was ${migration.stopped_at ? "stopped" : "finished"} in Maple. A person can start a new one there.`,
		)
	}
	return migration
}

const sendFile = async (migration, file, options = {}) => {
	const query = new URLSearchParams({
		tool: file.tool,
		signal: file.signal,
		day: file.day,
		part: String(file.part),
		...(options.checkOnly ? { check_only: "true" } : undefined),
	})
	const answer = await maple(`/v2/migrations/${migration.id}/files?${query}`, {
		method: "POST",
		headers: { "content-type": "application/gzip" },
		body: file.body,
	})
	if (answer.accepted) return answer
	const lines = gunzipSync(file.body).toString("utf8").split("\n")
	const wrong = answer.errors.map(({ line, field, problem }) =>
		[
			`wrong record: ${file.tool} ${file.signal} ${file.day} part ${file.part} line ${line}`,
			`  field: ${field ?? "(the record)"}`,
			`  problem: ${problem}`,
			`  record: ${shorten(parseJson(lines[line - 1] ?? "") ?? lines[line - 1])}`,
		].join("\n"),
	)
	throw new Stop(
		EXIT.records,
		`${answer.error_count} wrong records, nothing of this file was kept. Fix the adapter and run the command again.\n${wrong.join("\n")}`,
	)
}

// ---------------------------------------------------------------------------------------------
// Adapters

const readKeys = (file) => {
	const keys = {}
	if (!existsSync(file)) return keys
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const found = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line)
		if (found) keys[found[1]] = found[2].replace(/^(["'])(.*)\1$/, "$2")
	}
	return keys
}

/** On every start: nobody else may read the folder, and no key in it is printed or reported. */
const protectHome = () => {
	if (!existsSync(HOME)) return
	chmodSync(HOME, 0o700)
	for (const file of readdirSync(HOME)) {
		if (!file.endsWith(".env")) continue
		chmodSync(join(HOME, file), 0o600)
		for (const [name, value] of Object.entries(readKeys(join(HOME, file)))) {
			if (/key|token|secret|password/i.test(name)) hideKey(value, name)
			hidePasswordIn(value, name)
		}
	}
}

/** Nested data as flat attributes: `{ http: { method: "GET" } }` becomes `{ "http.method": "GET" }`. */
const attributes = (source, prefix = "", into = {}) => {
	for (const [key, value] of Object.entries(source ?? {})) {
		if (value === null || value === undefined || Number.isNaN(value)) continue
		if (Array.isArray(value)) {
			into[prefix + key] = value.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
		} else if (typeof value === "object") attributes(value, `${prefix}${key}.`, into)
		else into[prefix + key] = value
	}
	return into
}

const loadAdapter = async (file) => {
	const ours = [join(SCRIPT_DIR, file), join(SCRIPT_DIR, "adapters", file)]
	// A bare name is one of ours first, a path is where it says.
	const places = basename(file) === file ? [...ours, resolve(file)] : [resolve(file), ...ours]
	const path = places.find((place) => existsSync(place))
	if (path === undefined) throw new Stop(EXIT.usage, `No adapter at ${places.join(" or ")}`)
	const adapter = (await import(pathToFileURL(path).href)).default
	const missing = ["tool", "name", "env", "check", "inventory", "read", "count"].filter(
		(part) => adapter?.[part] === undefined,
	)
	if (missing.length > 0) throw new Stop(EXIT.failed, `${path} has no ${missing.join(", ")} in its default export`)
	const keysFile = keysFileOf(adapter.tool)
	const keys = readKeys(keysFile)
	const env = {}
	const unset = []
	for (const [name, about] of Object.entries(adapter.env)) {
		const value = (keysFile === KEYS && process.env[name]) || keys[name] || about.default
		if (!value) unset.push(name)
		else {
			env[name] = value
			if (!about.public && value !== about.default) hideKey(value, name)
			hidePasswordIn(value, name)
		}
	}
	const log = (text) => print(`  ${text}`)
	// `fetch` with the waiting and retrying, for answers that are not one JSON document.
	const waitingFetch = async (address, init) => (await request(address, init, { stream: true })).response
	return { adapter, unset, ctx: { env, json, fetch: waitingFetch, sleep, log, attributes } }
}

/** Reports a tool. One that is read already stays read, whatever a later check finds. */
const reportAccess = async (adapter, report) => {
	const { tools } = await currentMigration()
	if (tools.some((entry) => entry.id === adapter.tool && entry.state === "read")) return
	await reportTool(adapter, report)
}

const reportTool = (adapter, report) =>
	callTool("report_migration_tools", {
		tools: [
			{
				tool: adapter.tool,
				name: adapter.name,
				adapter: READY.includes(adapter.tool) || isSecondAccount(adapter.tool) ? "ready" : "written",
				...report,
			},
		],
	})

const needsAccess = async ({ adapter, unset }, problem) => {
	const wanted = unset.map((name) => `${name} (${adapter.env[name].about})`)
	const note = problem ?? `Missing: ${wanted.join(", ")}`
	// In Maple a person reads it who has to make the token.
	const how = adapter.access ? ` How: ${adapter.access.about}` : ""
	const seen = problem ?? `Missing: ${unset.join(", ")}.${how}`
	await reportAccess(adapter, {
		state: "needs_access",
		note: cutText(clean(seen), 500),
		...(adapter.access ? { access_url: adapter.access.url } : undefined),
	})
	throw new Stop(
		EXIT.access,
		[
			`access: missing for ${adapter.name}. ${note}`,
			...(adapter.access ? [`  create it: ${adapter.access.url}`, `  how: ${adapter.access.about}`] : []),
			`  then put it as NAME=value into ${keysFileOf(adapter.tool)}`,
		].join("\n"),
	)
}

/** From this tool's service names to those in Maple, where they differ: for one tool, or for all. */
const serviceNames = (tool) => {
	const names = existsSync(SERVICES) ? JSON.parse(readFileSync(SERVICES, "utf8")) : {}
	return (service) => {
		const own = names[tool]?.[service] ?? names[service]
		return typeof own === "string" ? own : service
	}
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)
const today = () => dayOf(Date.now())
/** The day as an adapter gets it: `end` is not included, and is now for today. */
const windowOf = (day) => {
	const start = new Date(`${day}T00:00:00.000Z`)
	if (Number.isNaN(start.getTime())) throw new Stop(EXIT.usage, `Not a day like 2026-12-01: ${day}`)
	return { day, start, end: new Date(Math.min(start.getTime() + DAY_MS, Date.now())) }
}

async function* recordsOf({ adapter, ctx }, signal, window, seen) {
	const nameOf = serviceNames(adapter.tool)
	for await (const record of adapter.read({ signal, ...window }, ctx)) {
		const service = nameOf(record.service)
		if (service) seen.add(service)
		yield { ...record, service }
	}
}

/** Fields that are null are left out: the records know no null. Texts and lists end after `most`. */
const lineOf = (record, most = Infinity) => {
	let line = JSON.stringify(record, (_, value) => {
		if (value === null) return undefined
		return (typeof value === "string" || Array.isArray(value)) && value.length > most ? value.slice(0, most) : value
	})
	for (const [key, placeholder] of keysInLines) line = line.replaceAll(key, placeholder)
	return Buffer.from(`${line}\n`)
}

const keysIn = (value) =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value).length : 0
const keyCount = (record) => Object.values(record).reduce((sum, value) => sum + keysIn(value), keysIn(record))

const OPEN_FIELDS = ["attributes", "properties", "resource"]

/** The line of a record. One Maple would refuse for its size loses its last attributes and the ends of its longest texts. */
const fittingLineOf = (record) => {
	const whole = lineOf(record)
	if (whole.length <= RECORD.bytes && keyCount(record) <= RECORD.keys) return { line: whole, isCut: false }
	const kept = JSON.parse(whole)
	let surplus = keyCount(kept) - RECORD.keys
	for (const field of OPEN_FIELDS) {
		if (surplus <= 0 || !kept[field]) continue
		const entries = Object.entries(kept[field])
		kept[field] = Object.fromEntries(entries.slice(0, Math.max(0, entries.length - surplus)))
		surplus -= entries.length
	}
	let line = lineOf(kept)
	// Texts keep 512 characters, because a name or an id can have 500. After that attributes go, at last all.
	for (let most = RECORD.bytes / 2; line.length > RECORD.bytes && most >= 0.5; most /= 2) {
		for (const field of OPEN_FIELDS) {
			if (most >= 512 || !kept[field]) continue
			kept[field] = Object.fromEntries(Object.entries(kept[field]).slice(0, most))
		}
		line = lineOf(kept, Math.max(most, 512))
	}
	return { line, isCut: line.length < whole.length }
}
const sayCut = (name, cut) => {
	if (cut === 0) return
	print(
		`${name} cut=${cut}: these records were too large for Maple. Each kept its first attributes, up to ${RECORD.keys} keys, and the start of its longest texts.`,
	)
}

/** Packs records into files within the limits. Holds one packed file in memory, never a day. */
async function* partsOf(records) {
	const start = () => {
		const gzip = createGzip()
		const hash = createHash("sha256")
		const chunks = []
		const part = { records: 0, cut: 0, unpacked: 0, packed: 0, pending: 0, held: [], heldBytes: 0 }
		gzip.on("data", (chunk) => {
			chunks.push(chunk)
			part.packed += chunk.length
			part.pending = 0
		})
		const flush = () =>
			new Promise((done, failed) => {
				const held = Buffer.concat(part.held)
				part.held = []
				part.heldBytes = 0
				gzip.write(held, (error) => (error ? failed(error) : done()))
			})
		return {
			part,
			add: async (line, isCut) => {
				part.records += 1
				if (isCut) part.cut += 1
				part.unpacked += line.length
				part.pending += line.length
				hash.update(line)
				part.held.push(line)
				part.heldBytes += line.length
				if (part.heldBytes > 65_536) await flush()
			},
			end: async () => {
				if (part.heldBytes > 0) await flush()
				await new Promise((done, failed) => gzip.on("end", done).on("error", failed).end())
				return {
					records: part.records,
					cut: part.cut,
					digest: hash.digest("hex"),
					body: Buffer.concat(chunks),
				}
			},
		}
	}
	let open = null
	for await (const record of records) {
		const { line, isCut } = fittingLineOf(record)
		if (
			open !== null &&
			(open.part.records === PART.records ||
				open.part.unpacked + line.length > PART.unpacked ||
				open.part.packed + open.part.pending + line.length > PART.packed)
		) {
			yield await open.end()
			open = null
		}
		open ??= start()
		await open.add(line, isCut)
	}
	if (open !== null) yield await open.end()
}

/** The first records of the newest day that has any. */
const sampleOf = async (loaded, signal, seen = new Set()) => {
	const lastDays = Array.from({ length: SAMPLE_DAYS_BACK }, (_, back) => dayOf(Date.now() - (back + 1) * DAY_MS))
	const days = signal === "issues" ? [today()] : (options.day ?? lastDays)
	for (const day of days) {
		const records = []
		for await (const record of recordsOf(loaded, signal, windowOf(day), seen)) {
			records.push(record)
			if (records.length === SAMPLE_RECORDS) break
		}
		if (records.length > 0) return { day, records }
	}
	return { day: null, records: [] }
}

// ---------------------------------------------------------------------------------------------
// Commands

const connect = async ([code]) => {
	if (!code) throw new Stop(EXIT.usage, "The code is missing: node .maple-migration/run.mjs connect <code from the prompt>")
	hide(code, "CODE")
	const api = (options.api ?? "https://api.maple.dev").replace(/\/+$/, "")
	const { status, text } = await request(`${api}/api/auth/cli/device/token`, post({ deviceCode: code }))
	const answer = parseJson(text)
	if (status >= 400 || answer === null) {
		throw new Stop(status >= 500 || status === 429 ? EXIT.later : EXIT.refused, `Maple answered ${status}: ${text.slice(0, 300)}`)
	}
	if (answer.status !== "complete") {
		throw new Stop(
			EXIT.refused,
			"This code does not work: it connects one agent, once, within an hour, and only at the Maple API in the prompt. Ask the person to copy the prompt in Maple again.",
		)
	}
	hide(answer.token, "MAPLE_KEY")
	mkdirSync(HOME, { recursive: true, mode: 0o700 })
	writeFileSync(CONNECTION, JSON.stringify({ api, key: answer.token }), { mode: 0o600 })
	chmodSync(CONNECTION, 0o600)
	// Keeps the folder out of git even where nobody ignores it.
	writeFileSync(join(HOME, ".gitignore"), "*\n")
	if (!existsSync(KEYS)) {
		writeFileSync(KEYS, "# Access to the old tools, one NAME=value per line. Stays on this machine.\n", {
			mode: 0o600,
		})
	}
	const ignore = join(dirname(HOME), ".gitignore")
	if (existsSync(ignore)) {
		const lines = readFileSync(ignore, "utf8")
		if (!/^\/?\.maple-migration\/?\s*$/m.test(lines)) {
			appendFileSync(ignore, `${lines.endsWith("\n") || lines === "" ? "" : "\n"}.maple-migration/\n`)
		}
	}
	print(`connected: ${api}`)
	print(`  the key is in ${CONNECTION}, readable only by you, ignored by git`)
	print(`next: node ${relative(process.cwd(), SCRIPT)} tool get_migration '{"agent":"<your name>"}'`)
}

const tool = async ([name, input]) => {
	if (name === undefined || options.schema) {
		const { tools } = await rpc("tools/list", {})
		if (name === undefined) {
			for (const entry of tools) print(`${entry.name}: ${(entry.description ?? "").split(/(?<=\.)\s/)[0]}`)
			return
		}
		const found = tools.find((entry) => entry.name === name)
		if (found === undefined) throw new Stop(EXIT.usage, `Maple has no tool ${name} for this key`)
		print(`${found.description}\n${JSON.stringify(found.inputSchema, null, 2)}`)
		return
	}
	const text = input?.startsWith("@") ? readFileSync(input.slice(1), "utf8") : (input ?? "{}")
	const parsed = parseJson(text)
	if (parsed === null) throw new Stop(EXIT.usage, "The input is not JSON. For long input use @file.json.")
	print(await callTool(name, parsed, { once: true }))
}

const check = async (loaded) => {
	const { adapter, ctx, unset } = loaded
	if (unset.length > 0) return needsAccess(loaded)
	const answer = await adapter.check(ctx)
	if (!answer.ok) return needsAccess(loaded, answer.problem)
	await reportAccess(adapter, { state: "reading" })
	print(`access: ok for ${adapter.name}`)
}

const inventory = async (loaded) => {
	const { adapter, ctx } = loaded
	pinned = connection()
	await reportAccess(adapter, { state: "reading" })
	const { signals, items } = await adapter.inventory(ctx)
	for (const signal of signals) {
		// The size of a sample times the number of records, for tools that don't tell the size.
		if (signal.signal === "issues" || signal.unavailable || !signal.records || signal.bytes != null) continue
		const { records } = await sampleOf(loaded, signal.signal)
		if (records.length === 0) continue
		signal.isEstimate = true
		const size = records.reduce((sum, record) => sum + lineOf(record).length, 0)
		signal.bytes = Math.round((size / records.length) * signal.records)
	}
	const issues = signals.find((signal) => signal.signal === "issues")?.records ?? 0
	if (issues > ISSUES_MAX) {
		items.push({
			kind: "other",
			source_id: "older-issues",
			name: `${issues - ISSUES_MAX} older issues`,
			state: "cannot_move",
			reason: `Maple takes ${ISSUES_MAX} issues per migration, those seen last.`,
		})
	}
	const folder = join(HOME, adapter.tool)
	mkdirSync(folder, { recursive: true, mode: 0o700 })
	const files = new Set()
	for (const item of items) {
		if (item.definition === undefined) continue
		const name = `${item.kind}-${String(item.source_id).replace(/[^\w.-]+/g, "_")}`
		let file = `${name}.json`
		// Two ids can end up with one name, also where the disk takes `aB` and `ab` for the same.
		for (let next = 2; files.has(file.toLowerCase()); next++) file = `${name}_${next}.json`
		files.add(file.toLowerCase())
		if (file !== `${name}.json`) print(`${item.kind} ${item.source_id} is in ${file}`)
		writeFileSync(join(folder, file), JSON.stringify(item.definition, null, 2), { mode: 0o600 })
	}
	for (let from = 0; from < items.length; from += 100) {
		await callTool("link_migration_items", {
			items: items.slice(from, from + 100).map((item) => ({
				tool: adapter.tool,
				kind: item.kind,
				source_id: String(item.source_id),
				name: clean(item.name).slice(0, 200),
				...(item.kind_name ? { kind_name: clean(item.kind_name).slice(0, 40) } : undefined),
				...(item.detail ? { detail: cutText(clean(item.detail), 200) } : undefined),
				state: item.state ?? "found",
				...(item.source_url ? { source_url: item.source_url } : undefined),
				...(item.reason ? { reason: cutText(clean(item.reason), 500) } : undefined),
			})),
		})
	}
	await reportTool(adapter, {
		state: "read",
		signals: signals.map((signal) => ({
			signal: signal.signal,
			days: signal.days ?? null,
			records: signal.records ?? null,
			bytes: signal.bytes ?? null,
			unavailable: signal.unavailable ?? null,
		})),
	})
	for (const signal of signals) {
		print(
			signal.unavailable
				? `${adapter.tool} ${signal.signal} unavailable: ${signal.unavailable}`
				: `${adapter.tool} ${signal.signal} days=${signal.days ?? "?"} records=${signal.records ?? "?"} bytes=${signal.bytes ?? "?"}${signal.isEstimate ? " (estimated from a sample)" : ""}`,
		)
	}
	for (const item of items) {
		print(`${adapter.tool} ${item.kind} ${item.source_id} ${item.state ?? "found"} ${JSON.stringify(item.name)}`)
	}
	print(`reported to Maple: ${signals.length} signals, ${items.length} items`)
	if (items.some((item) => item.definition !== undefined)) print(`definitions: ${folder}/<kind>-<id>.json`)
}

const unknownServices = (migration, seen) => {
	const known = new Set(migration.services.map((service) => service.name))
	return [...seen].filter((service) => !known.has(service))
}
const serviceHint = (unknown) =>
	`not among the services reported to Maple: ${unknown.join(", ")}. If one has another name in Maple, write {"<tool>": {"old name": "name in Maple"}} to ${SERVICES}`

const sample = async (loaded) => {
	const { adapter } = loaded
	const migration = await currentMigration()
	const reported = migration.tools.find((entry) => entry.id === adapter.tool)?.signals ?? []
	const signals = options.signal ?? reported.filter((entry) => !entry.unavailable).map((entry) => entry.signal)
	if (signals.length === 0) {
		throw new Stop(EXIT.usage, `Maple knows no signal of ${adapter.name} yet. Run inventory first, or name one with --signal.`)
	}
	for (const signal of signals) {
		const seen = new Set()
		const { day, records } = await sampleOf(loaded, signal, seen)
		if (records.length === 0) {
			print(`${adapter.tool} ${signal} no records in the days looked at. Name a day that has some with --day.`)
			continue
		}
		for await (const part of partsOf(records)) {
			await sendFile(migration, { tool: adapter.tool, signal, day, part: 0, body: part.body }, { checkOnly: true })
			sayCut(`${adapter.tool} ${signal} ${day}`, part.cut)
		}
		print(`${adapter.tool} ${signal} ${day} ok: ${records.length} records are right, nothing was stored`)
		print(`  first: ${shorten(records[0])}`)
		print(`  services: ${[...seen].join(", ")}`)
		const unknown = unknownServices(migration, seen)
		if (unknown.length > 0) print(`  ${serviceHint(unknown)}`)
	}
}

async function* limited(records, most) {
	let count = 0
	for await (const record of records) {
		if (count === most) {
			print(`note: Maple takes ${ISSUES_MAX} issues per migration. The ones seen last were sent, the older ones stay behind.`)
			return
		}
		count += 1
		yield record
	}
}

/**
 * Sends one day, or leaves it when it is complete and Maple has imported it. Of a day that is not
 * complete, Maple keeps the parts it has imported and takes the others.
 */
const sendDay = async (loaded, migration, { signal, day, isComplete, most = Infinity }, seen) => {
	const { adapter, ctx } = loaded
	// The same end for reading and counting.
	const window = windowOf(day)
	const sending = new Set()
	const sentFile = sentFileOf(migration, adapter.tool, signal, day)
	const digests = existsSync(sentFile) ? JSON.parse(readFileSync(sentFile, "utf8")) : []
	mkdirSync(dirname(sentFile), { recursive: true, mode: 0o700 })
	let failure
	let isImported = false
	let hasChanged = false
	let parts = 0
	let records = 0
	let cut = 0
	try {
		for await (const { body, digest, records: held, cut: heldCut } of partsOf(limited(recordsOf(loaded, signal, window, seen), most))) {
			// The first part goes alone. Its answer says whether the day can still be replaced.
			if (parts === 1) await Promise.all(sending)
			else if (sending.size === PARTS_AT_ONCE) await Promise.race(sending)
			if (failure || isImported) break
			const part = parts
			const sent = sendFile(migration, { tool: adapter.tool, signal, day, part, body })
				.then((answer) => {
					if (answer.state === "stored") {
						digests[part] = digest
						// At once and never half written: a run that is killed has to know later what it sent.
						writeFileSync(`${sentFile}.new`, JSON.stringify(digests), { mode: 0o600 })
						renameSync(`${sentFile}.new`, sentFile)
						return
					}
					isImported ||= isComplete
					hasChanged ||= digests[part] != null && digests[part] !== digest
				})
				.catch((error) => {
					failure ??= error
				})
				.finally(() => sending.delete(sent))
			sending.add(sent)
			parts += 1
			records += held
			cut += heldCut
		}
	} finally {
		// Also after a read error: a part that arrives later would open the day again.
		await Promise.all(sending)
	}
	if (failure) throw failure
	if (isImported) {
		const change = hasChanged ? `. ${adapter.name} hands out other records for it now, which Maple does not get. Tell the person.` : ""
		print(`${adapter.tool} ${signal} ${day} already imported, not replaced${change}`)
		return
	}
	const counted = await adapter.count({ signal, ...window }, ctx)
	const { data: stored } = await maple(
		`/v2/migrations/${migration.id}/days`,
		post({ tool: adapter.tool, days: [{ signal, day, parts, source_records: counted ?? null }] }),
	)
	const differs = counted != null && counted !== records ? " DIFFERS" : ""
	print(
		`${adapter.tool} ${signal} ${day} sent records=${records} parts=${parts} tool_count=${counted ?? "unknown"}${differs}`,
	)
	sayCut(`${adapter.tool} ${signal} ${day}`, cut)
	const held = stored.find((entry) => entry.signal === signal && entry.day === day)?.uploaded_records ?? records
	if (held !== records || hasChanged) {
		print(
			`note: ${adapter.name} handed out other records of ${adapter.tool} ${signal} ${day} than before: ${records} now, and Maple holds ${held}. Maple keeps the files it has imported, so this day may lack records or hold some twice. Tell the person.`,
		)
	}
}

/** Newest first, as Maple imports them. */
const daysBetween = (from, to) => {
	const days = []
	for (let at = new Date(to).getTime(); at >= new Date(from).getTime(); at -= DAY_MS) days.push(dayOf(at))
	return days
}

/**
 * When a day can be sent: an hour after it ended, for records the old tool gets late. The day of the
 * switch only matters up to the last service's first live data, once every service has some.
 */
const readyAt = (migration, row, day) => {
	const end = new Date(day).getTime() + DAY_MS
	const live = migration.services.filter((service) => !service.skipped).map((service) => service.live_since)
	const isSwitch = row.settled && day === row.to_day && !live.includes(null)
	const lastLive = isSwitch && live.length > 0 ? Math.max(...live.map((time) => new Date(time).getTime())) : Infinity
	return Math.min(end, lastLive) + HOUR_MS
}

/** The import stopped at a file of this day. */
const isPartlyRefused = (entry) =>
	entry.error !== null && entry.imported_records + entry.cut_records + entry.refused_records < entry.uploaded_records

/** Issues Maple has of the other tools, as it counts them: the largest day of each. */
const issuesOfOthers = (days, slug) => {
	const most = new Map()
	for (const { tool: other, uploaded_records: records } of days) {
		if (other !== slug) most.set(other, Math.max(most.get(other) ?? 0, records))
	}
	return [...most.values()].reduce((sum, count) => sum + count, 0)
}

/** Sends what is missing. Returns what it waits for, or null when nothing is left. */
const sendMissing = async (adapters, state) => {
	const { done, told } = state
	for (;;) {
		const migration = await currentMigration()
		state.migrationId ??= migration.id
		if (migration.id !== state.migrationId) {
			throw new Stop(
				EXIT.refused,
				"This folder is connected to another migration than the one this upload began with. Nothing was sent to the new one. If it is the right one, start the upload again.",
			)
		}
		if (migration.scope === "live") {
			print("no history to send: only live data moves")
			return null
		}
		if (migration.import_approved_at === null) {
			return "waiting: the person has not started the import yet. They do that on the migration page in Maple."
		}
		const rows = []
		const waiting = []
		/** Days asked for with `--day` that were not sent, and why. */
		const notes = []
		let sent = 0
		let hasSentIssues = false
		for (const loaded of adapters) {
			const { tool: slug } = loaded.adapter
			const known = migration.tools.find((entry) => entry.id === slug)
			if (known?.state === "skipped") {
				if (!done.has(slug)) print(`${slug} is left out of the migration, nothing of it is sent`)
				done.add(slug)
				continue
			}
			const isWanted = (signal) => options.signal === undefined || options.signal.includes(signal)
			const send = async (which) => {
				const seen = new Set()
				await sendDay(loaded, migration, which, seen)
				done.add(`${slug} ${which.signal} ${which.day}`)
				sent += 1
				// At once: the days that follow still take a corrected name.
				const unknown = unknownServices(migration, seen).filter((service) => !told.has(service))
				if (unknown.length > 0) print(`note: ${serviceHint(unknown)}`)
				for (const service of unknown) told.add(service)
			}
			const daysOf = async (query) =>
				(await maple(`/v2/migrations/${migration.id}/days?${new URLSearchParams(query)}`)).data
			// Issues are sent as they are now, under the day of the upload.
			const hasIssues = known?.signals.some((entry) => entry.signal === "issues" && !entry.unavailable)
			const isIssuesDay = options.day === undefined || options.signal !== undefined || options.day.includes(today())
			if (hasIssues && isWanted("issues") && isIssuesDay) {
				hasSentIssues = true
				const sentBefore = await daysOf({ signal: "issues" })
				const isSent = sentBefore.some((entry) => entry.tool === slug && entry.day === today() && entry.uploaded)
				// Maple opens this day again too when it lost a file of it.
				if (!isSent || (options.again && !done.has(`${slug} issues ${today()}`))) {
					const most = Math.max(0, ISSUES_MAX - issuesOfOthers(sentBefore, slug))
					if (options.day && !options.day.includes(today())) {
						print(`${slug} issues have no past days: they are sent as they are now, as ${today()}`)
					}
					await send({ signal: "issues", day: today(), isComplete: isSent, most })
				}
			}
			for (const row of migration.history) {
				if (row.tool !== slug || !isWanted(row.signal) || !row.from_day || row.unavailable) continue
				rows.push(row)
				const listed = await daysOf({ tool: slug, signal: row.signal })
				const complete = new Set(listed.filter((entry) => entry.uploaded).map((entry) => entry.day))
				// Maple imported some files of such a day and takes new ones for those it refused.
				const refused = new Set(listed.filter(isPartlyRefused).map((entry) => entry.day))
				const days = daysBetween(row.from_day, row.to_day)
				// Days asked for by name wait for nothing but themselves.
				let isOpen = options.day === undefined && !row.settled
				for (const day of options.day ?? days) {
					const name = `${slug} ${row.signal} ${day}`
					// Maple opens a day again when it lost a file of it.
					if (done.has(name) && complete.has(day)) continue
					if (!days.includes(day)) {
						notes.push(`${name} is outside the selected days, ${row.from_day} to ${row.to_day}`)
					} else if (complete.has(day) && !options.again) {
						notes.push(`${name} is already sent. --again replaces it as long as it is not imported`)
					} else if (Date.now() < readyAt(migration, row, day)) {
						notes.push(`${name} can be sent from ${new Date(readyAt(migration, row, day)).toISOString()}`)
						isOpen = true
					} else await send({ signal: row.signal, day, isComplete: complete.has(day) && !refused.has(day) })
				}
				if (isOpen) waiting.push(`${slug} ${row.signal}`)
			}
		}
		// Sending took time: Maple may want more days by now.
		if (sent > 0) continue
		const line = `waiting: ${waiting.join(", ")}. The last days follow an hour after they end, and once every service sends to Maple.`
		if (options.day && rows.length > 0) {
			if (waiting.length > 0) return [...notes, line].join("\n")
			for (const note of notes) print(note)
			return null
		}
		if (rows.length === 0 && !hasSentIssues) {
			print("no history to send: none is selected in Maple for this, or inventory has not run yet")
			return null
		}
		if (waiting.length === 0) {
			print("complete: every selected day is sent")
			return null
		}
		return line
	}
}

const upload = async (adapters) => {
	const state = {
		/** The migration of the first pass. Somebody can connect the folder to another one meanwhile. */
		migrationId: undefined,
		/** Days that were sent, as `tool signal day`. */
		done: new Set(),
		/** Service names Maple does not know that were printed already. */
		told: new Set(),
	}
	const every = Number(options.every ?? 60)
	if (!(every > 0 && every < Infinity)) {
		throw new Stop(EXIT.usage, `--every takes a number of seconds, not ${options.every}.`)
	}
	let said
	for (;;) {
		let line
		try {
			line = await sendMissing(adapters, state)
		} catch (error) {
			if (!options.wait || !isPassing(error)) throw error
			line = `paused: ${error.message}\n  It goes on by itself.`
		}
		if (line === null) return
		if (line !== said) print(line)
		if (!options.wait) return
		said = line
		await sleep(every * 1000)
	}
}

// ---------------------------------------------------------------------------------------------

let options = {}

const main = async () => {
	let parsed
	try {
		const flag = { type: "boolean" }
		const text = { type: "string" }
		const many = { type: "string", multiple: true }
		parsed = parseArgs({
			allowPositionals: true,
			options: {
				api: text,
				every: text,
				adapter: many,
				tool: many,
				signal: many,
				day: many,
				wait: flag,
				again: flag,
				schema: flag,
				help: flag,
			},
		})
	} catch (error) {
		throw new Stop(EXIT.usage, `${error.message}\n\n${USAGE}`)
	}
	options = parsed.values
	protectHome()
	const [command, ...rest] = parsed.positionals
	if (options.help || command === undefined) return print(USAGE)
	if (command === "connect") return connect(rest)
	if (command === "tool") return tool(rest)
	if (!["check", "inventory", "sample", "upload"].includes(command)) {
		throw new Stop(EXIT.usage, `There is no command ${command}.\n\n${USAGE}`)
	}
	const wrong = options.signal?.find((signal) => !SIGNALS.includes(signal))
	if (wrong) throw new Stop(EXIT.usage, `There is no signal ${wrong}. It is one of ${SIGNALS.join(", ")}.`)
	if (options.adapter === undefined) throw new Stop(EXIT.usage, "Name the adapter: --adapter sentry.mjs")
	connection()
	const all = await Promise.all(options.adapter.map(loadAdapter))
	const adapters = all.filter(({ adapter }) => options.tool === undefined || options.tool.includes(adapter.tool))
	const missing = options.tool?.find((name) => !all.some(({ adapter }) => adapter.tool === name))
	if (missing) {
		throw new Stop(EXIT.usage, `No adapter named here is for ${missing}. They are for ${all.map(({ adapter }) => adapter.tool).join(", ")}.`)
	}
	if (command !== "check") {
		for (const loaded of adapters) if (loaded.unset.length > 0) await needsAccess(loaded)
	}
	if (command === "upload") return upload(adapters)
	for (const loaded of adapters) await { check, inventory, sample }[command](loaded)
}

main().catch((error) => {
	if (error instanceof Stop) {
		process.exitCode = error.code
		print(`stopped: ${error.message}`)
	} else if (error instanceof HttpError) {
		const isRefused = error.status === 401 || error.status === 403
		process.exitCode = isRefused ? EXIT.access : isPassing(error) ? EXIT.later : EXIT.failed
		print(`stopped: ${error.message}`)
	} else if (isPassing(error)) {
		process.exitCode = EXIT.later
		print(`stopped: ${error.message}`)
	} else {
		process.exitCode = EXIT.failed
		print(`error: ${error.stack}`)
	}
})
