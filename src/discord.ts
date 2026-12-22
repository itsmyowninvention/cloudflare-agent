/**
 * Sign-in with Discord, for the members of one server: OAuth 2.0's
 * authorization code flow, with PKCE, for the `identify` scope, which is
 * Discord's name for who the user is, and `guilds.members.read`, which lets
 * the Worker ask whether that user is in a server.
 *
 * `/api/auth/discord` sends the browser to Discord with a `state` of this
 * Worker's own and a PKCE challenge, both kept in a short-lived cookie that
 * only the callback's path carries back. Discord returns the browser to
 * `/api/auth/discord/callback` with a code, which the Worker trades for an
 * access token, and the token for the user and for whether they are in the
 * `DISCORD_GUILD_ID` server. A member is signed in with a session cookie
 * (`session.ts`) and sent to the page; anyone else is sent back with the
 * reason. `/api/auth/logout` ends the session. What went wrong is said on
 * the sign-in page, through a `?auth_error=` the page reads and drops.
 *
 * Membership is checked when the session is signed, and not on every request:
 * how long someone who has since left the server stays signed in is the
 * lifetime of a session (`session.ts`).
 *
 * https://discord.com/developers/docs/topics/oauth2
 */
import { base64url, cookieValue, matchesSecret, sessionCookie, sessionEnded, signedInOn, type SignedIn } from './session';
import { ROUTES } from './routes';

// `DISCORD_ALLOWED_USER_IDS` is an optional secret: wrangler.jsonc does not
// require it, so `wrangler types` knows nothing of it. `Env` is the global the
// Worker's code reads, and `Cloudflare.Env` is what `cloudflare:workers`
// exports its `env` as.
declare global {
	interface Env {
		/** Of the server's members, the Discord user ids that may sign in, separated by commas; unset, any of them may. */
		DISCORD_ALLOWED_USER_IDS?: string;
	}
	namespace Cloudflare {
		interface Env {
			DISCORD_ALLOWED_USER_IDS?: string;
		}
	}
}

/** What the callback says through the page's URL when it signs no one in. */
export const DiscordFailure = {
	/** Discord answered the authorization request with an error. */
	refused: 'Discord did not sign you in. Try again.',
	/** No attempt of this Worker's came back, so the answer is not checked to be Discord's. */
	unchecked: 'The sign-in could not be checked. Start it again.',
	/** Discord would not trade the code, say who the user is, or say whether they are in the server. */
	failed: 'Discord did not answer. Try again.',
	/** The account is in no such server. */
	notMember: 'This agent is for members of its Discord server, and this account is not in the server: join it, then sign in again.',
	/** The account is a member, but not one of those named as allowed. */
	unlisted: 'This Discord account may not sign in here.',
	/** The Worker names no Discord server, so there is no one to be a member of. */
	unconfigured: 'Sign-in is not set up on the server. Try again later.',
} as const;

const AUTHORIZE_URL = 'https://discord.com/api/oauth2/authorize';
const TOKEN_URL = 'https://discord.com/api/v10/oauth2/token';
const USER_URL = 'https://discord.com/api/v10/users/@me';
/** What Discord names itself as, in the callback's `iss`. */
const ISSUER = 'https://discord.com';
/** What the sign-in asks to know: who the user is, and whether they are in a server. */
const SCOPES = 'identify guilds.members.read';
/** The cookie that keeps the attempt between the two routes. */
const ATTEMPT_COOKIE = 'discord-oauth';
/** How long the browser may take at Discord, in seconds. */
const ATTEMPT_SECONDS = 10 * 60;

const encoder = new TextEncoder();

/** Whether `pathname` is one of the sign-in routes, which answer without a session: they are how one is got and ended. */
export function isDiscordRoute(pathname: string): boolean {
	return pathname === ROUTES.signIn || pathname === ROUTES.callback || pathname === ROUTES.signOut;
}

/** Answer a request to one of the sign-in routes. */
export async function handleDiscordRoute(request: Request, env: Env): Promise<Response> {
	const { pathname } = new URL(request.url);
	if (pathname === ROUTES.signIn) return startSignIn(request, env);
	if (pathname === ROUTES.callback) return finishSignIn(request, env);
	return endSession(request);
}

/**
 * Who is signed in on `request` and may be: `signedInOn`, and among those
 * the `DISCORD_ALLOWED_USER_IDS` secret names, when it names any. Whether
 * they are in the server was settled when the session was signed.
 */
export async function admittedOn(request: Request, env: Env): Promise<SignedIn | null> {
	const user = await signedInOn(request, env);
	return user !== null && admitted(user, env) ? user : null;
}

