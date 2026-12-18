import type { PiHarnessTestObject } from './worker';

// `Env` is the global the Worker's classes see; `Cloudflare.Env` is what
// `cloudflare:workers` exports its `env` as, which the tests read.
declare global {
	interface Env {
		PI_HARNESS_TEST: DurableObjectNamespace<PiHarnessTestObject>;
	}
	namespace Cloudflare {
		interface Env {
			PI_HARNESS_TEST: DurableObjectNamespace<PiHarnessTestObject>;
		}
	}
}

export {};
