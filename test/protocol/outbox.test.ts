import { env } from 'cloudflare:workers';
import { routeAgentRequest } from 'agents';
import { describe, expect, it, vi } from 'vitest';
import { PiCommandOutbox } from '../../src/outbox';
import type { PiServerMessage } from '../../src/protocol';
import type { PiSessionView } from '../../src/view';

async function connect(name: string): Promise<WebSocket> {
	const response = await routeAgentRequest(
		new Request(`https://example.com/agents/pi-harness-test/${name}`, {
			headers: { Upgrade: 'websocket' },
		}),
		env,
	);
	expect(response?.status).toBe(101);
	const socket = response!.webSocket as WebSocket;
	socket.accept();
	return socket;
}

/**
 * Send every pending submit, as the hook does on open; await the `result`
 * or `error` with `id`.
 */
function replay(socket: WebSocket, outbox: PiCommandOutbox, id: string): Promise<PiServerMessage> {
	const answered = new Promise<PiServerMessage>((resolve) => {
		socket.addEventListener('message', (event) => {
			if (typeof event.data !== 'string') return;
			const message = JSON.parse(event.data) as PiServerMessage;
			if ((message.type === 'result' || message.type === 'error') && message.id === id) {
				resolve(message);
			}
		});
	});
	outbox.sendPending((data) => socket.send(data));
	return answered;
}

describe('the client command outbox', () => {
	it('names each submit with an operation id and keeps it until a result', () => {
		const outbox = new PiCommandOutbox();
		const submit = outbox.submit('hello', 'followUp');

		expect(submit).toMatchObject({
			type: 'submit',
			input: 'hello',
			whenBusy: 'followUp',
		});
		expect(submit.operationId).toBe(submit.id);
		expect(outbox.pending()).toEqual([submit]);

		outbox.receive({ type: 'result', id: 'other', result: null });
		expect(outbox.pending()).toEqual([submit]);
		outbox.receive({ type: 'result', id: submit.id, result: null });
		expect(outbox.pending()).toEqual([]);
	});

	it('drops a submit the server answered with an error', () => {
		const outbox = new PiCommandOutbox();
		const submit = outbox.submit('hello');
		outbox.receive({ type: 'error', id: submit.id, message: 'rejected' });
		expect(outbox.pending()).toEqual([]);
	});

	it('sends nothing on open with nothing pending', () => {
		const outbox = new PiCommandOutbox();
		const sent: string[] = [];
		outbox.sendPending((data) => sent.push(data));
		expect(sent).toEqual([]);

		const submit = outbox.submit('hello');
		outbox.receive({ type: 'result', id: submit.id, result: null });
		outbox.sendPending((data) => sent.push(data));
		expect(sent).toEqual([]);
	});

	it('sends an unanswered submit again on reconnect without running it twice', async () => {
		const name = crypto.randomUUID();
		const outbox = new PiCommandOutbox();
		const submit = outbox.submit('echo once');

		// The server admits the prompt, but the socket drops before the client
		// reads the result.
		const first = await connect(name);
		await replay(first, outbox, submit.id);
		first.close();
		expect(outbox.pending()).toEqual([submit]);

		const second = await connect(name);
		const result = await replay(second, outbox, submit.id);
		outbox.receive(result);
		second.close();

		expect(result).toMatchObject({ result: { accepted: false } });
		expect(outbox.pending()).toEqual([]);
		const stub = env.PI_HARNESS_TEST.getByName(name);
		await stub.wait(submit.operationId);
		const view = JSON.parse(await stub.snapshotView()) as PiSessionView;
		const prompts = view.messages.filter(
			(message) => message.role === 'user' && message.parts.some((part) => part.type === 'text' && part.text === 'echo once'),
		);
		expect(prompts).toHaveLength(1);
	});

	it('keeps a command sent while no socket was open, and sends it when one opens', () => {
		const outbox = new PiCommandOutbox();
		const sent: string[] = [];
		const abort = { type: 'abort', id: 'a1' } as const;
		outbox.keep(abort);

		// What went out is told, for whoever keeps track of what awaits an answer.
		expect(outbox.sendPending((data) => sent.push(data))).toEqual([abort]);
		expect(sent).toEqual([JSON.stringify(abort)]);
		// Answered, it is not sent again.
		outbox.receive({ type: 'result', id: 'a1', result: true });
		outbox.sendPending((data) => sent.push(data));
		expect(sent).toHaveLength(1);
		expect(outbox.pending()).toEqual([]);
	});

	it('keeps only what may be sent again, as its type says', () => {
		const outbox = new PiCommandOutbox();
		outbox.keep({ type: 'abort', id: 'a1' });
		// @ts-expect-error -- a reset is not kept: sent again after its answer was lost, it would wipe the context made since.
		outbox.keep({ type: 'reset', id: 'r1' });
	});

	it('drops the oldest commands past its limit, and every one past its age', () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		try {
			const outbox = new PiCommandOutbox();
			const ids = Array.from({ length: 51 }, (_, i) => outbox.submit(`prompt ${i}`).id);
			// Fifty are kept, the newest: the first is past the limit.
			expect(outbox.pending().map((command) => command.id)).toEqual(ids.slice(1));
			// An hour on, they are past their age too.
			clock.mockReturnValue(now + 60 * 60 * 1000);
			expect(outbox.pending()).toEqual([]);
		} finally {
			clock.mockRestore();
		}
	});
});
