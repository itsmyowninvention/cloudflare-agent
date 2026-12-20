import type { ConversationView, ConversationWatch, WatchCall, WatchEnd } from '@earendil-works/pi-durable';
import { env } from 'cloudflare:workers';
import { evictDurableObject } from 'cloudflare:test';
import type { PiHarness } from 'agents/harness/pi';
import type { Connection } from 'agents/lifecycle';
import { routeAgentRequest } from 'agents';
import { describe, expect, it, vi } from 'vitest';
import { PiSessionMirror } from '../../src/mirror';
import type { PiClientMessage, PiServerMessage } from '../../src/protocol';
import { PiSessionSockets } from '../../src/sockets';
import type { PiMessage } from '../../src/transcript';

async function connect(name: string, query = ''): Promise<WebSocket> {
	const response = await routeAgentRequest(
		new Request(`https://example.com/agents/pi-harness-test/${name}${query}`, {
			headers: { Upgrade: 'websocket' },
		}),
		env,
	);
	expect(response?.status).toBe(101);
	const socket = response!.webSocket as WebSocket;
	socket.accept();
	return socket;
}

/** The close code `socket` gets. */
function closed(socket: WebSocket): Promise<number> {
	return new Promise((resolve) => socket.addEventListener('close', (event) => resolve(event.code)));
}

/**
 * Follows the session as the browser hook does: asks to watch it each time
 * a socket opens, and mirrors every frame into a `PiSessionMirror`.
 */
function follow(socket: WebSocket) {
	const mirror = new PiSessionMirror(() => {});
	const frames: PiServerMessage[] = [];
	const waiters: Array<() => void> = [];
	const attach = (next: WebSocket) => {
		next.addEventListener('message', (event) => {
			if (typeof event.data !== 'string') return;
			const message = JSON.parse(event.data) as PiServerMessage | { type: string };
			if (!('type' in message)) return;
			const frame = message as PiServerMessage;
			frames.push(frame);
			mirror.receive(frame);
			for (const waiter of waiters.splice(0)) waiter();
		});
		mirror.open((message) => next.send(JSON.stringify(message)));
	};
	attach(socket);
	/** The socket dropped; follow on `next`, as a reconnect does. */
	const reconnect = (next: WebSocket) => {
		mirror.close();
		attach(next);
	};
	const until = async (check: () => boolean) => {
		for (let i = 0; i < 500 && !check(); i++) {
			await new Promise<void>((resolve) => {
				waiters.push(resolve);
				setTimeout(resolve, 20);
			});
		}
		if (!check()) throw new Error('Condition never held');
	};
	const views = () => frames.filter((frame) => frame.type === 'view').length;
	return { view: () => mirror.view, mirror, frames, views, until, reconnect };
}

function textOf(message: PiMessage): string {
	return message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** The texts of the messages that start with `prefix `. */
function notes(messages: readonly PiMessage[], prefix: string): string[] {
	return messages.map(textOf).filter((text) => text.startsWith(`${prefix} `));
}

function numbered(prefix: string, count: number): string[] {
	return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);
}

