import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import agents from 'agents/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
	// The Cloudflare plugin goes after the framework plugin: it builds the Worker
	// from wrangler.jsonc and serves it behind the page in one dev server.
	plugins: [agents(), react(), cloudflare({ viteEnvironment: { name: 'worker' } }), tailwindcss()],
	environments: {
		// Source maps for the Worker, which wrangler.jsonc uploads.
		worker: { build: { sourcemap: true } },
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
