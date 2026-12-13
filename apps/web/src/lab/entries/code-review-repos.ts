// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import { GithubIntegrationStatus, VcsRepositoryId } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import { defineNativePage } from "../../island"
import { settingsPageSpec } from "../../pages/code-review/settings"
import { settingsIslandFixturePage } from "../../pages/code-review/settings/fixtures"
import { SETTINGS, type SettingsAnswers, STATUS } from "../../pages/code-review/settings/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-repos?item=<state>`: the Code Review Settings tab (Effect UI) inside the real
// shell over 246 fixture repositories: all of them, the reviewed ones, a search with no match.
// The fixture repositories exist nowhere to write to, so a switch stays in flight.

const NAMES = [
	"web",
	"api",
	"mobile-ios",
	"mobile-android",
	"worker-proxy",
	"worker-proxy-go",
	"k8s-manifests",
	"ios-quickstart",
	"objc-quickstart",
	"checkout",
	"dashboard",
	"sdk-js",
	"sdk-python",
	"sdk-go",
	"docs",
	"infra",
	"terraform-modules",
	"billing-service",
	"analytics-pipeline",
	"marketing-site",
]

const REPOSITORIES = Arr.makeBy(246, (i) => {
	const base = NAMES[Num.remainder(i, NAMES.length)] ?? "repo"
	const name = i < NAMES.length ? base : `${base}-${floor(Num.divideUnsafe(i, NAMES.length))}`
	return {
		id: Schema.decodeSync(VcsRepositoryId)(`00000000-0000-4000-8000-${Str.padStart(12, "0")(String(i))}`),
		fullName: `acme/${name}`,
		htmlUrl: `https://github.com/acme/${name}`,
		isPrivate: Num.remainder(i, 7) !== 0,
		status: "active" as const,
		syncStatus: "ready" as const,
		lastSyncedAt: null,
		lastSyncError: null,
		trackedBranch: null,
		branches: [],
		prReviewEnabled: i === 8 || i === 9,
		pullRequestsOpened7d: Num.remainder(Num.multiply(i, 7), 23),
	}
})

const MANY = Schema.decodeSync(GithubIntegrationStatus)({
	...Schema.encodeSync(GithubIntegrationStatus)(STATUS),
	repositories: REPOSITORIES,
})

const ITEMS = ["all", "reviewed", "no-match"] as const

const answersOf = (item: (typeof ITEMS)[number]): SettingsAnswers => {
	const base = { settings: { ok: SETTINGS }, github: { ok: MANY } }
	switch (item) {
		case "all":
			return base
		case "reviewed":
			return { ...base, repoFilter: "reviewed" }
		case "no-match":
			return { ...base, repoSearch: "zzz" }
	}
}

export const lab = nativeShellLab("Code review repositories", {
	path: "/lab/code-review-repos",
	items: ITEMS,
	route: AppRoute.CodeReviewSettings(),
	orgId: "org_acme",
	page: (item) =>
		defineNativePage("CodeReviewSettings", settingsIslandFixturePage(answersOf(item)), settingsPageSpec),
})