/** Where Discord keeps `user`'s avatar: their own, or the one Discord picks for an account without. */
export function avatarUrl(user: SignedIn): string {
	if (user.avatar !== null) return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`;
	// The default avatars are six, one chosen by the top bits of the id.
	return `https://cdn.discordapp.com/embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
}

/** A Discord id, which is a snowflake: digits only. A binding that is missing is `undefined` at runtime, whatever the type says, and is no id. */
function isSnowflake(id: string | undefined): boolean {
	return /^\d+$/.test(id ?? '');
}

/**
 * Whether a secret is set to something: a binding that is missing is
 * `undefined` at runtime, whatever the type says.
 */
function isSet(secret: string | undefined): secret is string {
	return secret !== undefined && secret !== '';
}

/**
 * Whether `env` is set up to sign someone in: the application is named by
 * its id and its secret, the server by its id, and there is a secret to
 * sign the session with. Without them there is no one to let in, and no one
 * is: `required` in wrangler.jsonc asks that a secret be set, not that it
 * hold anything. Said in the log, for whoever set the secrets.
 */
function configured(env: Env): boolean {
	const set =
		isSnowflake(env.DISCORD_CLIENT_ID) &&
		isSet(env.DISCORD_CLIENT_SECRET) &&
		isSnowflake(env.DISCORD_GUILD_ID) &&
		isSet(env.SESSION_SECRET);
	if (!set) {
		console.error(
			'Sign-in is not set up: DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and DISCORD_GUILD_ID name the application and the server, and SESSION_SECRET signs the session',
		);
	}
	return set;
}

/**
 * Whether `user` is among those the `DISCORD_ALLOWED_USER_IDS` secret names,
 * when it names any: unset, every member may be signed in; set, only the
 * user ids it names, separated by commas or whitespace. Set to nothing but
 * those, it names no one, and no one is: a list left empty is no one being
 * meant, and is not read as everyone.
 */
function admitted(user: SignedIn, env: Env): boolean {
	return !isSet(env.DISCORD_ALLOWED_USER_IDS) || env.DISCORD_ALLOWED_USER_IDS.split(/[\s,]+/).includes(user.id);
}

/** The callback Discord sends the browser back to, from `origin`. */
function callbackUrl(origin: string): string {
	return `${origin}${ROUTES.callback}`;
}

/** The attempt's cookie, holding `value` for `maxAge` seconds: expired already when that is 0. */
function attemptCookie(value: string, maxAge: number): string {
	// Scoped to the sign-in's path, so that the browser brings it back to the
	// callback and to nothing else.
	return `${ATTEMPT_COOKIE}=${value}; Max-Age=${maxAge}; Path=${ROUTES.signIn}; HttpOnly; Secure; SameSite=Lax`;
}

/** `bytes` of randomness, as hex. */
function randomHex(bytes: number): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A response that sends the browser to `location`. Not to be stored: it may
 * carry a cookie that signs a session, and the URL it answers may carry a
 * code good once.
 */
