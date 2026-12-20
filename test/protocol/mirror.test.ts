import { describe, expect, it } from 'vitest';
import type { ConversationView } from '@earendil-works/pi-durable';
import { PiSessionMirror, type PiSend } from '../../src/mirror';
import type { PiClientMessage } from '../../src/protocol';

/**
 * `PiSessionMirror` is the client's copy of a session, fed by the socket
 * protocol of `sockets.test.ts`. These are its moves with a socket that
 * answers late, or never, or is replaced.
 */

/** Let what is queued in microtasks, and a timer or two, run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A view whose window starts after entry `before`, so that there are earlier entries to load. */
function viewAfter(before: number): ConversationView {
	return { conversation: { id: '1' }, entries: [], before, docs: {} } as unknown as ConversationView;
}

describe('the session mirror', () => {
	it('gives up on a page the server does not answer, so that it can be asked again', async () => {
		const asked: PiClientMessage[] = [];
		const mirror = new PiSessionMirror(() => {}, { pageTimeoutMs: 20 });
		mirror.open((message) => asked.push(message));
		mirror.receive({ type: 'view', session: '1', view: viewAfter(5) });
		expect(mirror.view.earlier).toBe(true);

		await expect(mirror.loadEarlier()).rejects.toThrow('The server did not answer in time');
		expect(asked.map((message) => message.type)).toEqual(['watch', 'entries']);
		// Nothing is left pending: asked again on a new socket, the page is asked for there.
		mirror.close();
		mirror.open((message) => asked.push(message));
		const again = mirror.loadEarlier();
		await settle();
		expect(asked.filter((message) => message.type === 'entries')).toHaveLength(2);
		await expect(again).rejects.toThrow('The server did not answer in time');
	});

	it('drops the pages the last socket was asked for when another opens', async () => {
		const mirror = new PiSessionMirror(() => {});
		mirror.open(() => {});
		mirror.receive({ type: 'view', session: '1', view: viewAfter(5) });
		const loading = mirror.loadEarlier();
		// The page is asked for a tick later, on the socket open then.
		await settle();
		mirror.open(() => {});
		await expect(loading).rejects.toThrow('Disconnected');
	});

	it('keeps the pages a socket was asked for when that socket opens again', async () => {
		const asked: PiClientMessage[] = [];
		// The same function for as long as it is the same socket, as the hook gives it.
		const send: PiSend = (message) => void asked.push(message);
		const mirror = new PiSessionMirror(() => {}, { pageTimeoutMs: 200 });
		mirror.open(send);
		mirror.receive({ type: 'view', session: '1', view: viewAfter(5) });
		const loading = mirror.loadEarlier();
		await settle();
		const request = asked.find((message) => message.type === 'entries');
		if (request?.type !== 'entries') throw new Error('No page was asked for');

		// Opened again on the same socket, the page is still waited for: it is answered by its own answer.
		mirror.open(send);
		mirror.receive({ type: 'error', id: request.id, message: 'Invalid limit' });
		await expect(loading).rejects.toThrow('Invalid limit');
	});

	it('applies no operation of a closed socket, and takes the next view whole', () => {
		const shown: number[] = [];
		const mirror = new PiSessionMirror(() => shown.push(shown.length));
		mirror.open(() => {});
		mirror.receive({ type: 'view', session: '1', view: viewAfter(5) });
		mirror.close();
		// An operation of the closed socket has no view to apply to.
		mirror.receive({ type: 'ops', session: '1', ops: [] });
		expect(shown).toHaveLength(1);
		mirror.open(() => {});
		mirror.receive({ type: 'view', session: '1', view: viewAfter(5) });
		expect(shown).toHaveLength(2);
	});

	it('answers a page that arrives, with the answer to its own id', async () => {
		const asked: PiClientMessage[] = [];
		const mirror = new PiSessionMirror(() => {}, { pageTimeoutMs: 20 });
		mirror.open((message) => asked.push(message));
		mirror.receive({ type: 'view', session: '1', view: viewAfter(5) });
		const loading = mirror.loadEarlier();
		await settle();
		const request = asked.find((message) => message.type === 'entries');
		if (request?.type !== 'entries') throw new Error('No page was asked for');
		// Another request's answer does not settle it; its own does.
		mirror.receive({ type: 'error', id: 'another', message: 'Invalid limit' });
		mirror.receive({ type: 'error', id: request.id, message: 'Invalid limit' });
		await expect(loading).rejects.toThrow('Invalid limit');
	});
});
