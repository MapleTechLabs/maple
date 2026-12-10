import { Option } from "effect"

/**
 * `onKeyDown`: Enter never inserts a newline; arrows, Tab and Escape drive an open list. The
 * handler carries no list state: `update` reads the open list and its active row.
 */
export const whereKeyHandler =
	<M>(isOpen: boolean, messages: Readonly<{ enter: M; move: (step: number) => M; tab: M; dismiss: M }>) =>
	(key: string): Option.Option<M> => {
		if (key === "Enter") return Option.some(messages.enter)
		if (!isOpen) return Option.none()
		switch (key) {
			case "ArrowDown":
				return Option.some(messages.move(1))
			case "ArrowUp":
				return Option.some(messages.move(-1))
			case "Tab":
				return Option.some(messages.tab)
			case "Escape":
				return Option.some(messages.dismiss)
			default:
				return Option.none()
		}
	}