describe('the session WebSocket protocol', () => {
	it("sends the view, then pi's operations for a run started over the socket", async () => {
		const name = crypto.randomUUID();
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);
		expect(client.frames.find((frame) => frame.type === 'hello')).toMatchObject({
			session: '1',
			tools: expect.arrayContaining([expect.objectContaining({ name: 'multiply' })]),
		});

		socket.send(JSON.stringify({ type: 'submit', id: 'c1', input: 'multiply 7' }));
		await client.until(() =>
			client
				.view()
				.messages.some(
					(message) => message.role === 'assistant' && message.parts.some((part) => part.type === 'text' && part.text === 'tool said: 21'),
				),
		);
		await client.until(() => !client.view().running);
		expect(client.frames.find((frame) => frame.type === 'result')).toMatchObject({
			id: 'c1',
			result: { session: '1', accepted: true },
		});
		// The operations rebuilt the same view a client joining now gets.
		const stub = env.PI_HARNESS_TEST.getByName(name);
		expect(client.view()).toEqual(JSON.parse(await stub.snapshotView()));
		socket.close();
	});

	it('gives a client that joins mid-run the running state', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		const receipt = await stub.submit('gate');
		await stub.gateStarted(1);

		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.view().running);
		expect(client.view().tools.map((tool) => tool.name)).toEqual(['gate']);
		expect(client.view().tools[0]?.output).toBe('run 1\n');

		await stub.release();
		await stub.wait(receipt.operationId);
		await client.until(() => !client.view().running);
		expect(client.view().messages.at(-1)?.parts[0]).toEqual({
			type: 'text',
			text: 'tool said: released after 1 runs',
		});
		socket.close();
	});

	it('keeps serving a hibernated socket after the object is evicted', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		await evictDurableObject(stub);
		const before = client.views();
		// The next call restarts the object; its start re-watches the socket.
		const result = await stub.prompt('after hibernation');
		expect(result.text).toBe('echo: after hibernation');
		await client.until(() =>
			client
				.view()
				.messages.some((message) => message.parts.some((part) => part.type === 'text' && part.text === 'echo: after hibernation')),
		);
		expect(client.views()).toBe(before + 1);
		socket.close();
	});

	it('watches again when pi closes and the harness reopens it', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		await stub.closePi();
		// The next call reopens pi; the socket follows the reopened one.
		const result = await stub.prompt('after the reopen');
		expect(result.text).toBe('echo: after the reopen');
		await client.until(() => client.view().messages.some((message) => textOf(message) === 'echo: after the reopen'));
		expect(client.views()).toBe(2);
		socket.close();
	});

	it('closes the socket while pi does not reopen, so the client reconnects', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);
		await stub.prompt('before the failure');

		await stub.failOpens(true);
		const lost = closed(socket);
		await stub.closePi();
		expect(await lost).toBe(1011);

		// A reconnect while pi still does not open is closed too, rather than
		// left open without a watch.
		const retry = await connect(name);
		const retryLost = closed(retry);
		client.reconnect(retry);
		expect(await retryLost).toBe(1011);

		await stub.failOpens(false);
		const next = await connect(name);
		client.reconnect(next);
		await client.until(() => client.views() > 1);
		const result = await stub.prompt('after the reopen');
		expect(result.text).toBe('echo: after the reopen');
		await client.until(() => client.view().messages.some((message) => textOf(message) === 'echo: after the reopen'));
		expect(
			client
				.view()
				.messages.map(textOf)
				.filter((text) => text.length > 0),
		).toEqual(['before the failure', 'echo: before the failure', 'after the reopen', 'echo: after the reopen']);
		next.close();
	});

	it("keeps the messages a client saw after they leave the watch's window", async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		// More than the server ever holds in one window, a batch at a time.
		for (let batch = 0; batch < 15; batch++) {
			await stub.appendNotes(`batch ${batch}:`, 30);
			await client.until(() => client.view().messages.some((message) => textOf(message) === `batch ${batch}: 30`));
		}
		const texts = client.view().messages.map(textOf);
		expect(texts).toHaveLength(450);
		expect(texts.slice(0, 2)).toEqual(['batch 0: 1', 'batch 0: 2']);
		expect(texts.at(-1)).toBe('batch 14: 30');
		expect(client.view().earlier).toBe(false);
		socket.close();
	});

	it('loads earlier messages a page at a time', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		await stub.appendNotes('note', 450);

		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);
		// The window holds only the newest entries.
		const first = notes(client.view().messages, 'note');
		expect(first.length).toBeLessThan(450);
		expect(first.at(-1)).toBe('note 450');
		expect(client.view().earlier).toBe(true);

		let pages = 0;
		while (client.view().earlier) {
			await client.mirror.loadEarlier();
			pages++;
		}
		expect(pages).toBeGreaterThan(1);
		expect(notes(client.view().messages, 'note')).toEqual(numbered('note', 450));
		socket.close();
	});

	it('does not page back past the newest reset', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		await stub.appendNotes('before', 60);
		await stub.reset();
		await stub.appendNotes('after', 60);

		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);
		expect(client.view().earlier).toBe(true);

		await client.mirror.loadEarlier();
		// The page reached the reset: nothing before it shows or loads.
		expect(client.view().earlier).toBe(false);
		const { messages } = client.view();
		expect(messages[0]).toMatchObject({ role: 'notice' });
		expect(textOf(messages[0])).toBe('Context reset');
		expect(notes(messages, 'after')).toEqual(numbered('after', 60));
		expect(notes(messages, 'before')).toEqual([]);
		socket.close();
	});

	it('fills the gap a long disconnection leaves', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		await stub.appendNotes('old', 10);
		const first = await connect(name);
		const client = follow(first);
		await client.until(() => client.views() > 0);
		first.close();

		// More than a window's worth arrives while the client is away.
		await stub.appendNotes('missed', 200);
		const second = await connect(name);
		client.reconnect(second);
		await client.until(() => client.views() > 1);

		const gap = client.view().messages.find((message) => message.role === 'gap');
		expect(gap).toBeDefined();
		expect(notes(client.view().messages, 'old')).toEqual(numbered('old', 10));
		const nextGap = () => client.view().messages.find((message): message is Extract<PiMessage, { role: 'gap' }> => message.role === 'gap');
		for (let next = nextGap(); next !== undefined; next = nextGap()) {
			await client.mirror.fillGap(next);
		}
		expect(notes(client.view().messages, 'missed')).toEqual(numbered('missed', 200));
		second.close();
	});

	it('lists the models a session can run on, and switches to one of them', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);
		const hello = client.frames.find((frame) => frame.type === 'hello');
		if (hello?.type !== 'hello') throw new Error('No hello');
		// The fixture's faux model, and the second one it adds.
		expect(hello.models.map((model) => model.id)).toEqual([expect.any(String), 'faux-slow']);
		const first = hello.models.find((model) => model.id !== 'faux-slow');
		const second = hello.models.find((model) => model.id === 'faux-slow');
		if (first === undefined || second === undefined) throw new Error('No models');

		// A session starts on the harness's default, the faux model.
		const modelOf = async () => JSON.parse(await stub.snapshotView()).model;
		expect(await modelOf()).toEqual({ provider: first.provider, modelId: first.id });

		socket.send(JSON.stringify({ type: 'model', id: 'm1', model: { provider: 'no-such-provider', id: 'no-such-model' } }));
		await client.until(() => client.frames.some((frame) => frame.type === 'error'));
		expect(client.frames.find((frame) => frame.type === 'error')).toMatchObject({ id: 'm1' });
		expect(await modelOf()).toEqual({ provider: first.provider, modelId: first.id });

		socket.send(JSON.stringify({ type: 'model', id: 'm2', model: { provider: second.provider, id: second.id } }));
		await client.until(() => client.frames.some((frame) => frame.type === 'result' && frame.id === 'm2'));
		expect(await modelOf()).toEqual({ provider: second.provider, modelId: second.id });
		// The client's view shows the change too.
		await client.until(() => client.view().model?.modelId === second.id);

		// And the next run goes to the new model.
		const result = await stub.prompt('after the switch');
		expect(result.text).toBe('echo: after the switch');
		socket.close();
	});

	it('refuses a connection whose session is not a session id, and says why', async () => {
		const socket = await connect(crypto.randomUUID(), '?session=not-an-id');
		const frames: PiServerMessage[] = [];
		socket.addEventListener('message', (event) => {
			if (typeof event.data === 'string') frames.push(JSON.parse(event.data) as PiServerMessage);
		});

		// (The WebSockets capability sends its own identity frame first.)
		expect(await closed(socket)).toBe(1008);
		expect(frames.filter((frame) => frame.type === 'error')).toEqual([{ type: 'error', message: 'Invalid pi session "not-an-id"' }]);
	});

	it('refuses a connection with a session value too long for a tag, and says as much of it as fits', async () => {
		// A connection tag is at most 256 characters, and the runtime refuses a
		// longer one: the refusal cannot say such a value whole.
		const value = 'x'.repeat(2000);
		const socket = await connect(crypto.randomUUID(), `?session=${value}`);
		const frames: PiServerMessage[] = [];
		socket.addEventListener('message', (event) => {
			if (typeof event.data === 'string') frames.push(JSON.parse(event.data) as PiServerMessage);
		});

		expect(await closed(socket)).toBe(1008);
		const refusal = frames.find((frame) => frame.type === 'error');
		expect(refusal).toEqual({ type: 'error', message: `Invalid pi session "${'x'.repeat(32)}..."` });
	});

	it('closes a refused connection with a reason the protocol has room for, whatever the session value', async () => {
		// A close reason is at most 123 bytes of UTF-8, and each of these
		// characters is three of them.
		const socket = await connect(crypto.randomUUID(), `?session=${'中'.repeat(60)}`);
		const ended = new Promise<{ code: number; reason: string }>((resolve) =>
			socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason })),
		);

		const end = await ended;
		expect(end.code).toBe(1008);
		expect(end.reason).toBe(`Invalid pi session "${'中'.repeat(32)}..."`);
		expect(new TextEncoder().encode(end.reason).byteLength).toBeLessThanOrEqual(123);
	});

	it("takes a prompt in parts, as a message's content may come", async () => {
		const name = crypto.randomUUID();
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		socket.send(JSON.stringify({ type: 'submit', id: 'p1', input: [{ type: 'text', text: 'echo in parts' }] }));
		await client.until(() => client.frames.some((frame) => frame.type === 'result' && frame.id === 'p1'));
		await client.until(() => !client.view().running);
		expect(textOf(client.view().messages.at(-1)!)).toBe('echo: echo in parts');
		socket.close();
	});

	it('answers a frame that is no command with an error, and serves on', async () => {
		const name = crypto.randomUUID();
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		for (const raw of ['null', '[]', '"hello"', '42', '{"kind":"submit"}', '{']) socket.send(raw);
		const errors = () => client.frames.filter((frame): frame is Extract<PiServerMessage, { type: 'error' }> => frame.type === 'error');
		await client.until(() => errors().length === 6);
		expect(errors().map((frame) => frame.message)).toEqual([...Array<string>(5).fill('Malformed message'), 'Malformed JSON']);

		// None of it reached the session, which takes a command as before.
		expect(client.view().messages).toEqual([]);
		socket.send(JSON.stringify({ type: 'submit', id: 'c1', input: 'echo after the noise' }));
		await client.until(() => client.frames.some((frame) => frame.type === 'result' && frame.id === 'c1'));
		await client.until(() => !client.view().running);
		expect(textOf(client.view().messages.at(-1)!)).toBe('echo: echo after the noise');
		socket.close();
	});

	it('answers a command of the wrong shape with its error, and changes nothing', async () => {
		const name = crypto.randomUUID();
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		const commands: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[{ type: 'model', id: 'a' }, 'Invalid model'],
			[{ type: 'model', id: 'b', model: { provider: 'faux' } }, 'Invalid model'],
			[{ type: 'submit', id: 'c', input: null }, 'Invalid input'],
			[{ type: 'submit', id: 'g', input: ['text'] }, 'Invalid input'],
			[{ type: 'submit', id: 'h', input: [{ type: 'text', text: 'fine' }, 5] }, 'Invalid input'],
			[{ type: 'submit', id: 'i', input: [{ text: 'no type' }] }, 'Invalid input'],
			[{ type: 'submit', id: 'd', input: 'echo', whenBusy: 'later' }, 'Invalid whenBusy'],
			[{ type: 'submit', id: 'e', input: 'echo', operationId: '' }, 'Invalid operationId'],
			[{ type: 'reset', id: 'f', handoff: 5 }, 'Invalid handoff'],
		];
		for (const [command] of commands) socket.send(JSON.stringify(command));
		const errors = () => client.frames.filter((frame): frame is Extract<PiServerMessage, { type: 'error' }> => frame.type === 'error');
		await client.until(() => errors().length === commands.length);
		expect(errors().map((frame) => [frame.id, frame.message])).toEqual(commands.map(([command, message]) => [command.id, message]));
		// Nothing ran, and the session is as it was.
		expect(client.view().messages).toEqual([]);
		expect(JSON.parse(await env.PI_HARNESS_TEST.getByName(name).snapshotView())).toMatchObject({ messages: [], running: false });
		socket.close();
	});

	it('ends with the newest watch when watches for one socket overlap', async () => {
		const name = crypto.randomUUID();
		const stub = env.PI_HARNESS_TEST.getByName(name);
		await stub.appendNotes('note', 30);
		const socket = await connect(name);
		const client = follow(socket);
		await client.until(() => client.views() > 0);

		// Asked for twice more, back to back, as `reattach()` and a client's own
		// `watch` can be. Each is answered, and the socket ends on the last.
		socket.send(JSON.stringify({ type: 'watch', id: 'w1' }));
		socket.send(JSON.stringify({ type: 'watch', id: 'w2', from: 10 }));
		const answered = (id: string) => client.frames.some((frame) => frame.type === 'result' && frame.id === id);
		await client.until(() => answered('w1') && answered('w2'));
		await client.until(() => client.views() === 3);

		// What changes the session after that reaches the client whole.
		await stub.appendNotes('late', 5, 1);
		await client.until(() => client.view().messages.some((message) => textOf(message) === 'late 5'));
		expect(client.view()).toEqual(JSON.parse(await stub.snapshotView()));
		socket.close();
	});
});

