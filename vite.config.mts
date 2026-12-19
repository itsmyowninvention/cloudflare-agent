import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import agents from 'agents/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** The Vite environment the Cloudflare plugin builds the Worker in. */
const WORKER_ENVIRONMENT = 'worker';

export default defineConfig({
	// The Cloudflare plugin goes last, as Cloudflare's own examples put it: it
	// builds the Worker from wrangler.jsonc and serves it behind the page in
	// one dev server.
	plugins: [agents(), react(), tailwindcss(), cloudflare({ viteEnvironment: { name: WORKER_ENVIRONMENT } })],
	environments: {
		// Source maps for the Worker, which wrangler.jsonc uploads.
		[WORKER_ENVIRONMENT]: { build: { sourcemap: true } },
	},
	resolve: {
		// One copy of each of these serves the page, the Worker, and their types.
		dedupe: [
			'react',
			'react-dom',
			'@earendil-works/chord',
			'@earendil-works/pi-ai',
			'@earendil-works/pi-durable',
			'@earendil-works/pi-telemetry',
		],
	},
});
