import type { Workspace } from '@cloudflare/computer';
import { createPiTools, type CreatePiToolsOptions } from '@cloudflare/computer/tools/pi-ai';
import type { ToolRegistration } from '@earendil-works/pi-durable';

/**
 * Tools that can run again after an eviction cut them off. Reads and
 * searches have no effect, `write` replaces the whole file, and `delete`
 * succeeds on a missing path. `edit` would fail to find text it already
 * replaced, so pi hands the model an interrupted result for it instead.
 */
const REPLAY_SAFE = new Set(['read', 'ls', 'find', 'grep', 'write', 'delete']);

/**
 * The Workspace tools from `@cloudflare/computer/tools/pi-ai`, as
 * pi-durable `ToolRegistration`s.
 *
 * `createPiTools` returns pi-ai declarations and one `execute` that runs a
 * call, for a hand-written agent loop. pi-durable runs the loop itself and
 * wants each tool to carry its own `execute`, so this pairs them up by
 * name. `execute` validates the arguments against the tool's schema and
 * reports failures as `isError` results rather than throwing.
 */
export function createWorkspaceTools(
	workspace: Workspace,
	options: Omit<CreatePiToolsOptions, 'workspace' | 'exec' | 'shell'> = {},
): ToolRegistration[] {
	const { tools, execute } = createPiTools({ ...options, workspace });

	return tools.map((tool): ToolRegistration => ({
		name: tool.name,
		description: tool.description,
		// Plain JSON Schema: pi validates it with pi-schema, but
		// computer's schema type is untyped, so `args` is too.
		parameters: tool.parameters,
		...(tool.constrainedSampling ? { constrainedSampling: tool.constrainedSampling } : {}),
		replay: REPLAY_SAFE.has(tool.name) ? 'safe' : 'unsafe',
		async execute(args, api, context) {
			const { content, isError } = await execute(
				{ id: api.callId, name: tool.name, arguments: args },
				{ abortSignal: context.abortSignal },
			);
			return { output: content, isError };
		},
	}));
}