/** Let what is queued in microtasks run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** Wait as long as `ms`. */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A harness whose watches open when the test says so, which puts the
 * sockets' calls in the order the test wants.
 */
function scriptedHarness() {
	const opening: Array<(watch: ConversationWatch) => void> = [];
	const harness = {
		session: () => ({
			watch: () =>
				new Promise<ConversationWatch>((resolve) => {
					opening.push(resolve);
				}),
		}),
	} as unknown as PiHarness;
	return { harness, opening };
}

/** A watch of the scripted harness, and what the test can make of it. */
function scriptedWatch() {
	let listener: ((call: WatchCall<ConversationView>) => Promise<void>) | undefined;
	let end: (end: WatchEnd) => void = () => {};
	let stopped: () => void = () => {};
	const watch = {
		value: { entries: [], docs: {} } as unknown as ConversationView,
		start: (next: NonNullable<typeof listener>) => void (listener = next),
		stop: async () => {
			stopped();
			end({ kind: 'stopped' });
			return { kind: 'stopped' } as WatchEnd;
		},
		closed: new Promise<WatchEnd>((resolve) => (end = resolve)),
	};
	return {
		watch: watch as unknown as ConversationWatch,
		stopped: new Promise<void>((resolve) => (stopped = resolve)),
		/** Deliver a change, as pi does. */
		change: () => listener?.({ kind: 'value', value: watch.value, ops: [], retired: false }),
		/** End on its own, as pi closing does. */
		end: () => end({ kind: 'ended' }),
	};
}

