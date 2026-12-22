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
import { admittedOn, avatarUrl, handleDiscordRoute, isDiscordRoute } from './discord';
import { ROUTES } from './routes';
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
 * What `work` answers, or 500 with `failure` when it throws. The agent, not
 * the caller, is what failed, and why is logged: it may name the provider.
 */
async function orFailed(failure: string, work: () => Promise<Response>): Promise<Response> {
	try {
		return await work();
	} catch (error) {
		console.error(failure, error);
		return Response.json({ error: failure }, { status: 500 });
	}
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
			return orFailed('The agent did not start a new context', async () => {
				await this.harness.session().reset();
				return new Response(null, { status: 204 });
			});
		}
		if (request.method !== 'POST') {
			return orFailed('The agent did not give its transcript', async () => Response.json(await this.harness.messages()));
		}
		let prompt: string;
		try {
			prompt = (await request.text()).trim();
		} catch {
			// The body did not arrive whole, as when the caller went away.
			return Response.json({ error: 'Could not read the prompt' }, { status: 400 });
		}
		if (prompt === '') {
			return Response.json({ error: 'Prompt is empty' }, { status: 400 });
		}
		try {
			const { status, text } = await this.harness.prompt(prompt);
			return Response.json({ status, text });
		} catch (error) {
			// The agent could not answer, as when its model refuses the request: the
			// key is invalid, or the plan is out of budget. The cause is logged, as
			// it may name the provider; the caller gets an answer it can rely on.
			console.error('The agent did not answer over HTTP', error);
			return Response.json({ error: 'The agent did not answer' }, { status: 502 });
		}
	}

	/**
	 * A session keeps the model it started with. Point it at the default again
	 * when no provider lists that model, as after this Worker stopped calling
	 * the provider it names.
	 */
	async #followAvailableModels(): Promise<void> {
		// Each session is checked on its own, and none waits for another. What
		// comes of one is not the others': this is a correction on the side,
		// and a session that cannot be read, or whose model cannot be set, is
		// logged and left.
		await Promise.all(
			(await this.harness.sessions.list()).map(async ({ id }) => {
				try {
					const session = this.harness.session(id);
					const watch = await session.watch();
					let named: AgentState['model'] | undefined;
					try {
						named = (watch.value.docs['pi.agent'] as AgentState | undefined)?.model;
					} finally {
						// Ended whatever reading the session comes to, or it would notify
						// for as long as this object lives.
						await watch.stop();
					}
					if (named !== undefined && this.models.getModel(named.provider, named.modelId) === undefined) {
						await session.setModel(DEFAULT_MODEL);
					}
				} catch (error) {
					console.error(`Session ${id} was not pointed at an available model`, error);
				}
			}),
		);
	}
}

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url);
		// The sign-in routes answer without a session: they are how one is got and ended.
		if (isDiscordRoute(pathname)) return handleDiscordRoute(request, env);
		// Both hooks: one unchecked, and that kind of request reaches every agent unauthenticated.
		// The session's cookie comes with the request, a WebSocket upgrade as much as any other.
		const check = async (req: Request) =>
			(await admittedOn(req, env)) === null ? new Response('Unauthorized', { status: 401 }) : undefined;
		if (pathname === ROUTES.session) {
			// Who is signed in, and the model a new session runs on. The page
			// checks its session with it before any socket opens, and opens its
			// own session id; not to be stored, as it says who is signed in.
			const user = await admittedOn(request, env);
			if (user === null) return new Response('Unauthorized', { status: 401 });
			return Response.json(
				{ model: DEFAULT_MODEL_NAME, user: { id: user.id, name: user.name, avatarUrl: avatarUrl(user) } },
				{ headers: { 'Cache-Control': 'no-store' } },
			);
		}
		return (
			(await routeAgentRequest(request, env, { onBeforeConnect: check, onBeforeRequest: check })) ??
			new Response('Not found', { status: 404 })
		);
	},
} satisfies ExportedHandler<Env>;
