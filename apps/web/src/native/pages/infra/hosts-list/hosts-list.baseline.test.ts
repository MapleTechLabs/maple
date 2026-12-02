// Baselines: the Foldkit hosts list's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import * as InstallModal from "../../../../page/infra/kit/install-modal"
import { Message } from "../../../../page/infra/hosts/list/message"
import type { Model } from "../../../../page/infra/hosts/list/model"
import { init, update } from "../../../../page/infra/hosts/list/update"
import { view } from "../../../../page/infra/hosts/list/view"
import { HOSTS_STATES, type HostsAnswers, INGEST_KEY, NOW, orgId, WINDOW } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const install = (message: InstallModal.Message) => Message.GotInstallMessage({ message })

const stepsOf = (answers: HostsAnswers): ReadonlyArray<Step> => [
	() => [install(InstallModal.Message.CompletedFetchIngestKey({ result: Result.succeed(INGEST_KEY) }))],
	() => [
		Message.GotFrameMessage({
			message: Frame.Message.CompletedResolveWindow({
				window: WINDOW,
				nowMs: NOW,
				locale: "en-US",
				mode: "Load",
			}),
		}),
	],
	(model) =>
		answers.hosts === undefined
			? []
			: [
					Message.CompletedFetchHosts({
						key: model.hosts.key ?? "",
						result:
							"ok" in answers.hosts
								? Result.succeed(answers.hosts.ok)
								: Result.fail(answers.hosts.failed),
					}),
				],
	() => (answers.isInstallOpen === true ? [install(InstallModal.Message.ClickedOpen())] : []),
]

export const hostsFoldkitModel = (answers: HostsAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("hosts list baselines", () => {
	it.each(HOSTS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(hostsFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
