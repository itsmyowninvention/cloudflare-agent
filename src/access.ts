/**
 * The page's access token: the Worker's `AGENT_TOKEN` secret. Every request to an
 * agent carries it, so the page keeps it in local storage and sends it in the
 * socket's URL (`?token=`), as browsers cannot set headers on a WebSocket upgrade.
 *
 * A `?token=` in the page's own URL is taken as the token, stored, and removed from
 * the address bar, so a link can hand it over without leaving it in history.
 */

const TOKEN_KEY = 'agent-token';
const TOKEN_QUERY = 'token';

/** The token to start with: the one in the URL, else the stored one. */
export function initialToken(): string | null {
	const url = new URL(window.location.href);
	const fromUrl = url.searchParams.get(TOKEN_QUERY);
	if (fromUrl) {
		localStorage.setItem(TOKEN_KEY, fromUrl);
		url.searchParams.delete(TOKEN_QUERY);
		window.history.replaceState(null, '', url.href);
		return fromUrl;
	}
	return localStorage.getItem(TOKEN_KEY);
}

export function storeToken(token: string): void {
	localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
	localStorage.removeItem(TOKEN_KEY);
}

/** The query the socket's URL carries. */
export function socketQuery(token: string): Record<string, string> {
	return { [TOKEN_QUERY]: token };
}

/**
 * Whether the Worker accepts `token`, asked the way a browser can: any agent
 * request without it is refused with 401 before it reaches an agent.
 */
export async function verifyToken(token: string): Promise<boolean> {
	const response = await fetch('/api/session', {
		headers: { Authorization: `Bearer ${token}` },
	});
	return response.ok;
}
