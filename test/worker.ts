import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type Message,
	type TranscriptContext,
} from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createFauxCore } from '@earendil-works/pi-ai/providers/faux';
import { ConversationTranscript, createRegistry, Harness, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { num, obj } from '@earendil-works/pi-schema';
import { Workspace } from '@cloudflare/computer';
import { PiHarness, type PiOperationResult, type PiReceipt, type PiWhenBusy } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { WebSockets } from 'agents/websockets';
import { DurableObject } from 'cloudflare:workers';
import { PiSessionSockets } from '../src/sockets';
import { projectView } from '../src/view';
import { createWorkspaceTools } from '../src/workspace';

// The Worker's own agent, and the fetch handler in front of it, so that
// `env.Assistant` and the routing hooks are the ones that are deployed.
export { Assistant, default } from '../src/index';

const RELEASE_KEY = 'test:gate:release';
const GATE_RUNS_KEY = 'test:gate:runs';
/** How long a wait with no way out otherwise fails, so that a test hangs no longer than this. */
const DEADLINE_MS = 20_000;
/** How long the gate tool holds a prompt. Shorter than `DEADLINE_MS`, so that a gate never released says so before a watch of the run gives up. */
const GATE_DEADLINE_MS = 15_000;

function textOf(content: Message['content'] | undefined): string {
	if (content === undefined) return '';
	if (typeof content === 'string') return content;
	return content.map((part) => ('text' in part && typeof part.text === 'string' ? part.text : '')).join('');
}

/**
 * The faux model's script, derived from the transcript alone so it gives
 * the same answer after an eviction as before it:
 *
 * - `multiply N` calls `multiply`, `gate` calls `gate`, `gate-unsafe` calls
 *   `gate_unsafe`, `read PATH` calls the workspace's `read`; anything else
 *   is echoed back.
 * - After a tool result it answers `tool said: <result>`.
 */
function script(context: TranscriptContext): AssistantMessage {
	// pi places system-prompt changes positionally, so a system message can
	// follow the user's input.
	const last = context.messages.filter((m) => m.role !== 'system').at(-1);
	if (last?.role === 'toolResult') {
		return fauxAssistantMessage([fauxText(`${last.isError ? 'tool failed' : 'tool said'}: ${textOf(last.content)}`)]);
	}
	const prompt = last?.role === 'user' ? textOf(last.content) : '';
	const multiply = /^multiply (\d+)$/.exec(prompt);
	if (multiply) {
		return fauxAssistantMessage([fauxToolCall('multiply', { value: Number(multiply[1]) })], { stopReason: 'toolUse' });
	}
	const read = /^read (\S+)$/.exec(prompt);
	if (read) {
		return fauxAssistantMessage([fauxToolCall('read', { path: read[1] })], { stopReason: 'toolUse' });
	}
	if (prompt === 'gate' || prompt === 'gate-unsafe') {
		return fauxAssistantMessage([fauxToolCall(prompt === 'gate' ? 'gate' : 'gate_unsafe', {})], {
			stopReason: 'toolUse',
		});
	}
	return fauxAssistantMessage([fauxText(`echo: ${prompt}`)]);
}

/**
 * Real Durable Object fixture: the Worker's composition, with pi-ai's faux
 * provider in place of Workers AI and a few tools of its own.
 */
export class PiHarnessTestObject extends DurableObject<Env> {
	readonly #faux = createFauxCore({
		tokensPerSecond: 200,
		tokenSize: { min: 2, max: 4 },
	});
	// The Worker's models, over the faux provider, as the constructor sets up.
	readonly models = createModels();
	// The Worker's workspace, over the object's SQLite.
	readonly workspace = new Workspace({ storage: this.ctx.storage });
	readonly registry = createRegistry();
	/** While set, pi does not open, as when its storage keeps failing. */
	#failOpens = false;
	readonly harness = new PiHarness({
		harness: async ({ storage, context, onWake }) => {
			if (this.#failOpens) throw new Error('pi failed to open');
			this.registry.install(this.#testTools());
			this.registry.install({ name: 'workspace', tools: createWorkspaceTools(this.workspace) });
			return Harness.open(
				storage,
				{
					models: this.models,
					registry: this.registry,
					onWake,
					settings: {
						retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
						// Only `compact()` compacts, and it keeps little verbatim, so a
						// short transcript has something to summarize.
						compaction: { enabled: false, keepRecentTokens: 1 },
					},
					onReport: (report) => console.warn('pi report', report),
				},
				context,
			);
		},
		defaults: { model: this.#faux.getModel() },
	});
	readonly sockets = new PiSessionSockets(this.harness, this.registry, this.models, (tag) => this.ctx.getWebSockets(tag));
	readonly webSockets = new WebSockets(this.sockets.options());
	readonly lifecycle = Lifecycle.install(this).use(this.webSockets).use(this.harness);

	async onStart(): Promise<void> {
		await this.sockets.reattach();
	}

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const faux = this.#faux;
		const first = faux.models[0];
		if (first === undefined) throw new Error('The faux provider lists no model');
		// The faux provider, as `fauxProvider()` builds it, with a second model to
		// switch to, which the same script answers.
		this.models.setProvider(
			createProvider({
				id: faux.provider,
				auth: { apiKey: { name: 'Faux', resolve: async () => ({ auth: {} }) } },
				models: [...faux.models, { ...first, id: 'faux-slow', name: 'Faux, second' }],
				api: {
					stream: faux.stream,
					streamSimple: faux.streamSimple,
					fetchDeferred: faux.fetchDeferred,
					cancelDeferred: faux.cancelDeferred,
				},
			}),
		);
		this.#faux.setResponses(Array.from({ length: 200 }, () => script));
	}

	/** Prompt the root session; the result without its transcript. */
	async prompt(text: string): Promise<PiOperationResult> {
		const { messages: _messages, ...result } = await this.harness.prompt(text);
		return result;
	}

	submit(text: string, options: { whenBusy?: PiWhenBusy; session?: string; operationId?: string } = {}): Promise<PiReceipt> {
		return this.harness.submit(text, options);
	}

	wait(operationId: string, session?: string): Promise<PiOperationResult> {
		return this.harness.wait(operationId, session ? { session } : {});
	}

	/** Reset the root session's context, and the gate with it, so that a later prompt waits again. */
	async reset(): Promise<void> {
		await this.harness.session().reset();
		await this.ctx.storage.delete([RELEASE_KEY, GATE_RUNS_KEY]);
	}

	/** Write a file into the workspace, as a test's setup. */
	async writeWorkspaceFile(path: string, text: string): Promise<void> {
		await this.workspace.fs.mkdir('/workspace', { recursive: true });
		await this.workspace.fs.writeFile(path, text);
	}

	/** Resolve once the gate tool has started `runs` times. */
	async gateStarted(runs: number): Promise<number> {
		for (let i = 0; i < 200; i++) {
			const count = (await this.ctx.storage.get<number>(GATE_RUNS_KEY)) ?? 0;
			if (count >= runs) return count;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error('The gate tool never started');
	}

	async release(): Promise<void> {
		await this.ctx.storage.put(RELEASE_KEY, true);
	}

	/**
	 * Watch the root session through one run: the view projected from its last
	 * value. Fails, rather than hangs, when no run ends within `DEADLINE_MS`.
	 */
	async watch(): Promise<string> {
		const watch = await this.harness.session().watch();
		const transcript = this.#transcript();
		let sawRun = false;
		let view = projectView(transcript.merge(watch.value));
		// Cleared however the wait comes out, or it holds the object up for nothing.
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				watch.start(async (call) => {
					if (call.kind !== 'value') return;
					try {
						view = projectView(transcript.merge(call.value));
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)));
						return;
					}
					if (view.running) sawRun = true;
					if (sawRun && !view.running) resolve();
				});
				timer = setTimeout(() => reject(new Error('The run did not end in time')), DEADLINE_MS);
			});
		} finally {
			clearTimeout(timer);
			// Ended however the wait came out, or it would notify for the
			// object's lifetime. Its failing to end must not hide what ended
			// the wait.
			await watch.stop().catch(() => {});
		}
		// JSON, so the RPC type stays shallow for the test's type checker.
		return JSON.stringify(view);
	}

	/** The view projected from a new watch, as a client joining now sees it. */
	async snapshotView(): Promise<string> {
		const watch = await this.harness.session().watch();
		await watch.stop();
		return JSON.stringify(projectView(this.#transcript().merge(watch.value)));
	}

	/**
	 * Append `count` user-message entries to the root session, `perCommit` to
	 * a commit, with the texts `${prefix} 1` to `${prefix} ${count}`.
	 */
	async appendNotes(prefix: string, count: number, perCommit = count): Promise<void> {
		const root = await this.#root();
		for (let start = 1; start <= count; start += perCommit) {
			const end = Math.min(start + perCommit - 1, count);
			await root.commit(async (tx) => {
				for (let n = start; n <= end; n++) {
					await tx.appendEntry(root.id, {
						kind: 'test.note',
						model: [{ role: 'user', content: `${prefix} ${n}`, timestamp: Date.now() }],
					});
				}
			}, BG);
		}
	}

	/**
	 * Close pi, as a storage error does. The harness opens it again on the
	 * next call, and every watch of the closed pi has ended.
	 */
	async closePi(): Promise<void> {
		await (await this.harness.pi()).close(BG);
	}

	/** Make pi fail to open, or open again. */
	failOpens(fail: boolean): void {
		this.#failOpens = fail;
	}

	/** Compact the root session and wait for the summary to be placed. */
	async compact(): Promise<void> {
		const pi = await this.harness.pi();
		const root = await this.#root();
		const task = await root.compact(undefined, BG);
		const { state } = await pi.waitForTask(task, BG);
		if (state.status !== 'terminal' || state.outcome.status !== 'completed') {
			throw new Error(`Compaction did not complete: ${JSON.stringify(state)}`);
		}
		const { submissionId } = state.outcome.result;
		if (submissionId === undefined) throw new Error('Nothing was compacted');
		const submission = await pi.submission(submissionId, BG);
		if (submission === undefined) throw new Error(`The compaction's submission ${submissionId} is gone`);
		await submission.wait(BG);
	}

	/**
	 * pi's root conversation. `harness.root()` creates it with the harness's
	 * defaults if nothing has used it yet; pi's own `root()` would create it
	 * without them.
	 */
	async #root() {
		await this.harness.root();
		return (await this.harness.pi()).root(BG);
	}

	#transcript(): ConversationTranscript {
		const session = this.harness.session();
		return new ConversationTranscript((query, limit) => session.entries(query, limit));
	}

	/** The fixture's tools and preamble, as one pi extension. */
	#testTools(): Extension {
		const storage = this.ctx.storage;
		const gate = (name: string, replay: 'safe' | 'unsafe'): ToolRegistration<typeof NoParameters> => ({
			name,
			description: 'Wait until the test releases it.',
			parameters: NoParameters,
			replay,
			async execute(_args, api, context) {
				const runs = ((await storage.get<number>(GATE_RUNS_KEY)) ?? 0) + 1;
				await storage.put(GATE_RUNS_KEY, runs);
				api.output(`run ${runs}\n`);
				const deadline = Date.now() + GATE_DEADLINE_MS;
				while (!(await storage.get<boolean>(RELEASE_KEY))) {
					context.abortSignal?.throwIfAborted();
					// A test that never releases the gate fails here, not by hanging.
					if (Date.now() > deadline) throw new Error('The gate was never released');
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				return { output: [{ type: 'text', text: `released after ${runs} runs` }] };
			},
		});
		return {
			name: 'test-tools',
			sections: [{ key: 'preamble', render: () => 'Use the supplied test tools.', tag: false }],
			tools: [multiplyTool(), gate('gate', 'safe'), gate('gate_unsafe', 'unsafe')],
		};
	}
}

const NoParameters = obj({});
const MultiplyParameters = obj({ value: num() });

/** Multiplies by three. */
function multiplyTool(): ToolRegistration<typeof MultiplyParameters> {
	return {
		name: 'multiply',
		description: 'Multiply by three.',
		parameters: MultiplyParameters,
		replay: 'safe',
		async execute({ value }) {
			return {
				output: [{ type: 'text', text: String(value * 3) }],
				details: { result: value * 3 },
			};
		},
	};
}
