import type { EntryId } from '@earendil-works/pi-durable';
import { useAgent } from 'agents/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { randomId } from './id';
import { PiSessionMirror } from './mirror';
import { PiCommandOutbox, isRepeatable } from './outbox';
import { EMPTY_VIEW } from './view';
import type { ClientMessage, ModelInfo, ServerMessage, SessionView, ToolInfo } from './protocol';

export type ConnectionStatus = 'connecting' | 'open' | 'closed';

type State = SessionView & {
	readonly status: ConnectionStatus;
	/** Every registered tool, from the server's hello. */
	readonly catalog: readonly ToolInfo[];
	/** Every model the session can switch to, from the server's hello. */
	readonly models: readonly ModelInfo[];
	/** A page of earlier or missing messages is loading. */
	readonly loading: boolean;
	/**
	 * Why the server would not run the last command, until one succeeds. Kept
	 * apart from the session's own `error`, which the next view sets again.
	 */
	readonly commandError: string | null;
};

const INITIAL_STATE: State = {
	...EMPTY_VIEW,
	status: 'connecting',
	catalog: [],
	models: [],
	loading: false,
	commandError: null,
};

/**
 * One pi session over the harness's WebSocket protocol, connected with
 * `useAgent`. Each time the socket opens, the client asks to watch the
 * session; `PiSessionMirror` applies the server's view and operations,
 * keeps the whole transcript the client has seen, and projects it with the
 * same `projectView` the server tests use. A reconnect resumes after the
 * newest entry the client has. The client sends again every submit whose
 * answer the socket never delivered; the harness deduplicates them by
 * operation id, so each runs once.
 *
 * `query` rides on the socket's URL, and carries the access token.
 */
export function usePiSession(object: string, query: Record<string, string>) {
	const [state, setState] = useState<State>(INITIAL_STATE);
	// Unanswered commands, sent again each time the socket opens.
	const [outbox] = useState(() => new PiCommandOutbox());
	// The session as the client has it. Another object starts from a clean
	// slate.
	const [mirrored, setMirrored] = useState(() => ({
		object,
		mirror: createMirror(setState),
	}));
	let mirror = mirrored.mirror;
	if (mirrored.object !== object) {
		mirror = createMirror(setState);
		setMirrored({ object, mirror });
		setState(INITIAL_STATE);
	}

	const agent = useAgent({
		agent: 'assistant',
		name: object,
		query,
		onOpen: () => setState((current) => ({ ...current, status: 'open' })),
		onClose: () => {
			mirror.close();
			setState((current) => ({ ...current, status: 'closed' }));
		},
		onMessage: (event) => {
			let message: ServerMessage;
			try {
				message = JSON.parse(String(event.data)) as ServerMessage;
			} catch {
				return;
			}
			outbox.receive(message);
			mirror.receive(message);
			switch (message.type) {
				case 'hello':
					setState((current) => ({ ...current, catalog: message.tools, models: message.models }));
					return;
				case 'result':
					// A command succeeded: whatever the last one failed on is over.
					setState((current) => (current.commandError === null ? current : { ...current, commandError: null }));
					return;
				case 'error':
					setState((current) => ({ ...current, commandError: message.message }));
					return;
				default:
					return;
			}
		},
	});

	useEffect(() => {
		// Submits belong to the last object's session.
		outbox.clear();
	}, [object, outbox]);

	// The last object's mirror stops loading pages.
	const currentMirror = useRef(mirror);
	useEffect(() => {
		currentMirror.current = mirror;
		return () => mirror.close();
	}, [mirror]);

	useEffect(() => {
		if (state.status !== 'open') return;
		mirror.open((message) => agent.send(JSON.stringify(message)));
		outbox.sendPending((data) => agent.send(data));
	}, [state.status, agent, mirror, outbox]);

	/**
	 * Send `command`. With no socket open, or one that closed as it took the
	 * command, what may be sent again is kept for the next, as its answer can
	 * find it by its `id`: a submit, a stop, or a model switch is not dropped
	 * because the socket dropped. A reset may not be sent again, so it is
	 * said to have failed instead.
	 */
	const send = useCallback(
		(command: ClientMessage) => {
			if (agent.readyState === WebSocket.OPEN) {
				try {
					agent.send(JSON.stringify(command));
					return;
				} catch {
					// Closed in between: handled below as not sent.
				}
			}
			const { id } = command;
			if (id !== undefined && isRepeatable(command)) {
				outbox.keep({ ...command, id });
				return;
			}
			// Sent again after its answer was lost, a reset would wipe the context made since.
			setState((current) => ({ ...current, commandError: `Not connected: the ${command.type} was not sent.` }));
		},
		[agent, outbox],
	);

	/**
	 * Idle: starts a run. Busy: queued as a follow-up, or steers the run.
	 * Kept in the outbox until answered, and sent again if the socket drops
	 * first.
	 */
	const submit = useCallback(
		(text: string, whenBusy: 'followUp' | 'steer' = 'followUp') => send(outbox.submit(text, whenBusy)),
		[send, outbox],
	);

	const abort = useCallback(() => send({ type: 'abort', id: randomId() }), [send]);

	const reset = useCallback(() => send({ type: 'reset', id: randomId() }), [send]);

	/** Change the session's model. Its next request goes to the new one. */
	const setModel = useCallback((model: ModelInfo) => send({ type: 'model', id: randomId(), model }), [send]);

	// Page loads in flight, by mirror: `loading` shows until the last of them settles.
	const loads = useRef(new WeakMap<PiSessionMirror, number>());

	/** Run one page load of this object's mirror, showing `loading` meanwhile. */
	const load = useCallback(
		(loading: Promise<void>) => {
			const update = (change: (current: State) => State) => {
				// Another object's state took this one's place.
				if (currentMirror.current === mirror) setState(change);
			};
			loads.current.set(mirror, (loads.current.get(mirror) ?? 0) + 1);
			update((current) => (current.loading ? current : { ...current, loading: true }));
			const settled = () => {
				const left = (loads.current.get(mirror) ?? 1) - 1;
				loads.current.set(mirror, left);
				// Loads can overlap: the last to settle hides `loading`.
				if (left === 0) update((current) => ({ ...current, loading: false }));
			};
			// The server's `error` frame shows a failed load; a dropped socket
			// shows as the connection status, and the user can try again.
			loading.then(settled, settled);
		},
		[mirror],
	);

	/** Load the page of messages before the oldest one shown. */
	const loadEarlier = useCallback(() => load(mirror.loadEarlier()), [load, mirror]);

	/** Load the next page of messages a `gap` message stands for. */
	const fillGap = useCallback((gap: { after: EntryId; upTo: EntryId }) => load(mirror.fillGap(gap)), [load, mirror]);

	return { ...state, submit, abort, reset, setModel, loadEarlier, fillGap };
}

function createMirror(setState: (update: (current: State) => State) => void): PiSessionMirror {
	return new PiSessionMirror((view) => setState((current) => ({ ...current, ...view })));
}
