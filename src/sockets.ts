import type {
	ConversationView,
	ConversationWatch,
	ConversationWindow,
	EntryId,
	EntryQuery,
	RegistryReader,
	UserInput,
	WatchEnd,
} from '@earendil-works/pi-durable';
import type { Connection } from 'agents/lifecycle';
import type { WebSocketMessage, WebSocketsOptions } from 'agents/websockets';
import { ROOT_SESSION, type PiHarness, type PiSessionId, type PiWhenBusy } from 'agents/harness/pi';
import type { Models } from '@earendil-works/pi-ai/models';
import type { PiClientMessage, PiCommandResult, PiServerMessage } from './protocol';

const SESSION_TAG_PREFIX = 'pi-session:';
/** The tag of a connection whose `?session=` names no session: the rest of it says so. */
const REFUSED_TAG = 'pi-refused:';
const SESSION_QUERY = 'session';
/** A session id, as `agents/harness/pi` names them. */
const SESSION_ID = /^[1-9][0-9]{0,15}$/;
/**
 * How much of a value that names no session its refusal says. A connection
 * tag is at most 256 characters, and the runtime refuses a longer one, so
 * the value is not said whole: it is whatever a request carried.
 */
const MAX_SAID_SESSION = 32;
const WHEN_BUSY: readonly PiWhenBusy[] = ['followUp', 'steer', 'reject'];
/** The most entries one `entries` request returns. */
const MAX_PAGE = 100;
/** `WebSocket.OPEN`; the constant is not defined on every runtime's global. */
const OPEN = 1;
/** A close reason is at most this many bytes of UTF-8, as the WebSocket protocol takes no more. */
const MAX_REASON_BYTES = 123;
/**
 * How long to wait before watching again after a watch ended on its own, by
 * watches lost in a row. The first is at once, as pi closing once is
 * ordinary; those that follow back off. Past the last, the socket is closed.
 */
const REWATCH_DELAYS_MS = [0, 500, 1000, 2000, 4000];
/** A watch that lasted this long was sound: the watches lost before it are not counted with those after. */
const STEADY_WATCH_MS = 10_000;

function sessionTag(session: PiSessionId): string {
	return `${SESSION_TAG_PREFIX}${session}`;
}

function sessionOf(tags: readonly string[]): string | undefined {
	const tag = tags.find((candidate) => candidate.startsWith(SESSION_TAG_PREFIX));
	return tag?.slice(SESSION_TAG_PREFIX.length);
}

/** Why the connection of `tags` is refused, or undefined when it is served. */
function refusedOf(tags: readonly string[]): string | undefined {
	const tag = tags.find((candidate) => candidate.startsWith(REFUSED_TAG));
	return tag?.slice(REFUSED_TAG.length);
}

/** Why a request's `?session=` names no session, said in as many characters as a tag has room for. */
function refusal(session: string): string {
	// JSON-quoted, so that a value's own quotes read as such, and cut, with
	// that marked: quoted and escaped, it stays well under the tag's limit.
	const said = session.length > MAX_SAID_SESSION ? `${session.slice(0, MAX_SAID_SESSION)}...` : session;
	return `Invalid pi session ${JSON.stringify(said)}`;
}

/**
 * The tags of a connection to `request`: the session it names, or why it
 * names none, for `onConnect` to refuse it by.
 */
