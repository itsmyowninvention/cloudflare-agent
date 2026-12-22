/**
 * The page's access: a session the Worker signs when the browser signs in
 * with Discord, as a cookie the browser sends on its own. The page keeps
 * nothing: it asks the Worker who is signed in, sends the browser to Discord
 * to sign in, and asks the Worker to end the session.
 */

/** The Worker's endpoint that says who is signed in, and the model a new session runs on. */
const SESSION_PATH = '/api/session';
/** Where the browser goes to sign in with Discord. */
const SIGN_IN_PATH = '/api/auth/discord';
/** What ends the session. */
const SIGN_OUT_PATH = '/api/auth/logout';
/** What the sign-in's callback says through the page's URL when it signed no one in. */
const ERROR_QUERY = 'auth_error';

/** Why the Worker could not say who is signed in, in a sentence for the page to show as it is. */
export class SessionCheckError extends Error {}

/** Who is signed in, as the page shows them. */
export type User = {
	readonly id: string;
	readonly name: string;
	/** Where Discord keeps the avatar: a default one when the account has none of its own. */
	readonly avatarUrl: string;
};

export type Session = {
	/** The model a new session runs on, as `provider/model`. */
	readonly model: string;
	readonly user: User;
};

/** Where the browser goes to sign in with Discord. */
export const signInPath = SIGN_IN_PATH;

/**
 * Why the last sign-in did not go through, as the Worker said through the
 * page's URL, or null when it said nothing. Whatever was there is removed
 * from the address bar, so that a reload does not say it again.
 */
export function signInError(): string | null {
	const url = new URL(window.location.href);
	const said = url.searchParams.get(ERROR_QUERY);
	if (said === null) return null;
	url.searchParams.delete(ERROR_QUERY);
	window.history.replaceState(null, '', url.href);
	return said;
}

/**
 * Who is signed in and the model a new session runs on, asked the way a
 * browser can: any agent request without a session is refused with 401
 * before it reaches an agent.
 *
 * Resolves with null when no one is signed in. Rejects with a
 * `SessionCheckError`, whose message is for the page to show as it is, when
 * the Worker cannot say: it cannot be reached, it answers with another
 * error, or its answer is not the one this page expects.
 */
export async function checkSession(): Promise<Session | null> {
	let response: Response;
	try {
		response = await fetch(SESSION_PATH);
	} catch {
		throw new SessionCheckError('Could not reach the server. Try again.');
	}
	if (response.status === 401) return null;
	if (!response.ok) throw new SessionCheckError(`The server answered ${response.status}.`);
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new SessionCheckError('The server answered with a malformed body.');
	}
	const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
	const { model, user } = record;
	if (typeof model !== 'string' || model === '') {
		throw new SessionCheckError('The server answered without naming a model.');
	}
	const unnamed = new SessionCheckError('The server answered without saying who is signed in.');
	if (typeof user !== 'object' || user === null) throw unnamed;
	const { id, name, avatarUrl } = user as Record<string, unknown>;
	if (typeof id !== 'string' || typeof name !== 'string' || typeof avatarUrl !== 'string') throw unnamed;
	return { model, user: { id, name, avatarUrl } };
}

/**
 * End the session: the Worker tells the browser to drop its cookie.
 * Rejects when the Worker cannot be reached or answers with an error.
 */
export async function signOut(): Promise<void> {
	const response = await fetch(SIGN_OUT_PATH, { method: 'POST' });
	if (!response.ok) throw new SessionCheckError(`The server answered ${response.status}.`);
}
