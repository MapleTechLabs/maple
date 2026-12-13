/**
 * What the sandbox Durable Object asks its container to do.
 *
 * Kept apart from `worker.ts` so it can be unit-tested without a Worker runtime: everything here
 * is a function of {@link SandboxContainer}, which the Durable Object implements over
 * `ctx.container`.
 *
 * Two facts about that container drive most of the shape below. Commands run one fresh process
 * each, so nothing carries from one into the next. And a tool call should answer in seconds while
 * a cold `git clone` of a real repository takes far longer, so the clone runs in the background
 * and callers poll it.
 */
import { ceil, floor } from "@maple/math"
import {
	SANDBOX_COMMAND_ENV,
	SANDBOX_COMMAND_HOME_VAR,
	SANDBOX_CHECKOUT_GRACE_MINUTES,
	SANDBOX_MAX_CHECKOUTS,
	SANDBOX_MIRROR_DIR,
	SANDBOX_MIRROR_LOCK,
	SANDBOX_RUN_AS_USER,
	SANDBOX_SEED_DIR,
	SANDBOX_SNAPSHOT_DIR,
	SANDBOX_TRAILER,
	SANDBOX_WORKSPACE_ROOT,
	SandboxCheckout,
	SandboxExecRequest,
	SandboxRunCheckoutFailed,
	SandboxRunCheckoutPending,
	SandboxRunExited,
	SandboxRunIsolationUnavailable,
	SandboxRunTimedOut,
	SandboxRunUnavailable,
	boundMessage,
	redactSecret,
	shellCommand,
	shellQuote,
	type SandboxExecResponse,
} from "@maple/domain/sandbox"
import {
	Number as Num,
	Cause,
	Effect,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"

export interface SandboxExecResult {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
	readonly duration: number
	/** The command outran its timeout and was killed, with everything it started. */
	readonly timedOut: boolean
}

export class SandboxCallError extends Schema.TaggedError<SandboxCallError>()(
	"@maple/sandbox/SandboxCallError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

/** What the sandbox Durable Object does with its container on this module's behalf. */
export interface SandboxContainer {
	/** Runs a shell command string to completion. */
	readonly exec: (
		command: string,
		options?: { readonly cwd?: string; readonly timeout?: number },
	) => Effect.Effect<SandboxExecResult, SandboxCallError>
	/**
	 * Starts a shell command detached and returns once it runs. `env` reaches that process alone:
	 * its arguments are readable by the agent's account through `/proc/<pid>/cmdline`, while a
	 * root process's environment is not.
	 */
	readonly spawn: (
		command: string,
		env: Readonly<Record<string, string>>,
	) => Effect.Effect<void, SandboxCallError>
	/** Restores the last mirror backup into the seed path (`mirror-backup.ts`). Best effort. */
	readonly restoreMirror?: Effect.Effect<void>
	/** Asks for a fresh mirror backup if the last is stale; returns before it is written. */
	readonly backupMirror?: Effect.Effect<void>
}

export const checkoutDir = (sha: string): string => `${SANDBOX_WORKSPACE_ROOT}/${sha}`

/** Where a commit's background clone records its pid, exit code and stderr. */
export const cloneStateDir = (sha: string): string => `/var/lib/maple-clones/${sha}`

/** The variable the clone reads its token from. */
export const CLONE_TOKEN_ENV = "MAPLE_CLONE_TOKEN"

/** `timeout`'s grace between TERM and KILL for a command that outran its deadline. */
const KILL_AFTER_SECONDS = 5

/**
 * A shell command string as an argv. With a timeout, coreutils `timeout` signals the wrapper's
 * process group; {@link wrapCommand}'s PID namespace and cgroup also kill detached children.
 */
export const commandArgv = (command: string, timeoutMs?: number): ReadonlyArray<string> =>
	timeoutMs === undefined
		? ["bash", "-c", command]
		: [
				"timeout",
				`--kill-after=${KILL_AFTER_SECONDS}`,
				String(Num.ReducerMax.combine(1, ceil(Num.divideUnsafe(timeoutMs, 1000)))),
				"bash",
				"-c",
				command,
			]

/** 124 after TERM, 137 after KILL; the deadline check keeps a command's own 124 its own. */
export const isTimedOut = (exitCode: number, durationMs: number, timeoutMs?: number): boolean =>
	timeoutMs !== undefined && (exitCode === 124 || exitCode === 137) && durationMs >= timeoutMs

/** The byte bound {@link wrapCommand} cuts each stream at. */
const outputLimit = (maxOutputBytes: number): number => Num.ReducerMax.combine(1, floor(maxOutputBytes))

const CGROUP_CMDS = "maple-cmds"
/** Process and memory caps per command when the cgroup v2 controllers are available. */
const COMMAND_PIDS_MAX = 256
/** Covers both tmpfs mounts, whose pages count as the writer's memory, below a standard-1's 4 GiB. */
const COMMAND_MEMORY_MAX = Num.multiply(Num.multiply(Num.multiply(2, 1024), 1024), 1024)
/** Per-command tmpfs caps: one for `/tmp` (bound to `/var/tmp`, `/dev/shm`, `/run/lock`), one for HOME. */
const COMMAND_TMPFS_SIZE = "1g"
const COMMAND_HOME_SIZE = "1g"
/** Namespaces required for every sandbox command: no egress, isolated PIDs/IPC/UTS, and fresh `/proc`. */
const UNSHARE_FLAGS = "--net --mount --pid --ipc --uts --fork --kill-child --mount-proc"

/**
 * Runs `command` unprivileged in fresh net/mount/PID/IPC/UTS namespaces with a private `/tmp`
 * and HOME, bounding each output stream. Namespaces are probed in the same program, so a container
 * that cannot provide them refuses the command; nothing may `exec`, the trailer prints after it.
 */
export const wrapCommand = (
	request: Pick<SandboxExecRequest, "command" | "args" | "maxOutputBytes">,
	// Where the cgroup v2 hierarchy and its one-time setup marker live; tests point both elsewhere.
	options?: { readonly cgroupRoot?: string; readonly runDir?: string },
): string => {
	const CGROUP = options?.cgroupRoot ?? "/sys/fs/cgroup"
	const runDir = options?.runDir ?? "/run"
	const CGROUP_READY = `${runDir}/maple-sandbox-cgroup-ready`
	const CGROUP_LOCK = `${runDir}/maple-sandbox-cgroup.lock`
	// HOME is the per-command directory `$1`, passed into the inner namespace shell.
	const environment = Arr.join(
		[
			...Arr.map(Rec.toEntries(SANDBOX_COMMAND_ENV), ([name, value]) => `${name}=${shellQuote(value)}`),
			`${SANDBOX_COMMAND_HOME_VAR}="$1"`,
		],
		" ",
	)
	// `runuser` first, then `env -i`: the command starts from an empty environment
	// and receives only the names the contract's allowlist covers. The other order
	// looks equivalent and is not — `runuser` adds `USER` and `LOGNAME` after
	// `env -i` has run, so the command would see five names while `admit` promised
	// three, and `runuser` itself would have to be found on the command's PATH.
	const dropped = `runuser -u ${SANDBOX_RUN_AS_USER} -- env -i ${environment} ${shellCommand(request.command, request.args)}`
	// Inside the namespaces: private bounded tmpfs mounts (gone when the namespace exits) over the
	// shared temp dirs and, separately, the per-command HOME, so installs there cannot fill /tmp.
	const inner = Arr.join(
		[
			`fail() { echo "$1" >&3; exit 1; }`,
			`mount -t tmpfs -o size=${COMMAND_TMPFS_SIZE},mode=1777 tmpfs /tmp || fail "could not mount a private /tmp"`,
			`for d in /var/tmp /dev/shm /run/lock; do [ -d "$d" ] && { mount --bind /tmp "$d" || fail "could not bind $d"; }; done`,
			`mkdir -p "$1" && mount -t tmpfs -o size=${COMMAND_HOME_SIZE},mode=700 tmpfs "$1" && chown ${SANDBOX_RUN_AS_USER} "$1" || fail "could not create a home directory"`,
			`${dropped} 3>&-`,
		],
		"\n",
	)
	const limit = String(outputLimit(request.maxOutputBytes))
	const probe = `unshare ${UNSHARE_FLAGS} -- sh -c 'mount -t tmpfs -o size=1m,mode=1777 tmpfs /tmp'`
	// Streams land in files, are cut to the bound, and the real exit status rides
	// the trailer — piping through `head` directly would report `head`'s status.
	// The command runs only if its isolated namespaces and private tmpfs can be opened, so one that
	// asked for no egress never runs with some. Setup failures land in `$s` and report `ns=failed`,
	// never as the command's own exit.
	return Arr.join(
		[
			`o= e= s= h= cg=`,
			`reap() {`,
			`  if [ -n "$cg" ]; then`,
			`    echo 1 > "$cg/cgroup.kill" 2>/dev/null`,
			`    for _ in $(seq 30); do [ -z "$(cat "$cg/cgroup.procs" 2>/dev/null)" ] && break; sleep 0.1; done`,
			`    rmdir "$cg" 2>/dev/null`,
			`    cg=`,
			`  fi`,
			`}`,
			`cleanup() {`,
			`  reap`,
			`  if [ -n "$o" ]; then rm -f "$o"; fi`,
			`  if [ -n "$e" ]; then rm -f "$e"; fi`,
			`  if [ -n "$s" ]; then rm -f "$s"; fi`,
			`  if [ -n "$h" ]; then rm -rf "$h"; fi`,
			`}`,
			`trap 'trap - EXIT; cleanup; exit 143' TERM INT`,
			`trap cleanup EXIT`,
			`o=$(mktemp) && e=$(mktemp) && s=$(mktemp)`,
			// A fresh HOME per command, so nothing one command writes there reaches the next.
			`h=$(mktemp -d) || h=`,
			`if [ -n "$h" ] && ! chown ${SANDBOX_RUN_AS_USER} "$h"; then rmdir "$h"; h=; fi`,
			`if ${probe} 2>/dev/null; then ns=isolated; else ns=unavailable; fi`,
			`rc=0`,
			`if [ "$ns" = isolated ] && [ -z "$h" ]; then echo "could not create a home directory" >"$s"; fi`,
			`if [ "$ns" = isolated ] && [ -n "$h" ]; then`,
			// A per-command cgroup v2 leaf when cgroupfs is writable: caps processes and reaps them.
			`  if [ -w ${CGROUP} ] && [ -e ${CGROUP}/cgroup.procs ]; then`,
			`    if [ ! -e ${CGROUP_READY} ]; then`,
			`      mkdir -p /run 2>/dev/null`,
			`      (`,
			`        trap - EXIT TERM INT`,
			`        flock 9`,
			`        if [ ! -e ${CGROUP_READY} ]; then`,
			`          mkdir -p ${CGROUP}/maple-init 2>/dev/null`,
			`          for _ in 1 2 3; do for p in $(cat ${CGROUP}/cgroup.procs 2>/dev/null); do echo "$p" > ${CGROUP}/maple-init/cgroup.procs 2>/dev/null; done; done`,
			`          echo "+memory" > ${CGROUP}/cgroup.subtree_control 2>/dev/null`,
			`          if echo "+pids" > ${CGROUP}/cgroup.subtree_control 2>/dev/null && mkdir -p ${CGROUP}/${CGROUP_CMDS} 2>/dev/null && echo "+pids" > ${CGROUP}/${CGROUP_CMDS}/cgroup.subtree_control 2>/dev/null; then`,
			`            echo "+memory" > ${CGROUP}/${CGROUP_CMDS}/cgroup.subtree_control 2>/dev/null`,
			`            : > ${CGROUP_READY}`,
			`          fi`,
			`        fi`,
			`      ) 9>${CGROUP_LOCK} 2>/dev/null`,
			`    fi`,
			`    if mkdir -p "${CGROUP}/${CGROUP_CMDS}/cmd-$$" 2>/dev/null; then`,
			`      cg="${CGROUP}/${CGROUP_CMDS}/cmd-$$"`,
			`      echo ${COMMAND_PIDS_MAX} > "$cg/pids.max" 2>/dev/null || true`,
			// Kill the whole command on OOM rather than let its tmpfs pages starve the container.
			`      echo ${COMMAND_MEMORY_MAX} > "$cg/memory.max" 2>/dev/null && echo 1 > "$cg/memory.oom.group" 2>/dev/null || true`,
			`    fi`,
			`  fi`,
			`  (`,
			`    trap - EXIT TERM INT`,
			`    if [ -n "$cg" ]; then echo "$BASHPID" > "$cg/cgroup.procs" || { echo "could not join the command cgroup" >"$s"; exit 1; }; fi`,
			`    unshare ${UNSHARE_FLAGS} -- sh -c ${shellQuote(inner)} sh "$h" 3>>"$s"`,
			`  ) >"$o" 2>"$e"`,
			`  rc=$?`,
			`  reap`,
			`fi`,
			`if [ "$ns" = isolated ] && [ -s "$s" ]; then ns=failed; rc=1; cat "$s" >"$e"; : >"$o"; fi`,
			`ob=$(wc -c <"$o") && eb=$(wc -c <"$e")`,
			`head -c ${limit} "$o"`,
			`head -c ${limit} "$e" >&2`,
			`cleanup`,
			`trap - EXIT TERM INT`,
			`printf '\n${SANDBOX_TRAILER} %s %s %s %s\n' "$rc" "$ob" "$eb" "$ns"`,
		],
		"\n",
	)
}

interface Trailer {
	readonly exitCode: number
	readonly stdoutBytes: number
	readonly stderrBytes: number
	/** `failed`: the namespaces opened but setting up the command's jail did not, so it never ran. */
	readonly isolation: "isolated" | "unavailable" | "failed"
}

/**
 * Read the wrapper's trailer off the end of stdout.
 *
 * The last match wins, because a command is free to print the sentinel itself —
 * it can only mislead its own caller, which is the same agent.
 */
export const parseTrailer = (
	stdout: string,
): Option.Option<{ readonly body: string; readonly trailer: Trailer }> => {
	const found = Str.lastIndexOf(SANDBOX_TRAILER)(stdout)
	if (Option.isNone(found)) return Option.none()
	const at = found.value
	const parts = Str.split(/\s+/)(Str.trim(Str.slice(Num.sum(at, SANDBOX_TRAILER.length))(stdout)))
	const [exitCode, stdoutBytes, stderrBytes] = Arr.map(parts.slice(0, 3), Number)
	const isolation = parts[3]
	if (
		parts.length < 4 ||
		exitCode === undefined ||
		stdoutBytes === undefined ||
		stderrBytes === undefined ||
		!Arr.every([exitCode, stdoutBytes, stderrBytes], Number.isFinite) ||
		(isolation !== "isolated" && isolation !== "unavailable" && isolation !== "failed")
	)
		return Option.none()
	// The wrapper prints a newline before the sentinel; drop exactly that one.
	const body = Str.replace(/\n$/, "")(Str.slice(0, at)(stdout))
	return Option.some({ body, trailer: { exitCode, stdoutBytes, stderrBytes, isolation } })
}

/**
 * The clone, as a single shell program run in the background.
 *
 * The container keeps one bare mirror of the repository, and every commit's checkout is a
 * `--shared` clone of it: the first commit pays the whole history, later ones fetch only what
 * the mirror lacks. A restored backup (`SANDBOX_SEED_DIR`) stands in for the first fetch.
 */
export const cloneScript = (checkout: SandboxCheckout): string => {
	const dir = checkoutDir(checkout.sha)
	const mirror = shellQuote(SANDBOX_MIRROR_DIR)
	// The token comes from this process's environment through a credential helper, never the URL
	// or an argument: arguments are readable by the account the agent's commands run as.
	const helper = `!f() { echo username=x-access-token; echo "password=$${CLONE_TOKEN_ENV}"; }; f`
	return Arr.join(
		[
			"set -e",
			// A seed move that fails midway leaves no temporary mirror behind.
			`trap 'rm -rf "\${m:-}"' EXIT`,
			// Nothing a fetch or clone writes may be writable by the agent's account.
			"umask 022",
			`mkdir -p ${shellQuote(SANDBOX_WORKSPACE_ROOT)}`,
			// Two commits of one repository clone at once, and the backup snapshot reads the
			// mirror; one lock keeps each of them from seeing a fetch half-written.
			`exec 9>${shellQuote(SANDBOX_MIRROR_LOCK)}`,
			// Root's alone: the agent's account could otherwise hold it and stall every clone.
			`chmod 600 ${shellQuote(SANDBOX_MIRROR_LOCK)}`,
			"flock 9",
			// Free space first, before anything writes: once the disk is full every clone fails before
			// reaching the end, and `/etc` usually shares that disk, so nothing would give the space back.
			...reclaimDiskScript(),
			// Under the lock: two clones creating the account or writing /etc/gitconfig at once fail.
			`id -u ${SANDBOX_RUN_AS_USER} >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /tmp --shell /usr/sbin/nologin ${SANDBOX_RUN_AS_USER}`,
			// Commands run as an account that does not own the tree, which git refuses to read without this.
			// Written once: every rewrite of /etc/gitconfig needs free space.
			`[ "$(git config --system --get-all safe.directory 2>/dev/null)" = '*' ] || git config --system --replace-all safe.directory '*'`,
			`if [ ! -d ${mirror}/objects ]; then`,
			`  m=$(mktemp -d ${shellQuote(`${SANDBOX_MIRROR_DIR}.XXXXXX`)})`,
			// A restored seed is ordinary files on the same disk, so it moves into place rather than copies.
			`  if [ -d ${shellQuote(SANDBOX_SEED_DIR)}/objects ]; then rmdir "$m" && mv -T ${shellQuote(SANDBOX_SEED_DIR)} "$m"; else git init --quiet --bare "$m"; fi`,
			// Checkouts borrow the mirror's objects, so nothing may ever prune them.
			`  git -C "$m" config gc.auto 0`,
			`  mv -T "$m" ${mirror}`,
			"  m=",
			"fi",
			// Every branch keeps `origin/*` in the checkout what a full clone gave, and the
			// commit is pinned under its own ref so a force-pushed branch cannot orphan it.
			`git -C ${mirror} -c ${shellQuote(`credential.helper=${helper}`)} fetch --quiet --no-tags ${shellQuote(checkout.remoteUrl)} '+refs/heads/*:refs/heads/*' ${shellQuote(`+${checkout.sha}:refs/maple/${checkout.sha}`)}`,
			`unset ${CLONE_TOKEN_ENV}`,
			`chmod -R a+rX,go-w ${mirror}`,
			// Named after this script's PID, so eviction can tell a live clone's directory from a leftover.
			`t=$(mktemp -d ${shellQuote(`${SANDBOX_WORKSPACE_ROOT}/.clone-`)}"$$"-XXXXXX)`,
			`git clone --quiet --shared --no-checkout ${mirror} "$t"`,
			"exec 9>&-",
			`git -C "$t" remote set-url origin ${shellQuote(checkout.remoteUrl)}`,
			// A committed symlink is checked out as a file holding its target, so no command the agent
			// runs can follow one out of the checkout; the index still records mode 120000.
			`git -C "$t" config core.symlinks false`,
			`git -C "$t" checkout --quiet --detach ${shellQuote(checkout.sha)}`,
			// Readable and traversable by the agent account, writable by nobody but root.
			// `mktemp -d` creates the directory mode 700, so read and execute have to be
			// added back — removing write alone would leave a tree nothing else can enter.
			`chmod -R a+rX,go-w "$t"`,
			// `-T` refuses to nest inside an existing directory, so a checkout another
			// caller finished first stands and this one's copy is discarded.
			`mv -T "$t" ${shellQuote(dir)} 2>/dev/null || rm -rf "$t"`,
			...evictCheckoutsScript(),
			"true",
		],
		"\n",
	)
}

/** Below this much free space a clone evicts any checkout not used in the last few minutes. */
export const SANDBOX_MIN_FREE_KB = Num.multiply(Num.multiply(2, 1024), 1024)

/** A checkout used this recently is never evicted, even to free space: a command may be reading it. */
const IN_USE_MINUTES = 2

/**
 * Keep the most recently used commits and drop the rest; a container's disk is small and every
 * distinct commit leaves one behind. Nothing used within the grace period goes, nor another
 * clone's scratch directory: concurrent reviews each hold a commit, and evicting by count alone
 * deleted checkouts and clones still in use.
 */
const evictCheckoutsScript = (): ReadonlyArray<string> => {
	const root = shellQuote(SANDBOX_WORKSPACE_ROOT)
	return [
		`ls -1dt ${root}/*/ 2>/dev/null | tail -n +${Num.increment(SANDBOX_MAX_CHECKOUTS)} | while read -r old; do if [ -n "$(find "$old" -maxdepth 0 -mmin +${SANDBOX_CHECKOUT_GRACE_MINUTES})" ]; then chmod -R u+w "$old" && rm -rf "$old"; fi; done`,
		// Scratch directories a failed clone left behind: only those whose clone is no longer running.
		`for old in ${root}/.clone-*/; do [ -d "$old" ] || continue; pid=$(basename "$old" | cut -d- -f2); if ! kill -0 "$pid" 2>/dev/null; then chmod -R u+w "$old" && rm -rf "$old"; fi; done`,
	]
}

/**
 * Run under the mirror lock before a fetch. Removes temporary mirrors a killed clone left (only
 * the lock holder makes one), evicts as {@link evictCheckoutsScript} does, and while free space is
 * under {@link SANDBOX_MIN_FREE_KB} drops the least recently used checkouts that are not in use.
 */
const reclaimDiskScript = (): ReadonlyArray<string> => {
	const root = shellQuote(SANDBOX_WORKSPACE_ROOT)
	const freeKb = `$(df -Pk ${root} | awk 'NR==2 {print $4}')`
	return [
		`rm -rf ${shellQuote(SANDBOX_MIRROR_DIR)}.??????`,
		...evictCheckoutsScript(),
		`for old in $(ls -1dtr ${root}/*/ 2>/dev/null); do [ "${freeKb}" -lt ${SANDBOX_MIN_FREE_KB} ] || break; if [ -n "$(find "$old" -maxdepth 0 -mmin +${IN_USE_MINUTES})" ]; then chmod -R u+w "$old" && rm -rf "$old"; fi; done`,
	]
}

/**
 * A point-in-time copy of the mirror for a backup to archive.
 *
 * Hard links, taken under the mirror lock: git never rewrites an object or pack in place and
 * replaces refs by rename, so the copy stays exactly what the mirror was when the lock was held,
 * while the next fetch carries on. Then repacked into one pack. Exits 3 when there is no mirror.
 */
export const snapshotScript = (): string =>
	Arr.join(
		[
			"set -e",
			`test -d ${shellQuote(SANDBOX_MIRROR_DIR)}/objects || exit 3`,
			`rm -rf ${shellQuote(SANDBOX_SNAPSHOT_DIR)}`,
			`flock ${shellQuote(SANDBOX_MIRROR_LOCK)} cp -al ${shellQuote(SANDBOX_MIRROR_DIR)} ${shellQuote(SANDBOX_SNAPSHOT_DIR)}`,
			// One pack per fetch would otherwise ride every archive into the next container and grow
			// forever. Repacking the copy unlinks only the copy's names, so the live mirror is untouched
			// and no lock is held while it runs.
			`git -C ${shellQuote(SANDBOX_SNAPSHOT_DIR)} repack -a -d -q`,
		],
		"\n",
	)

/**
 * Reports where a commit's checkout stands, as its first line, and claims the clone when nobody
 * has: `ready`, `cloning`, `claimed`, `failed <code>` (its stderr follows) or `lost`.
 *
 * Failed and lost clones are forgotten as they are reported, so the next call clones again. A
 * clone that finished but whose checkout was since pruned is cloned again too. `mkdir` without
 * `-p` is the claim: it fails when another caller got there first.
 */
export const checkoutStatusScript = (sha: string): string => {
	const dir = shellQuote(checkoutDir(sha))
	const state = cloneStateDir(sha)
	const s = shellQuote(state)
	return Arr.join(
		[
			// Touched on every use: eviction goes by modification time, so this keeps a commit in use.
			`if [ -d ${dir}/.git ]; then touch -c ${dir} || true; rm -rf ${s}; echo ready; exit 0; fi`,
			`if [ -e ${s}/exit-code ]; then`,
			`  code=$(cat ${s}/exit-code)`,
			`  if [ "$code" != 0 ]; then echo "failed $code"; tail -c 2000 ${s}/stderr.log 2>/dev/null; rm -rf ${s}; exit 0; fi`,
			`  rm -rf ${s}`,
			`elif [ -e ${s}/pid ]; then`,
			`  if kill -0 "$(cat ${s}/pid)" 2>/dev/null || [ -e ${s}/exit-code ]; then echo cloning; exit 0; fi`,
			// The free space follows: a full disk is what kills a runner before it records an exit code.
			`  echo lost; df -Pk ${shellQuote(SANDBOX_WORKSPACE_ROOT)} 2>/dev/null | awk 'NR==2 {print $4}'; rm -rf ${s}; exit 0`,
			// Claimed but never started: the Durable Object went away in between. Give it two minutes.
			`elif [ -d ${s} ]; then`,
			`  if [ -z "$(find ${s} -maxdepth 0 -mmin +2)" ]; then echo cloning; exit 0; fi`,
			`  rm -rf ${s}`,
			"fi",
			`mkdir -p ${shellQuote(
				Str.slice(
					0,
					Option.getOrElse(Str.lastIndexOf("/")(state), () => -1),
				)(state),
			)}`,
			`if mkdir ${s} 2>/dev/null; then echo claimed; else echo cloning; fi`,
		],
		"\n",
	)
}

/** The background clone: {@link cloneScript} under a runner that records how it went. */
export const cloneRunner = (checkout: SandboxCheckout): string => {
	const s = shellQuote(cloneStateDir(checkout.sha))
	return Arr.join(
		[
			`echo $$ >${s}/pid`,
			`(\n${cloneScript(checkout)}\n) >/dev/null 2>${s}/stderr.log`,
			`echo $? >${s}/exit-code.tmp && mv ${s}/exit-code.tmp ${s}/exit-code`,
		],
		"\n",
	)
}

const lostMessage = (checkout: SandboxCheckout, detail: ReadonlyArray<string>): string => {
	// `Number("")` is 0, so an empty line (no `df`) must not read as a full disk.
	const reported = Str.trim(detail[0] ?? "")
	const freeKb = reported === "" ? Number.NaN : Number(reported)
	return Number.isFinite(freeKb) && freeKb < SANDBOX_MIN_FREE_KB
		? `Cloning ${checkout.repository} stopped before it finished: the sandbox disk is nearly full (${Num.round(Num.divideUnsafe(freeKb, 1024), 0)} MB free). The next call frees space and clones again.`
		: `Cloning ${checkout.repository} stopped before it finished. Call again to retry.`
}

/**
 * Make sure the commit is checked out, starting the clone if nobody has.
 *
 * `Option.none` means ready. Anything else is the answer the caller should
 * return as-is: still preparing, or a clone that failed.
 */
export const ensureCheckout = (
	container: SandboxContainer,
	checkout: SandboxCheckout,
): Effect.Effect<Option.Option<SandboxRunCheckoutPending | SandboxRunCheckoutFailed>, SandboxCallError> =>
	Effect.gen(function* () {
		const redact = (text: string) => boundMessage(redactSecret(text, checkout.token))
		const status = yield* container.exec(checkoutStatusScript(checkout.sha))
		const [state, ...detail] = Str.split("\n")(status.stdout)
		const [name, code] = Str.split(" ")(Str.trim(state))
		if (name === "ready") {
			// Every ready checkout asks; the Durable Object answers from memory unless a day has passed.
			if (container.backupMirror) yield* container.backupMirror
			return Option.none()
		}
		if (name === "claimed") {
			// Before the clone, which moves a restored seed into place instead of fetching everything.
			if (container.restoreMirror) yield* container.restoreMirror
			yield* container.spawn(cloneRunner(checkout), { [CLONE_TOKEN_ENV]: checkout.token }).pipe(
				// A claim with no clone behind it would read as cloning for two minutes.
				Effect.tapError(() =>
					container.exec(`rm -rf ${shellQuote(cloneStateDir(checkout.sha))}`).pipe(Effect.ignore),
				),
			)
			return Option.some(
				new SandboxRunCheckoutPending({
					message: `Preparing a checkout of ${checkout.repository} at ${checkout.sha}. Call again in a few seconds.`,
				}),
			)
		}
		if (name === "failed" || name === "lost")
			return Option.some(
				new SandboxRunCheckoutFailed({
					message: redact(
						name === "lost"
							? lostMessage(checkout, detail)
							: `Cloning ${checkout.repository} failed (exit ${code}): ${Str.slice(0, 500)(Str.trim(Arr.join(detail, "\n")))}`,
					),
				}),
			)
		return Option.some(
			new SandboxRunCheckoutPending({
				message: `The checkout of ${checkout.repository} at ${checkout.sha} is still being prepared. Call again in a few seconds.`,
			}),
		)
	})

/** Run one request end to end: prepare the commit if needed, then the command. */
export const runExec = (
	container: SandboxContainer,
	request: SandboxExecRequest,
): Effect.Effect<SandboxExecResponse, SandboxCallError> =>
	Effect.gen(function* () {
		const notReady = yield* ensureCheckout(container, request.checkout)
		if (Option.isSome(notReady)) return notReady.value
		const dir = checkoutDir(request.checkout.sha)
		const cwd = request.cwd === "." || request.cwd === "" ? dir : `${dir}/${request.cwd}`
		const result = yield* container.exec(wrapCommand(request), { cwd, timeout: request.timeoutMs })
		if (result.timedOut) return new SandboxRunTimedOut({ wallTimeMs: request.timeoutMs })
		const parsed = parseTrailer(result.stdout)
		if (Option.isNone(parsed)) {
			// No trailer means the wrapper itself never finished — the shell died, or
			// the container answered something else entirely.
			return new SandboxRunCheckoutFailed({
				message: boundMessage(
					redactSecret(
						`The sandbox did not run the command: ${Str.slice(0, 500)(Str.trim(result.stderr)) || "no output"}`,
						request.checkout.token,
					),
				),
			})
		}
		const { body, trailer } = parsed.value
		if (trailer.isolation === "unavailable")
			return new SandboxRunIsolationUnavailable({
				message:
					"this container cannot open isolated network and PID namespaces, so a command requiring no egress was refused",
			})
		// The command never started, so this must not read as its exit.
		if (trailer.isolation === "failed")
			return new SandboxRunUnavailable({
				message: boundMessage(
					redactSecret(
						`The sandbox could not set up the command: ${Str.slice(0, 500)(Str.trim(result.stderr)) || "no detail"}`,
						request.checkout.token,
					),
				),
			})
		const stderr = result.stderr
		// Decided from the byte counts the wrapper measured: the decoded text's length says
		// nothing about bytes once invalid UTF-8 became replacement characters.
		const limit = outputLimit(request.maxOutputBytes)
		return new SandboxRunExited({
			exitCode: trailer.exitCode,
			stdout: body,
			stderr,
			stdoutBytes: trailer.stdoutBytes,
			stderrBytes: trailer.stderrBytes,
			stdoutTruncated: trailer.stdoutBytes > limit,
			stderrTruncated: trailer.stderrBytes > limit,
			wallTimeMs: result.duration,
		})
	})

/**
 * {@link runExec}, with every failure turned into an answer. The container puts the failing
 * command line into its own error messages, so this is one of the paths the clone token can
 * reach: everything leaving here is redacted.
 */
export const execute = (
	container: SandboxContainer,
	request: SandboxExecRequest,
): Effect.Effect<SandboxExecResponse> => {
	const redact = (text: string) => boundMessage(redactSecret(text, request.checkout.token))
	return runExec(container, request).pipe(
		// A container that never came up is the caller's to report.
		Effect.catchTag("@maple/sandbox/SandboxCallError", (error) =>
			Effect.logWarning("sandbox container call failed").pipe(
				Effect.annotateLogs({ "maple.sandbox.key": request.sandboxKey }),
				Effect.as(new SandboxRunUnavailable({ message: redact(error.message) })),
			),
		),
		// Anything left is a bug in this Worker; say what broke, redacted.
		Effect.catchCause((cause) =>
			Effect.logError("sandbox worker failed", cause).pipe(
				Effect.annotateLogs({ "maple.sandbox.key": request.sandboxKey }),
				Effect.as(
					new SandboxRunUnavailable({
						message: redact(`the sandbox worker failed: ${Cause.pretty(cause)}`),
					}),
				),
			),
		),
	)
}
