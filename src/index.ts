import { DurableObject } from 'cloudflare:workers';
import { Workspace } from '@cloudflare/computer';
import { createPiTools } from '@cloudflare/computer/tools/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { createAI } from 'agents/models/pi-ai';
import { routeAgentRequest } from 'agents/routing';
import { WebSockets } from 'agents/websockets';

/**
 * The Workers AI model a new agent starts with. GLM-4.7-Flash runs on the Workers
 * Free plan; larger models such as `@cf/zai-org/glm-5.3` need the Workers Paid plan.
 * Other ids: https://developers.cloudflare.com/ai/models/
 */
const DEFAULT_MODEL = '@cf/zai-org/glm-4.7-flash';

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
	// Workers AI models, through the AI binding
	readonly ai = createAI({ binding: this.env.AI });
	// Pi's tools and prompt sections. Create one per object.
	readonly registry = createRegistry();

	// Tools: a durable filesystem in the object's SQLite database
	readonly workspace = new Workspace({ storage: this.ctx.storage });

	// Harness: the Pi agent loop, with the workspace as its tools
	readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) => {
			const { tools, execute } = createPiTools({ workspace: this.workspace });
			this.registry.install({
				name: 'workspace',
				tools: tools.map((tool) => ({
					...tool,
					async execute(args, api, ctx) {
						const { content, isError } = await execute(
							{ id: api.callId, name: tool.name, arguments: args },
							{ abortSignal: ctx.abortSignal },
						);
						return { output: content, isError };
					},
				})),
			});
			const models = createModels();
			models.setProvider(this.ai.provider);
			return Harness.open(storage, instrument({ models, registry: this.registry }), context);
		},
		defaults: { model: this.ai(DEFAULT_MODEL) },
		// Pi's runs, model requests, and tool calls as spans in the Agents view
		tracing: { exporter: this.env.OTLP },
	});

	// Capability: clients send prompts and get replies over WebSockets
	readonly webSockets = new WebSockets({
		handlers: {
			onMessage: async (connection, message) => {
				const { text } = await this.harness.prompt(String(message));
				connection.send(text ?? '');
			},
		},
	});

	// Runtime: the Lifecycle starts the harness and the capabilities, and
	// handles the object's fetch, alarm, and WebSocket events
	readonly lifecycle = Lifecycle.install(this).use(this.harness).use(this.webSockets);

	// A POST sends a prompt and waits for the answer. A DELETE starts a new context, so
	// the model no longer sees the earlier entries. Anything else returns the transcript.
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
}

export default {
	async fetch(request, env): Promise<Response> {
		// Both hooks: one unchecked, and that kind of request reaches every agent unauthenticated.
		const check = (req: Request) => checkAgentToken(req, env.AGENT_TOKEN);
		return (
			(await routeAgentRequest(request, env, { onBeforeConnect: check, onBeforeRequest: check })) ??
			new Response('Not found', { status: 404 })
		);
	},
} satisfies ExportedHandler<Env>;