/** A connected socket that keeps what it is sent, and how it was closed. */
function fakeSocket() {
	const frames: PiServerMessage[] = [];
	const closed: [number, string][] = [];
	const socket = {
		tags: ['pi-session:1'],
		readyState: 1,
		send: (data: string) => void frames.push(JSON.parse(data) as PiServerMessage),
		close: (code: number, reason: string) => void closed.push([code, reason]),
	};
	return { socket: socket as unknown as Connection, frames, closed };
}

/** The sockets over a scripted harness, and their message handler. */
function scriptedSockets(rewatchDelaysMs?: readonly number[]) {
	const harness = scriptedHarness();
	const peer = fakeSocket();
	const sockets = new PiSessionSockets(harness.harness, {} as never, {} as never, () => [], { rewatchDelaysMs });
	const { handlers } = sockets.options();
	if (handlers?.onMessage === undefined) throw new Error('The sockets have no message handler');
	const { onMessage } = handlers;
	const watch = () => onMessage(peer.socket, JSON.stringify({ type: 'watch' }));
	/** Open the request at `index` of those not yet opened with `next`, as a test that picks the order wants. */
	const openWith = (index: number, next: ConversationWatch) => harness.opening.splice(index, 1)[0]?.(next);
	/** Open every watch asked for and not yet opened; they are returned, in the order they were asked for. */
	const open = () => {
		const pending = harness.opening.splice(0);
		const watches = pending.map(() => scriptedWatch());
		pending.forEach((resolve, index) => resolve(watches[index].watch));
		return watches;
	};
	return { ...harness, ...peer, watch, open, openWith };
}

