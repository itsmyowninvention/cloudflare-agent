import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import handler from '../src/index';
import { DEFAULT_MODEL_NAME } from '../src/config';

// For now, you'll need to do something like this to get a correctly-typed
// `Request` to pass to `worker.fetch()`.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

// The entry's fetch handler, with the signature the runtime calls it with.
const fetchHandler = (handler as ExportedHandler<Env>).fetch;
if (fetchHandler === undefined) throw new Error('The Worker exports no fetch handler');

const TOKEN = 'test-token';
const AGENT_URL = 'https://example.com/agents/assistant/demo';

describe('Pi agent worker', () => {
	it('answers 404 outside the agent routes', async () => {
		const request = new IncomingRequest('https://example.com/');
		// Create an empty context to pass to `worker.fetch()`.
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, env, ctx);
		// Wait for all `Promise`s passed to `ctx.waitUntil()` to settle before running test assertions
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(404);
	});

	it('refuses an agent request that carries no token', async () => {
		const request = new IncomingRequest(AGENT_URL);
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(401);
	});

	it('refuses an agent request that carries a wrong token', async () => {
		const request = new IncomingRequest(AGENT_URL, {
			headers: { Authorization: 'Bearer nope' },
		});
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(401);
	});

	it('refuses a token that only resembles the right one', async () => {
		// The same length, a longer one, and a prefix: each differs, and each is refused.
		for (const presented of [TOKEN.replace('t', 'T'), `${TOKEN}x`, TOKEN.slice(0, -1)]) {
			const request = new IncomingRequest(AGENT_URL, {
				headers: { Authorization: `Bearer ${presented}` },
			});
			const ctx = createExecutionContext();
			const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(401);
		}
	});

	it('refuses every request when the token is set to nothing', async () => {
		// `required` in wrangler.jsonc asks that the secret be set, not that it
		// hold anything. One set to nothing must not let in a request that
		// carries a token of the same emptiness.
		const ctx = createExecutionContext();
		const bare = { ...env, AGENT_TOKEN: '' };
		const requests = [
			new IncomingRequest(AGENT_URL),
			new IncomingRequest(`${AGENT_URL}?token=`),
			new IncomingRequest(AGENT_URL, { headers: { Authorization: 'Bearer ' } }),
			new IncomingRequest('https://example.com/api/session?token='),
		];
		for (const request of requests) {
			expect((await fetchHandler(request, bare, ctx)).status).toBe(401);
		}
		await waitOnExecutionContext(ctx);
	});

	it('takes the token from the query, as a WebSocket client has to', async () => {
		const request = new IncomingRequest(`${AGENT_URL}?token=${TOKEN}`);
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
		await waitOnExecutionContext(ctx);
		// A new agent has an empty transcript.
		expect(await response.json()).toEqual([]);
	});

	it('refuses /api/session without the token and names the model with it', async () => {
		const refused = await fetchHandler(
			new IncomingRequest('https://example.com/api/session'),
			{ ...env, AGENT_TOKEN: TOKEN },
			createExecutionContext(),
		);
		expect(refused.status).toBe(401);

		const request = new IncomingRequest('https://example.com/api/session', {
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ session: expect.any(String), model: DEFAULT_MODEL_NAME });
	});

	it('forwards an agent request that carries the token', async () => {
		const request = new IncomingRequest(AGENT_URL, {
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
		await waitOnExecutionContext(ctx);
		// A new agent has an empty transcript.
		expect(await response.json()).toEqual([]);
	});

	it('resets the agent on DELETE', async () => {
		const request = new IncomingRequest(AGENT_URL, {
			method: 'DELETE',
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, { ...env, AGENT_TOKEN: TOKEN }, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(204);
	});
});
