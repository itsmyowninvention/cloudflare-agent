import { DurableObject } from 'cloudflare:workers';
import { Workspace } from '@cloudflare/computer';
import { createModels, type MutableModels } from '@earendil-works/pi-ai/models';
import { zaiCodingCnProvider } from '@earendil-works/pi-ai/providers/zai-coding-cn';
import { createRegistry, Harness, type AgentState } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { routeAgentRequest } from 'agents/routing';
import { WebSockets } from 'agents/websockets';
import { DEFAULT_MODEL, DEFAULT_MODEL_NAME } from './config';
import { PiSessionSockets } from './sockets';
import { createWorkspaceTools } from './workspace';

const PREAMBLE =
	'You are a concise assistant. You have a durable workspace at /workspace: read, write, edit, delete, list (ls), find and grep files there. Paths are absolute. Use tools whenever they can answer the request, and explain their results plainly.';

/** The binding pi-ai's Zhipu provider asks for its key by. */
const KEY_BINDING = 'ZAI_CODING_CN_API_KEY';

/**
 * The models a session can run on: the Zhipu coding plan, called directly,
 * as AI Gateway lists no provider for Zhipu and so can neither hold the key
 * nor carry the requests. pi-ai reads a provider's key from process.env by
 * default; a Worker keeps it in a binding, so answer with the one the
 * provider names.
 */
function createAgentModels(env: Env): MutableModels {
	const models = createModels({
		authContext: {
			env: async (name) => (name === KEY_BINDING ? env.ZAI_CODING_CN_API_KEY : undefined),
			fileExists: async () => false,
		},
	});
	models.setProvider(zaiCodingCnProvider());
	return models;
}

/**
 * Refuses a request that does not carry the `AGENT_TOKEN` secret, as a Bearer token or,
 * because browsers cannot set an `Authorization` header on a WebSocket upgrade, as a
 * `token` query parameter.
 * https://developers.cloudflare.com/agents/runtime/routing/authentication/
 */
function checkAgentToken(request: Request, token: string): Response | undefined {
	const authorization = request.headers.get('Authorization');
	const presented = authorization?.startsWith('Bearer ')
		? authorization.slice('Bearer '.length)
		: new URL(request.url).searchParams.get('token');
	if (presented !== token) {
		return new Response('Unauthorized', { status: 401 });
	}
	return undefined;
}

export class Assistant extends DurableObject<Env> {
	// Pi's tools and prompt sections. Create one per object.
	readonly registry = createRegistry();
	// The models a session can run on.
	readonly models = createAgentModels(this.env);

	// Tools: a durable filesystem in the object's SQLite database
	readonly workspace = new Workspace({ storage: this.ctx.storage });

	// Harness: the Pi agent loop, with the workspace as its tools
	readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) => {
			this.registry.install({
				name: 'workspace',
				sections: [{ key: 'preamble', render: () => PREAMBLE, tag: false }],
				tools: createWorkspaceTools(this.workspace),
			});
			if (this.models.getModel(DEFAULT_MODEL.provider, DEFAULT_MODEL.id) === undefined) {
				throw new Error(`${DEFAULT_MODEL_NAME} is not a model its provider lists`);
			}
			return Harness.open(storage, instrument({ models: this.models, registry: this.registry }), context);
		},
		defaults: { model: DEFAULT_MODEL },
		// Pi's runs, model requests, and tool calls as spans in the Agents view
		tracing: { exporter: this.env.OTLP },
	});

	// App glue: the session protocol of `sockets.ts`, on each WebSocket
	readonly sockets = new PiSessionSockets(this.harness, this.registry, this.models, (tag) => this.ctx.getWebSockets(tag));

	// Capability: clients follow a session and send commands over WebSockets
	readonly webSockets = new WebSockets(this.sockets.options());

	// Runtime: the Lifecycle starts the capabilities and the harness, and
	// handles the object's fetch, alarm, and WebSocket events
	readonly lifecycle = Lifecycle.install(this).use(this.webSockets).use(this.harness);

	/** Host startup, after the harness has opened pi. Watches live in memory, so sockets that outlived the last isolate get new ones. */
	async onStart(): Promise<void> {
		await this.sockets.reattach();
		await this.#followAvailableModels();
	}

	// Plain HTTP, for scripts: a POST sends a prompt and waits for the answer, a DELETE
	// starts a new context, and anything else returns the transcript.
	async onRequest(request: Request): Promise<Response> {
		if (request.method === 'DELETE') {
			await this.harness.session().reset();
			return new Response(null, { status: 204 });
		}
		if (request.method !== 'POST') {
			return Response.json(await this.harness.messages());
		}
		const prompt = (await request.text()).trim();
		if (prompt === '') {
			return new Response('Prompt is empty', { status: 400 });
		}
		const { status, text } = await this.harness.prompt(prompt);
		return Response.json({ status, text });
	}

	/**
	 * A session keeps the model it started with. Point it at the default again
	 * when no provider lists that model, as after this Worker stopped calling
	 * the provider it names.
	 */
	async #followAvailableModels(): Promise<void> {
		for (const { id } of await this.harness.sessions.list()) {
			const session = this.harness.session(id);
			const watch = await session.watch();
			const named = (watch.value.docs['pi.agent'] as AgentState | undefined)?.model;
			await watch.stop();
			if (named !== undefined && this.models.getModel(named.provider, named.modelId) === undefined) {
				await session.setModel(DEFAULT_MODEL);
			}
		}
	}
}

export default {
	async fetch(request, env): Promise<Response> {
		// Both hooks: one unchecked, and that kind of request reaches every agent unauthenticated.
		const check = (req: Request) => checkAgentToken(req, env.AGENT_TOKEN);
		if (new URL(request.url).pathname === '/api/session') {
			// A fresh session id for the page to open its WebSocket against, and the
			// model it will run on. The page also uses it to check its token.
			const refused = check(request);
			return refused ?? Response.json({ session: crypto.randomUUID(), model: DEFAULT_MODEL_NAME });
		}
		return (
			(await routeAgentRequest(request, env, { onBeforeConnect: check, onBeforeRequest: check })) ??
			new Response('Not found', { status: 404 })
		);
	},
} satisfies ExportedHandler<Env>;
