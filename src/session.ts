/**
 * The page's session, as a cookie the Worker signs: who signed in, until
 * when, and a signature over both, made with the `SESSION_SECRET` secret.
 * Nothing is stored behind it, so no request looks anything up, a session
 * ends when it says it does, and a changed secret ends every session at once.
 *
 * The cookie is HttpOnly, so the page cannot read it, and the browser sends
 * it on every same-origin request: the fetch of `/api/session` and the
 * WebSocket upgrade alike, which browsers cannot give headers of their own.
 */

/** Who signed in, as Discord says of them. */
export type SignedIn = {
	/** The Discord user id: a number, as a string. */
	readonly id: string;
	/** The display name. */
	readonly name: string;
	/** The avatar's hash, or null when the account has none of its own. */
	readonly avatar: string | null;
};

/** The session's cookie, by the name the browser keeps it under. */
const COOKIE = 'agent-session';
/**
 * How long a sign-in lasts, in seconds: a day. Whether someone is in the
 * server is checked when the session is signed and not after, so this is
 * also how long someone who has since left it stays signed in. A day, as
 * signing in again is a bounce through Discord when it already knows the
 * account, and no screen to approve.
 */
const LIFETIME_SECONDS = 24 * 60 * 60;
/** The cookie's attributes, whatever its value: over HTTPS only, to this
 * origin's every path, never with a request another site started, and never
 * for the page's scripts to read. */
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';

/** What the cookie carries: who (`sub`, as a JWT would say), and from when until when, in seconds since the epoch. */
type Claims = { readonly sub: string; readonly name: string; readonly avatar: string | null; readonly iat: number; readonly exp: number };

const encoder = new TextEncoder();

/** `bytes` as base64url: the URL-safe alphabet, without padding. */
export function base64url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** What `base64url` wrote, or null when `text` is not base64url. */
function fromBase64url(text: string): Uint8Array | null {
	try {
		const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
		return Uint8Array.from(binary, (character) => character.charCodeAt(0));
	} catch {
		return null;
	}
}

/** Whether `id` is a Discord id, which is a snowflake: digits only, and nothing less. */
export function isSnowflake(id: unknown): id is string {
	return typeof id === 'string' && /^\d+$/.test(id);
}

/**
 * Whether `presented` is `wanted`, in a comparison whose time depends on
 * nothing of `wanted` but its length: it is one pass over the wanted's bytes,
 * whatever was presented.
 */
export function matchesSecret(presented: string, wanted: string): boolean {
	const given = encoder.encode(presented);
	const expected = encoder.encode(wanted);
	const sameLength = given.byteLength === expected.byteLength;
	// Of another length, the wanted is compared with itself, so that a wrong
	// length takes no less time than a wrong byte.
	const equal = crypto.subtle.timingSafeEqual(sameLength ? given : expected, expected);
	return sameLength && equal;
}

/** The HMAC-SHA256 of `text` under `secret`, as base64url. */
export async function signatureOf(text: string, secret: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(text))));
}

/** The value the `Cookie` header gives `name`, or null when it gives it none. */
export function cookieValue(request: Request, name: string): string | null {
	for (const cookie of request.headers.get('Cookie')?.split(';') ?? []) {
		const [key, ...rest] = cookie.trim().split('=');
		if (key === name) return rest.join('=');
	}
	return null;
}

/**
 * The `Set-Cookie` header that signs `user` in from `now` (in ms since the
 * epoch), for the lifetime of a session.
 */
export async function sessionCookie(env: Env, user: SignedIn, now = Date.now()): Promise<string> {
	const iat = Math.floor(now / 1000);
	const claims: Claims = { sub: user.id, name: user.name, avatar: user.avatar, iat, exp: iat + LIFETIME_SECONDS };
	const payload = base64url(encoder.encode(JSON.stringify(claims)));
	return `${COOKIE}=${payload}.${await signatureOf(payload, env.SESSION_SECRET)}; Max-Age=${LIFETIME_SECONDS}; ${COOKIE_ATTRIBUTES}`;
}

/** The `Set-Cookie` header that ends the session: the same cookie, already expired. */
export function sessionEnded(): string {
	return `${COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;
}

/**
 * Who is signed in on `request`, or null when no one is: there is no
 * session cookie, it is not signed with `env`'s secret, or it has expired.
 * A secret that is empty, or not set at all, signs no one in: `required` in
 * wrangler.jsonc asks that it be set, not that it hold anything, and an
 * empty one is a secret anyone can sign with.
 */
export async function signedInOn(request: Request, env: Env): Promise<SignedIn | null> {
	// A binding that is missing is `undefined` at runtime, whatever the type
	// says, and there is nothing to trust a signature by.
	const secret = env.SESSION_SECRET;
	if (secret === undefined || secret === '') return null;
	const value = cookieValue(request, COOKIE) ?? '';
	const dot = value.indexOf('.');
	if (dot < 1) return null;
	const payload = value.slice(0, dot);
	if (!matchesSecret(value.slice(dot + 1), await signatureOf(payload, secret))) return null;
	const bytes = fromBase64url(payload);
	if (bytes === null) return null;
	let claims: unknown;
	try {
		claims = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
	if (typeof claims !== 'object' || claims === null) return null;
	// `iat` is written for the record, and read by no one: `exp` alone says
	// whether the session still stands.
	const { sub, name, avatar, exp } = claims as Record<string, unknown>;
	if (
		!isSnowflake(sub) ||
		typeof name !== 'string' ||
		!(avatar === null || typeof avatar === 'string') ||
		typeof exp !== 'number' ||
		!(exp > Date.now() / 1000)
	) {
		return null;
	}
	return { id: sub, name, avatar };
}
