/**
 * The page's access: a session the Worker signs when the browser signs in
 * with Discord, as a cookie the browser sends on its own. The page keeps
 * nothing: it asks the Worker who is signed in, sends the browser to Discord
 * to sign in, and asks the Worker to end the session. The paths it asks on
 * are the Worker's, from `routes.ts`.
 */
import { ROUTES } from './routes';
import { isSignInFailure, SIGN_IN_FAILURE } from './sign-in';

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
export const signInPath: string = ROUTES.signIn;

/**
 * Why the last sign-in did not go through, as the Worker said it through the
 * page's URL, or null when it said nothing that is the Worker's own to say:
 * the reason is named by its key, and a link anyone can write is not taken
 * for the Worker's word. Whatever was there is removed from the address bar,
 * so that a reload does not say it again.
 */
export function signInError(): string | null {
	const url = new URL(window.location.href);
	const said = url.searchParams.get(ROUTES.errorQuery);
	if (said === null) return null;
	url.searchParams.delete(ROUTES.errorQuery);
	window.history.replaceState(null, '', url.href);
	return isSignInFailure(said) ? SIGN_IN_FAILURE[said] : null;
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
		// Asked afresh every time, and with the page's own cookies: a cached
		// answer would say someone is signed in who is not. And not waited on
		// for long: a Worker that has not answered in ten seconds is not reached.
		response = await fetch(ROUTES.session, {
			cache: 'no-store',
			credentials: 'same-origin',
			signal: AbortSignal.timeout(10_000),
		});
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
	// An empty id names no account, and an empty avatar URL is one the browser
	// asks the page itself for.
	if (typeof id !== 'string' || id === '' || typeof name !== 'string' || typeof avatarUrl !== 'string' || avatarUrl === '') throw unnamed;
	return { model, user: { id, name, avatarUrl } };
}

/**
 * End the session: the Worker tells the browser to drop its cookie.
 * Rejects when the Worker cannot be reached or answers with an error. The
 * message is not for the page: who is signed in was not in question.
 */
export async function signOut(): Promise<void> {
	const response = await fetch(ROUTES.signOut, { method: 'POST' });
	if (!response.ok) throw new Error(`The server answered ${response.status}.`);
}
