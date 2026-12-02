import { Result, Array as Arr } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { all, expect as expectView, expectAll, given, role, scene } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { AppRoute } from "../../route"
import { FrameMessage } from "./kit/frame"
import { type CodeReviewTab, codeReviewLayout } from "./kit/layout"
import { context, githubStatusOf, names, NOW, window } from "./kit/test-fixtures"
import * as PullRequests from "./pull-requests/model"
import { Message, type Model } from "./tabs"
import { init, routeChanged, update } from "./tabs-update"

const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const resolved = FrameMessage.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })

/** Pull requests with its window and the GitHub status answered. */
const pullRequestsLoaded = (): Model => {
	const entered = init(AppRoute.CodeReviewPullRequests({ search: {} }), context).model
	const frame = (message: FrameMessage) =>
		Message.GotPullRequestsMessage({ message: PullRequests.Message.GotFrameMessage({ message }) })
	const windowed = pageUpdate(entered, frame(resolved)).model
	if (windowed.tab._tag !== "PullRequests") return windowed
	return Arr.reduce(
		[
			frame(
				FrameMessage.CompletedFetchGithubStatus({
					key: windowed.tab.model.frame.githubStatus.key ?? "",
					result: Result.succeed(githubStatusOf([{ name: "payments", reviewed: true }])),
				}),
			),
		],
		windowed,
		(model, message) => pageUpdate(model, message).model,
	)
}

describe("code review tabs", () => {
	test("a tab change keeps the instance: the GitHub status is not read again", () => {
		const moved = routeChanged(pullRequestsLoaded(), AppRoute.CodeReviewCi({ search: {} }), context)
		expect(moved.model.tab._tag).toBe("Ci")
		expect(names(moved.commands)).toContain("ResolveCodeReviewWindow")
		expect(names(moved.commands)).not.toContain("FetchCodeReviewGithubStatus")
	})

	test("an answer for a tab already left is dropped", () => {
		const moved = routeChanged(pullRequestsLoaded(), AppRoute.CodeReviewCi({ search: {} }), context).model
		const late = pageUpdate(
			moved,
			Message.GotPullRequestsMessage({
				message: PullRequests.Message.GotFrameMessage({ message: resolved }),
			}),
		)
		expect(late.model).toBe(moved)
	})
})

describe("code review tab strip", () => {
	const config = {
		update: (active: CodeReviewTab, _message: never) => ({ model: active }),
		view: (active: CodeReviewTab, h: HtmlBuilder<never>) =>
			codeReviewLayout({ h, active, search: {} }, []),
	}

	test("exactly one tab link is the current page", () => {
		scene(
			config,
			given<CodeReviewTab>("pull-requests"),
			expectAll(all.role("link", { current: "page" })).toHaveCount(1),
			expectView(role("link", { name: "Pull requests", current: "page" })).toExist(),
		)
		scene(
			config,
			given<CodeReviewTab>("analytics"),
			expectAll(all.role("link", { current: "page" })).toHaveCount(1),
			expectView(role("link", { name: "Analytics", current: "page" })).toExist(),
		)
	})
})
