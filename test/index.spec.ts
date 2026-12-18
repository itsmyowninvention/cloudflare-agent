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