describe('the session sockets over a scripted harness', () => {
	it('gives a socket to the latest watch asked for, whichever opens first', async () => {
		const test = scriptedSockets();
		const older = scriptedWatch();
		const newer = scriptedWatch();

		const first = test.watch();
		const second = test.watch();
		expect(test.opening).toHaveLength(2);
		// The older request opens last.
		test.openWith(1, newer.watch);
		await second;
		test.openWith(0, older.watch);
		await first;

		// Only the newer watch's view reached the socket, and the older one, superseded, was stopped.
		expect(test.frames.filter((frame) => frame.type === 'view')).toHaveLength(1);
		await older.stopped;

		// The superseded watch delivers nothing, whatever it is told since; the current one does.
		older.change();
		expect(test.frames.filter((frame) => frame.type === 'ops')).toHaveLength(0);
		newer.change();
		expect(test.frames.filter((frame) => frame.type === 'ops')).toHaveLength(1);
	});

	it('stops the watch a socket had when a newer one takes its place', async () => {
		const test = scriptedSockets();
		const older = scriptedWatch();
		const newer = scriptedWatch();

		const first = test.watch();
		test.openWith(0, older.watch);
		await first;
		const second = test.watch();
		test.openWith(0, newer.watch);
		await second;

		await older.stopped;
		expect(test.frames.filter((frame) => frame.type === 'view')).toHaveLength(2);
		// Nothing of the replaced watch is sent after the view that replaced it.
		older.change();
		expect(test.frames.filter((frame) => frame.type === 'ops')).toHaveLength(0);
		newer.change();
		expect(test.frames.filter((frame) => frame.type === 'ops')).toHaveLength(1);
	});

	it('closes the socket once watches keep ending as soon as they start', async () => {
		// Three delays: as many watches again, then the socket is closed for the client to reconnect, backing off.
		const test = scriptedSockets([0, 0, 0]);
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

		const live: ReturnType<typeof scriptedWatch>[] = [];
		const done = test.watch();
		live.push(...test.open());
		await done;
		for (;;) {
			// Each watch ends once it has sent its view, as pi closing does.
			const next = live.shift();
			if (next === undefined) break;
			next.end();
			await settle();
			live.push(...test.open());
			await settle();
		}
		warned.mockRestore();

		// The watch asked for, and one for each delay: none after that.
		expect(test.frames.filter((frame) => frame.type === 'view')).toHaveLength(4);
		expect(test.opening).toHaveLength(0);
		expect(test.closed).toEqual([[1011, "Lost the session's watch"]]);
	});

	it('leaves the socket to a watch the client asks for while it waits to watch again', async () => {
		// Every watch again waits, so that the client's request lands in the wait.
		const test = scriptedSockets([500, 500, 500]);
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const first = scriptedWatch();
			const done = test.watch();
			test.openWith(0, first.watch);
			await done;
			first.end();
			await settle();

			// The client asks to watch, with the window its transcript ends at, while
			// the ended watch's turn to be asked for again has not come.
			test.watch();
			expect(test.opening).toHaveLength(1);
			await sleep(700);
			// No watch was asked for beyond the client's, which would have superseded it.
			expect(test.opening).toHaveLength(1);

			const clients = scriptedWatch();
			test.openWith(0, clients.watch);
			await settle();
			expect(test.frames.filter((frame) => frame.type === 'view')).toHaveLength(2);
			clients.change();
			expect(test.frames.filter((frame) => frame.type === 'ops')).toHaveLength(1);
			expect(test.opening).toHaveLength(0);
			expect(test.closed).toEqual([]);
		} finally {
			warned.mockRestore();
		}
	});

	it('watches again at once after a watch ends once, and after the first wait the time after', async () => {
		const test = scriptedSockets([0, 600, 600, 600]);
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const first = scriptedWatch();
			const done = test.watch();
			test.openWith(0, first.watch);
			await done;

			// Lost once: watched again at once, whatever the later waits are.
			first.end();
			await settle();
			expect(test.opening).toHaveLength(1);
			const second = scriptedWatch();
			test.openWith(0, second.watch);
			await settle();

			// Lost twice in a row: watched again after the first wait, and not before.
			second.end();
			await settle();
			await sleep(300);
			expect(test.opening).toHaveLength(0);
			await sleep(500);
			expect(test.opening).toHaveLength(1);
			expect(test.closed).toEqual([]);
		} finally {
			warned.mockRestore();
		}
	});
});
