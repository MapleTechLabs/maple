// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr } from "effect"
import { Mount } from "foldkit"
import { describe, expect, it } from "vitest"
import { MountRunningClock, toolStandalone } from "../../../../page/investigations/conversation/kit/view-tool"
import { taskCard, taskSheetId } from "../../../../page/investigations/conversation/kit/view-task"
import { held, nulls, pair } from "./parity-pairs"
import type { TaskPart, ToolPart } from "./ui-message"
import { TaskCard } from "./view-task"
import { ToolStandalone } from "./view-tool"

const TOOL: ToolPart = {
	_tag: "dynamic-tool",
	toolCallId: "child-1",
	toolName: "search_logs",
	state: "output-available",
	input: { query: "timeout" },
	output: { content: [{ type: "text", text: "12 matches" }] },
}

const task = (fields: Partial<TaskPart>): TaskPart => ({
	_tag: "task",
	toolCallId: "task-1",
	agent: "explorer",
	prompt: "Find where checkout times out",
	status: "completed",
	messages: [
		{
			id: "m1",
			role: "assistant",
			parts: [{ _tag: "text", text: "Looking at logs", state: "done" }, TOOL],
		},
	],
	...fields,
})

const TASKS: ReadonlyArray<TaskPart> = [
	task({ answer: "The payments call times out after 30s." }),
	task({ status: "running", messages: [] }),
	task({ status: "error", errorText: "budget exceeded" }),
	task({ status: "aborted", messages: [] }),
	task({ budgetExhausted: true, agent: "unknown-agent", answer: "Partial." }),
]

const openHost = { isOpen: () => true }

const foldkitCard = (part: TaskPart, isOpen: boolean) => (h: Parameters<typeof taskCard>[0]) =>
	taskCard(
		h,
		{
			dialog: (id) => Dialog.init(taskSheetId(id), "sheet", { isOpen }),
			onDialog: (id, message) => ({ id, message }),
			richText: (text) => h.p([], [text]),
			tool: (tool) => toolStandalone(h, tool, { isOpen: () => false, onToggle: (id) => ({ id }) }),
			clockMount: Mount.mapMessage(MountRunningClock(), () => ({ clock: true })),
		},
		part,
	)

const nativeCard = (part: TaskPart, isOpen: boolean) => (h: Parameters<typeof TaskCard>[0]) =>
	TaskCard(
		h,
		{
			isOpen: isOpen ? openHost.isOpen : () => false,
			onOpen: (id) => ({ open: id }),
			onClose: (id) => ({ close: id }),
			richText: (text) => h.p(text),
			tool: (tool) => ToolStandalone(h, tool, { isOpen: () => false, onToggle: (id) => ({ id }) }),
			hasClock: true,
		},
		part,
	)

describe("task card parity", () => {
	it.each([false, true])("draws each run's line and sheet (open %s)", async (isOpen) => {
		expect(
			await held(`task-${isOpen}`, 
				Arr.map(TASKS, (part) => pair(foldkitCard(part, isOpen), nativeCard(part, isOpen))),
			),
		).toEqual(nulls(TASKS.length))
	})
})
