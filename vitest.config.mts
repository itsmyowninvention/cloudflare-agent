import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			// The Worker under test is test/worker.ts: the deployed Worker, and
			// beside it a fixture that runs the same composition on a faux model.
			wrangler: { configPath: './test/wrangler.jsonc' },
		}),
	],
	// Each test file runs against Durable Objects, whose cold starts take
	// longer than the default 5 seconds. The files run one at a time: started
	// together, some of their Workers runtimes do not shut down cleanly, and
	// waiting for their timeout takes longer than running in turn.
	test: { testTimeout: 30_000, hookTimeout: 30_000, fileParallelism: false },
});
