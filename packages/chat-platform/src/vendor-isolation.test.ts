/**
 * The rule the package exists for, checked rather than trusted.
 *
 * Nothing outside a connector's own directory may name a chat vendor — not an identifier, not a
 * string, not a comment, not a test fixture, and not a FILE NAME. The exceptions are the two
 * registries, which have to name what they register. Tests outside a connector directory use a
 * fake connector, `testchat`.
 *
 * A source scan rather than a convention because the drift this prevents is invisible in review:
 * one platform's name in a shared type, a route or a column, and adding the next platform stops
 * being a directory and a line.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { Array as Arr, String as Str } from "effect"

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))

/** Trees that must stay vendor-neutral. A new surface that drives connectors is added here. */
const GUARDED_ROOTS = ["packages/chat-platform/src", "apps/chat-bot/src"]

/**
 * The vendor-neutral files this feature owns elsewhere in the repo: the table, the public contract,
 * the service that drives an install, both routes and the dashboard card. A new generic file
 * belongs on this list; that is what makes the guard cover it.
 */
const GUARDED_FILES = [
	"packages/db/src/tables/chat-workspaces.ts",
	"packages/domain/src/http/v2/integrations-chat.ts",
	"packages/backend-integrations/src/services/integrations/ChatWorkspaceService.ts",
	"packages/backend-integrations/src/services/integrations/ChatWorkspaceService.test.ts",
	"packages/backend-integrations/src/services/integrations/chat-workspace-rows.ts",
	"packages/backend-integrations/src/services/integrations/chat-outbound.ts",
	// Alert delivery through a connector: the transport and the host half that posts. The
	// transport's test is not listed — it drives the shared dispatcher, whose deps name every
	// provider.
	"packages/backend-notifications/src/services/notifications/delivery/transports/chat.ts",
	"packages/backend-notifications/src/services/notifications/ChatAlertPoster.ts",
	"packages/backend-notifications/src/services/notifications/ChatAlertPoster.test.ts",
	// The user-linking half: one table, its queries, and the revocation that ends a link.
	"packages/db/src/tables/chat-identities.ts",
	"packages/backend-integrations/src/services/integrations/chat-identity-rows.ts",
	"packages/backend-lifecycle/src/services/lifecycle/MembershipRevocationService.ts",
	"apps/api/src/routes/v2/integrations-chat.http.ts",
	"apps/api/src/routes/chat-integration.http.ts",
	// The dashboard's integrations page: the catalog and the chat card, dialog and callback.
	"apps/web/src/pages/integrations/model/catalog.ts",
	"apps/web/src/pages/integrations/model/chat.ts",
	"apps/web/src/pages/integrations/model/chat-callback.ts",
]

const VENDORS = ["discord", "hazel", "slack", "teams", "telegram", "whatsapp"]

const SELF = fileURLToPath(import.meta.url)

const sourcesUnder = (dir: string): Array<string> =>
	Arr.flatMap(readdirSync(dir, { withFileTypes: true }), (entry) => {
		const full = join(dir, entry.name)
		// A directory whose parent is `connectors` IS a connector: everything in it is vendor code.
		if (entry.isDirectory()) return basename(dir) === "connectors" ? [] : sourcesUnder(full)
		return Str.endsWith(".ts")(entry.name) ? [full] : []
	})

/** The registries name what they register; nothing else on those lines does anything else. */
const isRegistration = (line: string): boolean =>
	Str.startsWith("import ")(line) ||
	Str.includes("export const connectors")(line) ||
	Str.includes("export const chatConnectorManifests")(line)

const offendingLines = (
	file: string,
	allow: ReadonlyArray<string>,
	exempt: (line: string) => boolean,
): Array<string> => {
	const offenders: Array<string> = []
	Arr.forEach(Str.split("\n")(readFileSync(file, "utf8")), (line, index) => {
		const lowered = Str.toLowerCase(line)
		if (!Arr.some(VENDORS, (vendor) => !allow.includes(vendor) && Str.includes(vendor)(lowered))) return
		if (exempt(line)) return
		offenders.push(`${relative(repoRoot, file)}:${index + 1}: ${Str.trim(line)}`)
	})
	return offenders
}

const never = (): boolean => false

describe("vendor isolation", () => {
	/**
	 * Without this the guard can pass by reading nothing. `sourcesUnder` throws on a root that has
	 * been moved, but a root that survives as an empty directory would leave every check below
	 * iterating an empty list — green, and enforcing nothing.
	 */
	it("actually reads every root it guards", () => {
		for (const root of GUARDED_ROOTS) {
			expect(sourcesUnder(join(repoRoot, root)).length, `${root} has no sources`).toBeGreaterThan(0)
		}
	})

	for (const root of GUARDED_ROOTS) {
		it(`keeps ${root} free of vendor names`, () => {
			const registries = [
				join(repoRoot, root, "connectors", "index.ts"),
				join(repoRoot, root, "connectors", "manifests.ts"),
			]
			const sources = Arr.filter(sourcesUnder(join(repoRoot, root)), (file) => file !== SELF)
			const offenders = Arr.flatMap(sources, (file) =>
				offendingLines(file, [], registries.includes(file) ? isRegistration : never),
			)

			expect(offenders).toEqual([])
		})

		/**
		 * A connector DIRECTORY is exempt, so `sourcesUnder` never descends into it — but a loose
		 * file beside those directories is not, and its contents alone would not catch a name that
		 * lives only in the file name. `connectors/<vendor>-helpers.ts` is the case.
		 */
		it(`keeps ${root} free of vendor file names`, () => {
			const offenders = Arr.map(
				Arr.filter(
					Arr.filter(sourcesUnder(join(repoRoot, root)), (file: string) => file !== SELF),
					(file) => {
						const name = Str.toLowerCase(basename(file))
						return Arr.some(VENDORS, (vendor) => Str.includes(vendor)(name))
					},
				),
				(file) => relative(repoRoot, file),
			)

			expect(offenders).toEqual([])
		})
	}

	it("keeps the files this feature owns elsewhere free of vendor names and guards files that exist", () => {
		const offenders = Arr.flatMap(GUARDED_FILES, (path) =>
			offendingLines(join(repoRoot, path), [], never),
		)
		expect.soft(offenders).toEqual([])

		const missing = Arr.filter(
			GUARDED_FILES,
			(path) => statSync(join(repoRoot, path), { throwIfNoEntry: false }) === undefined,
		)
		expect.soft(missing).toEqual([])
	})
})
