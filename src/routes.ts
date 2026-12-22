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
	/** Where Discord sends the browser back to, with a code. */
	callback: '/api/auth/discord/callback',
	/** What ends the session, on a POST. */
	signOut: '/api/auth/logout',
	/** What the callback says through the page's URL when it signed no one in. */
	errorQuery: 'auth_error',
} as const;