function connectionTags(request: Request): string[] {
	const session = new URL(request.url).searchParams.get(SESSION_QUERY);
	if (session === null || session === '') return [sessionTag(ROOT_SESSION)];
	if (SESSION_ID.test(session)) return [sessionTag(session)];
	return [`${REFUSED_TAG}${refusal(session)}`];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is a part of a message's content: an object named by its type. */
function isPart(value: unknown): boolean {
	return isRecord(value) && typeof value.type === 'string';
}

function isEntryId(value: unknown): value is EntryId {
	return typeof value === 'number' && Number.isSafeInteger(value);
}

function isWhenBusy(value: unknown): value is PiWhenBusy {
	return WHEN_BUSY.some((when) => when === value);
}

/** The client's entry query, checked: only ID bounds and an order. */
function entryQuery(query: unknown): Omit<EntryQuery, 'conversationId'> {
	const { minEntryId, maxEntryId, order } = (query ?? {}) as Record<string, unknown>;
	if (minEntryId !== undefined && !isEntryId(minEntryId)) {
		throw new Error('Invalid minEntryId');
	}
	if (maxEntryId !== undefined && !isEntryId(maxEntryId)) {
		throw new Error('Invalid maxEntryId');
	}
	if (order !== undefined && order !== 'ascending' && order !== 'descending') {
		throw new Error('Invalid order');
	}
	return {
		...(minEntryId === undefined ? {} : { minEntryId }),
		...(maxEntryId === undefined ? {} : { maxEntryId }),
		...(order === undefined ? {} : { order }),
	};
}

/**
 * The window that continues what a watch last sent: right after its newest
 * entry, as `ConversationTranscript.resume` is for the client.
 */
function resumeAfter(view: ConversationView): ConversationWindow {
	const newest = view.entries.at(-1)?.id ?? view.before;
	return newest === undefined ? {} : { from: (newest + 1) as EntryId };
}

function send(socket: WebSocket, message: PiServerMessage): void {
	if (socket.readyState !== OPEN) return;
	try {
		socket.send(JSON.stringify(message));
	} catch {
		// The socket closed between the state check and the send.
	}
}

/** Run `promise` with no one left to await it, without losing what it fails with. */
function inBackground(promise: Promise<unknown>, what: string): void {
	promise.catch((error) => console.error(what, error));
}

/** `text` as a close reason: whole where it fits, and else cut, on a character's edge, to what the protocol takes. */
function closeReason(text: string): string {
	const encoder = new TextEncoder();
	let bytes = 0;
	let cut = '';
	for (const character of text) {
		bytes += encoder.encode(character).byteLength;
		// Room is left for the mark of what was cut.
		if (bytes > MAX_REASON_BYTES - 3) break;
		cut += character;
	}
	return cut === text ? text : `${cut}...`;
}

/**
 * App glue: this app's session protocol over the `WebSockets` capability,
 * built only on the harness's public API.
 *
 * Each socket follows one session, picked by `?session=`. The client asks
 * to `watch` it each time the socket opens, and gets its own
 * `session.watch()`: the view, then pi's operations for each change. The
 * view's window holds only the newest entries (pi's default, 50 to 100);
 * the client keeps the rest in a `ConversationTranscript`, which pages
 * earlier entries with `entries` requests (`session.entries()`) and resumes
 * after a reconnect from the newest entry it has. Commands on the socket
 * call `session.submit()`, `abort()`, `reset()`, and `setModel()`.
 *
 * Watches live in memory, so the host calls `reattach()` from its `onStart`
 * to give sockets that outlived the last isolate a new watch. A watch also
 * ends when pi closes, as the harness does to reopen a pi that failed; the
 * socket then gets a new watch that continues where the last one stopped.
 */
export class PiSessionSockets {
	readonly #harness: PiHarness;
	readonly #registry: RegistryReader;
	/** The models pi was opened with, for the list sent on connect and the switch. */
	readonly #models: Pick<Models, 'getModels' | 'getModel'>;
	readonly #getWebSockets: (tag?: string) => WebSocket[];
	/** Each socket's current watch. */
	readonly #watches = new Map<WebSocket, ConversationWatch>();
	/** How many watches each socket has been asked for, to tell the latest from those it supersedes. */
	readonly #generations = new WeakMap<WebSocket, number>();
	/** How many watches in a row each socket lost as soon as it had one. */
	readonly #lost = new WeakMap<WebSocket, number>();
	/** How long to wait before watching again, by watches lost in a row. */
	readonly #rewatchDelaysMs: readonly number[];
	#closed = false;

	constructor(
		harness: PiHarness,
		/** The registry pi was opened with, for the tool list sent on connect. */
		registry: RegistryReader,
		models: Pick<Models, 'getModels' | 'getModel'>,
		getWebSockets: (tag?: string) => WebSocket[],
		/** `rewatchDelaysMs`: the delays of `REWATCH_DELAYS_MS`, for a test to shorten. */
		options: { readonly rewatchDelaysMs?: readonly number[] } = {},
	) {
		this.#harness = harness;
		this.#registry = registry;
		this.#models = models;
		this.#getWebSockets = getWebSockets;
		this.#rewatchDelaysMs = options.rewatchDelaysMs ?? REWATCH_DELAYS_MS;
	}

	options(): WebSocketsOptions {
		return {
			// A throw from here would fail the accept in a way this class does
			// not control: a request that names no session is tagged instead,
			// and refused in `onConnect`.
			getConnectionTags: (_connection, ctx) => connectionTags(ctx.request),
			handlers: {
				onConnect: (connection) => this.#onConnect(connection),
				onMessage: (connection, message) => this.#onMessage(connection, message),
				onClose: (connection) => this.#unwatch(connection),
				onError: (connection) => this.#unwatch(connection),
			},
		};
	}

	/** Give every hibernated socket a new watch after the object restarts. */
	async reattach(): Promise<void> {
		if (this.#getWebSockets().length === 0) return;
		// Sockets are found by tag, not tags by socket, so walk the sessions
		// and look up each one's tag.
		const sockets = (await this.#harness.sessions.list()).flatMap(({ id }) =>
			this.#getWebSockets(sessionTag(id)).map((socket) => ({ socket, session: id })),
		);
		// Each socket's watch is its own: none waits for another's.
		await Promise.all(sockets.map(({ socket, session }) => this.#watchOrClose(socket, session)));
	}

	async close(): Promise<void> {
		this.#closed = true;
		const watches = [...this.#watches.values()];
		this.#watches.clear();
		await Promise.all(watches.map((watch) => watch.stop().catch((error) => console.error('pi session watch did not stop', error))));
	}

	#onConnect(connection: Connection) {
		const refused = refusedOf(connection.tags);
		if (refused !== undefined) {
			this.#refuse(connection, refused);
			return;
		}
		// The session `getConnectionTags` tagged, which is the one commands go to.
		const session = sessionOf(connection.tags) ?? ROOT_SESSION;
		send(connection, {
			type: 'hello',
			session,
			tools: this.#registry
				.snapshot()
				.tools()
				.map(({ tool }) => ({ name: tool.name, description: tool.description })),
			models: this.#models.getModels().map((model) => ({ provider: model.provider, id: model.id, name: model.name })),
		});
		// The client sends `watch` next, with where its transcript ends.
	}

	/**
	 * Give `socket` a new watch of `session`, ending the one it had: send the
	 * view, then pi's operations for each change.
	 *
	 * Calls for one socket can overlap, as `reattach()` and a client's `watch`
	 * do. The latest call owns the socket, whichever watch opens first: a
	 * watch opened for a call it superseded is stopped as it opens, and
	 * nothing of the watch this one replaces is sent after this one's view.
	 */
	async #watch(socket: WebSocket, session: PiSessionId, window: ConversationWindow = {}): Promise<void> {
		const generation = (this.#generations.get(socket) ?? 0) + 1;
		this.#generations.set(socket, generation);
		const watch = await this.#harness.session(session).watch(window);
		if (this.#closed || socket.readyState !== OPEN || this.#generations.get(socket) !== generation) {
			// Wanted no longer: superseded, or its socket or this class closed.
			inBackground(watch.stop(), 'pi session watch did not stop');
			return;
		}
		const previous = this.#watches.get(socket);
		// This watch is the socket's from here on. The listener of the last
		// one checks for that, and sends nothing once it is not, whatever
		// becomes of stopping it.
		this.#watches.set(socket, watch);
		if (previous !== undefined) inBackground(previous.stop(), 'pi session watch did not stop');
		const openedAt = Date.now();
		let last = watch.value;
		send(socket, { type: 'view', session, view: last });
		// The listener awaits nothing, so between its check and its send nothing
		// else runs: a watch replaced in between cannot send after the check.
		watch.start(async (call) => {
			// Pi ends a watch on failure instead of sending a `failed` call.
			if (call.kind !== 'value' || this.#watches.get(socket) !== watch) return;
			if (socket.readyState !== OPEN) {
				inBackground(this.#unwatch(socket), 'pi session watch did not stop');
				return;
			}
			last = call.value;
			send(socket, { type: 'ops', session, ops: call.ops });
		});
		inBackground(
			watch.closed.then((end) => this.#ended(socket, session, watch, end, last, openedAt, generation)),
			'pi session watch did not end cleanly',
		);
	}

	/**
	 * A watch ended. Unless this class stopped it, pi closed (`ended`) or
	 * failed (`failed`), or the listener threw: watch again, from right after
	 * the last entry the socket got. Opening the session reopens pi.
	 *
	 * Watches lost one after the other, each as soon as it started, wait
	 * longer each time, and once the delays run out close the socket instead:
	 * the client reconnects, backing off, rather than this spinning.
	 *
	 * `generation` is the count of the watch that ended: once the socket's
	 * has moved on, another watch was asked for, and this one stays ended.
	 */
	async #ended(
		socket: WebSocket,
		session: PiSessionId,
		watch: ConversationWatch,
		end: WatchEnd,
		last: ConversationView,
		openedAt: number,
		generation: number,
	): Promise<void> {
		if (end.kind === 'stopped' || end.kind === 'aborted') return;
		if (this.#watches.get(socket) !== watch) return;
		this.#watches.delete(socket);
		if (this.#closed || socket.readyState !== OPEN) return;
		if (end.kind === 'failed') console.error('pi session watch failed', end.error);
		else if (end.kind === 'listener_error') console.error('pi session watch listener failed', end.error);
		else console.warn('pi session watch ended', end.kind);

		const lost = Date.now() - openedAt < STEADY_WATCH_MS ? (this.#lost.get(socket) ?? 0) + 1 : 0;
		this.#lost.set(socket, lost);
		if (lost > this.#rewatchDelaysMs.length) {
			this.#lost.delete(socket);
			this.#close(socket, 1011, "Lost the session's watch");
			return;
		}
		const delay = this.#rewatchDelaysMs[Math.min(lost - 1, this.#rewatchDelaysMs.length - 1)];
		if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
		// Meanwhile the socket may have closed, this class stopped, or another
		// watch been asked for, by a client's `watch` or `reattach()`: the
		// count has moved on from this watch's, before that one has even
		// opened. Were one asked for here too, it would supersede the client's.
		if (this.#closed || socket.readyState !== OPEN || this.#generations.get(socket) !== generation) return;
		await this.#watchOrClose(socket, session, resumeAfter(last));
	}

	/**
	 * `#watch`, or, when pi does not open, close the socket with 1011. The
	 * client reconnects, backing off, and its `watch` tries again. A socket
	 * left open without a watch would never see the session change.
	 */
	async #watchOrClose(socket: WebSocket, session: PiSessionId, window: ConversationWindow = {}): Promise<void> {
		try {
			await this.#watch(socket, session, window);
		} catch (error) {
			console.warn('pi session watch lost', error);
			this.#close(socket, 1011, "Lost the session's watch");
		}
	}

	/** End the socket's watch, if it has one, as its socket closes or closed. */
	async #unwatch(socket: WebSocket): Promise<void> {
		const watch = this.#watches.get(socket);
		if (watch === undefined) return;
		this.#watches.delete(socket);
		await watch.stop().catch((error) => console.error('pi session watch did not stop', error));
	}

	/** Tell the client why its connection is not served, then close it: the protocol has nothing for it. */
	#refuse(socket: WebSocket, reason: string): void {
		send(socket, { type: 'error', message: reason });
		this.#close(socket, 1008, reason);
	}

	/**
	 * Close `socket` with `code` and `reason`, unless it already closed. The
	 * socket is closed without a reason rather than left open over one.
	 */
	#close(socket: WebSocket, code: number, reason: string): void {
		try {
			socket.close(code, closeReason(reason));
		} catch {
			try {
				socket.close(code);
			} catch {
				// Already closed.
			}
		}
	}

	async #onMessage(connection: Connection, raw: WebSocketMessage) {
		if (typeof raw !== 'string') return;
		// A connection `onConnect` refused is closed, and is not served meanwhile.
		if (refusedOf(connection.tags) !== undefined) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			send(connection, { type: 'error', message: 'Malformed JSON' });
			return;
		}
		// JSON parses to any value: a command is an object that names its type.
		if (!isRecord(parsed) || typeof parsed.type !== 'string') {
			send(connection, { type: 'error', message: 'Malformed message' });
			return;
		}
		const message = parsed as unknown as PiClientMessage;
		const session = sessionOf(connection.tags) ?? ROOT_SESSION;
		// Only an `id` as the protocol has it is answered by name.
		const id = typeof message.id === 'string' ? message.id : undefined;
		try {
			const result = await this.#dispatch(connection, session, message);
			if (id !== undefined) send(connection, { type: 'result', id, result });
		} catch (error) {
			send(connection, {
				type: 'error',
				...(id === undefined ? {} : { id }),
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Run one command. What it carries comes over the socket, so its shape is
	 * checked before it reaches the session, which trusts its callers.
	 */
	async #dispatch(connection: Connection, session: PiSessionId, message: PiClientMessage): Promise<PiCommandResult> {
		const handle = this.#harness.session(session);
		switch (message.type) {
			case 'submit': {
				const { input, whenBusy, operationId } = message;
				// The input is a message's content: its text, or its parts, each an
				// object named by its type. What a part of a type pi does not know
				// comes to is pi's to say.
				if (typeof input !== 'string' && !(Array.isArray(input) && input.every(isPart))) {
					throw new Error('Invalid input');
				}
				if (whenBusy !== undefined && !isWhenBusy(whenBusy)) {
					throw new Error('Invalid whenBusy');
				}
				if (operationId !== undefined && (typeof operationId !== 'string' || operationId === '')) {
					throw new Error('Invalid operationId');
				}
				return await handle.submit(input as UserInput, {
					...(whenBusy === undefined ? {} : { whenBusy }),
					...(operationId === undefined ? {} : { operationId }),
				});
			}
			case 'abort':
				return await handle.abort();
			case 'reset': {
				const { handoff } = message;
				if (handoff !== undefined && typeof handoff !== 'string') {
					throw new Error('Invalid handoff');
				}
				await handle.reset(handoff);
				return null;
			}
			case 'model': {
				const { model } = message;
				if (!isRecord(model) || typeof model.provider !== 'string' || typeof model.id !== 'string') {
					throw new Error('Invalid model');
				}
				if (this.#models.getModel(model.provider, model.id) === undefined) {
					throw new Error(`No model ${JSON.stringify(model)}`);
				}
				await handle.setModel({ provider: model.provider, id: model.id });
				return null;
			}
			case 'watch':
				if (message.from !== undefined && !isEntryId(message.from)) {
					throw new Error('Invalid from');
				}
				await this.#watchOrClose(connection, session, message.from === undefined ? {} : { from: message.from });
				return null;
			case 'entries': {
				if (!Number.isSafeInteger(message.limit) || message.limit < 1) {
					throw new Error('Invalid limit');
				}
				return await handle.entries(entryQuery(message.query), Math.min(message.limit, MAX_PAGE));
			}
			default:
				throw new Error(`Unknown pi message type ${JSON.stringify((message as { type: string }).type)}`);
		}
	}
}
