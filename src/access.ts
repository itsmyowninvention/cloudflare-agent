/**
 * The page's access token: the Worker's `AGENT_TOKEN` secret. Every request to an
 * agent carries it, so the page keeps it in local storage and sends it in the
 * socket's URL (`?token=`), as browsers cannot set headers on a WebSocket upgrade.
 *
 * A `?token=` in the page's own URL is taken as the token, stored, and removed from
 * the address bar, so a link can hand it over without leaving it in history.
 */
import { readStorage, writeStorage } from './storage';

const TOKEN_KEY = 'agent-token';
const TOKEN_QUERY = 'token';
/** The Worker's endpoint that says whether it accepts a token. */
const SESSION_PATH = '/api/session';

/** Why the Worker could not say whether it takes the token, in a sentence for the page to show as it is. */
export class TokenCheckError extends Error {}

/**
 * The token to start with: the one in the URL, else the stored one. A
 * `?token=` in the URL is removed from the address bar whatever it holds: an
 * empty one is no token, so the stored one is used instead.
 */
export function initialToken(): string | null {
	const url = new URL(window.location.href);
	const fromUrl = url.searchParams.get(TOKEN_QUERY);
	if (fromUrl === null) return readStorage(TOKEN_KEY);
	url.searchParams.delete(TOKEN_QUERY);
	window.history.replaceState(null, '', url.href);
	if (fromUrl === '') return readStorage(TOKEN_KEY);
	// Kept for the next visit as far as storage takes it: this page has it either way.
	writeStorage(TOKEN_KEY, fromUrl);
	return fromUrl;
}

/** Keep `token` for the next visit. */
export function storeToken(token: string): void {
	writeStorage(TOKEN_KEY, token);
}

export function clearToken(): void {
	writeStorage(TOKEN_KEY, null);
}

/** The query the socket's URL carries. */
export function socketQuery(token: string): Record<string, string> {
	return { [TOKEN_QUERY]: token };
}

/**
 * Whether the Worker accepts `token`, asked the way a browser can: any agent
 * request without it is refused with 401 before it reaches an agent.
 *
 * Resolves with the model a new session runs on, as `provider/model`, or with
 * null when the Worker refuses the token. Rejects with a `TokenCheckError`,
 * whose message is for the page to show as it is, when the Worker cannot
 * say: it cannot be reached, it answers with another error, or its answer is
 * not the one this page expects.
 */
export async function verifyToken(token: string): Promise<string | null> {
	let response: Response;
	try {
		response = await fetch(SESSION_PATH, {
			headers: { Authorization: `Bearer ${token}` },
		});
	} catch {
		throw new TokenCheckError('Could not reach the server. Try again.');
	}
	if (response.status === 401) return null;
	if (!response.ok) throw new TokenCheckError(`The server answered ${response.status}.`);
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new TokenCheckError('The server answered with a malformed body.');
	}
	const model = typeof body === 'object' && body !== null ? (body as { model?: unknown }).model : undefined;
	if (typeof model !== 'string' || model === '') {
		throw new TokenCheckError('The server answered without naming a model.');
	}
	return model;
}