function redirect(location: string): Response {
	return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

/** The page of `origin`, with `failure` for it to say when there is one. */
function pageUrl(origin: string, failure?: string): string {
	const page = new URL('/', origin);
	if (failure !== undefined) page.searchParams.set(ROUTES.errorQuery, failure);
	return page.href;
}

/** Send the browser to Discord, with an attempt of this Worker's own to come back to. */
async function startSignIn(request: Request, env: Env): Promise<Response> {
	if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
	const { origin } = new URL(request.url);
	if (!configured(env)) return redirect(pageUrl(origin, DiscordFailure.unconfigured));
	// The state ties Discord's answer to this attempt, and the verifier, whose
	// challenge goes along, ties the code to it too (RFC 7636).
	const state = randomHex(32);
	const verifier = randomHex(32);
	const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
	const authorize = new URL(AUTHORIZE_URL);
	authorize.search = new URLSearchParams({
		client_id: env.DISCORD_CLIENT_ID,
		redirect_uri: callbackUrl(origin),
		response_type: 'code',
		scope: SCOPES,
		state,
		code_challenge: challenge,
		code_challenge_method: 'S256',
	}).toString();
	const response = redirect(authorize.href);
	response.headers.append('Set-Cookie', attemptCookie(`${state}.${verifier}`, ATTEMPT_SECONDS));
	return response;
}

/**
 * Trade Discord's code for the user, and sign them in when they are in the
 * server. Anyone whose sign-in does not go through is sent back to the page
 * with the reason, and their attempt's cookie with them.
 */
async function finishSignIn(request: Request, env: Env): Promise<Response> {
	if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
	const url = new URL(request.url);
	const query = url.searchParams;

	/** Back to the page, the attempt over, with `failure` for the page to say when there is one. */
	const back = (failure?: string): Response => {
		const response = redirect(pageUrl(url.origin, failure));
		response.headers.append('Set-Cookie', attemptCookie('', 0));
		return response;
	};

	if (query.has('error')) return back(DiscordFailure.refused);
	// Discord names itself in `iss` when it answers: another issuer named there
	// is another server's answer, and so is one named twice. What the answer is
	// bound by is the attempt's state, checked next; with one server to ask, an
	// `iss` left out has nothing more to say.
	if (!query.getAll('iss').every((issuer) => issuer === ISSUER)) return back(DiscordFailure.unchecked);
	if (!configured(env)) return back(DiscordFailure.unconfigured);
	// The attempt this browser left with: its state, and the verifier of its challenge.
	const attempt = cookieValue(request, ATTEMPT_COOKIE) ?? '';
	const dot = attempt.indexOf('.');
	if (dot < 1) return back(DiscordFailure.unchecked);
	const started = attempt.slice(0, dot);
	const verifier = attempt.slice(dot + 1);
	const code = query.get('code');
	const state = query.get('state');
	if (code === null || code === '' || verifier === '' || state === null || !matchesSecret(state, started)) {
		return back(DiscordFailure.unchecked);
	}
	let user: SignedIn;
	let inGuild: boolean;
	try {
		const accessToken = await exchangeCode(code, verifier, callbackUrl(url.origin), env);
		// Who the user is, and whether they are in the server, asked of Discord together.
		[user, inGuild] = await Promise.all([discordUser(accessToken), isInGuild(accessToken, env.DISCORD_GUILD_ID)]);
	} catch (error) {
		// Logged, as it may name a status of Discord's; the browser gets an
		// answer it can rely on.
		console.error('Discord did not sign the user in', error);
		return back(DiscordFailure.failed);
	}
	if (!inGuild) return back(DiscordFailure.notMember);
	if (!admitted(user, env)) return back(DiscordFailure.unlisted);
	const response = redirect(pageUrl(url.origin));
	response.headers.append('Set-Cookie', attemptCookie('', 0));
	response.headers.append('Set-Cookie', await sessionCookie(env, user));
	return response;
}

/** Discord's access token for `code`, which is only traded once and only for the attempt's `verifier`. */
async function exchangeCode(code: string, verifier: string, redirectUri: string, env: Env): Promise<string> {
	// The token endpoint takes a form; a JSON body is refused.
	const response = await fetch(TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			redirect_uri: redirectUri,
			client_id: env.DISCORD_CLIENT_ID,
			client_secret: env.DISCORD_CLIENT_SECRET,
			code_verifier: verifier,
		}).toString(),
	});
	if (!response.ok) throw new Error(`The token endpoint answered ${response.status}`);
	const token = ((await response.json()) as { access_token?: unknown }).access_token;
	if (typeof token !== 'string' || token === '') throw new Error('The token endpoint named no access token');
	return token;
}

/** Who the bearer of `accessToken` is, as Discord says of them. */
async function discordUser(accessToken: string): Promise<SignedIn> {
	const response = await fetch(USER_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
	if (!response.ok) throw new Error(`The user endpoint answered ${response.status}`);
	const { id, username, global_name: globalName, avatar } = (await response.json()) as Record<string, unknown>;
	if (typeof id !== 'string' || !/^\d+$/.test(id) || !(avatar === null || typeof avatar === 'string')) {
		throw new Error('The user endpoint described no user');
	}
	// The display name is the global one; an account that has none goes by its
	// username, and one that names itself nowhere by its id.
	const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
	const name = text(globalName) ?? text(username) ?? id;
	return { id, name, avatar };
}

/**
 * Whether the bearer of `accessToken` is in `guildId`, as Discord says of
 * them: it answers with the member when they are, and 404 when they are not.
 * Anything else is not an answer to that, and is an error: a 403, for one,
 * is Discord refusing the request itself, which says nothing of the member.
 */
async function isInGuild(accessToken: string, guildId: string): Promise<boolean> {
	const response = await fetch(`https://discord.com/api/v10/users/@me/guilds/${guildId}/member`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (response.status === 404) return false;
	if (!response.ok) throw new Error(`The member endpoint answered ${response.status}`);
	return true;
}

/**
 * End the session, on the page's own word: the browser is told to drop its
 * cookie. A browser says with `Origin` where a request comes from, and a POST
 * from another site is not the user's, as one a page there submits as a form:
 * answered with the cookie, it would sign the user out from under them.
 */
function endSession(request: Request): Response {
	if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
	// A request that names no origin is not a browser's: a browser names the
	// origin of every POST it makes, and only a browser's could sign a user out.
	const origin = request.headers.get('Origin');
	if (origin !== null && origin !== new URL(request.url).origin) return new Response('Forbidden', { status: 403 });
	return new Response(null, { status: 204, headers: { 'Set-Cookie': sessionEnded(), 'Cache-Control': 'no-store' } });
}
