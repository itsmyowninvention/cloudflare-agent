/**
 * The HTTP paths the page and the Worker agree on: where the browser is sent
 * to sign in and where Discord sends it back, what ends a session, and what
 * the way back says its outcome through. In one place, as the page and the
 * Worker are type-checked as two programs: a path changed on one side alone
 * is a 404 at runtime, and nothing at compile time.
 */
export const ROUTES = {
	/** The Worker's endpoint that says who is signed in. */
	session: '/api/session',
	/** Where the browser goes to sign in with Discord. */
	signIn: '/api/auth/discord',
	/**
	 * Where Discord sends the browser back to, with a code. Under the sign-in's
	 * path, and to stay so: the sign-in keeps its attempt in a cookie scoped to
	 * that path, and the browser brings it here, and nowhere else.
	 */
	callback: '/api/auth/discord/callback',
	/** What ends the session, on a POST. */
	signOut: '/api/auth/logout',
	/** What the callback names through the page's URL when it signed no one in: the key of a sign-in failure (`sign-in.ts`), and not the sentence. */
	errorQuery: 'auth_error',
} as const;
