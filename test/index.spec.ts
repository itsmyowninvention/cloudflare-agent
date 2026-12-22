import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { DEFAULT_MODEL_NAME } from '../src/config';
import handler from '../src/index';
import { ROUTES } from '../src/routes';
import { sessionCookie, signatureOf, signedInOn, type SignedIn } from '../src/session';
import { isSignInFailure, SIGN_IN_FAILURE } from '../src/sign-in';

// For now, you'll need to do something like this to get a correctly-typed
// `Request` to pass to `worker.fetch()`.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

// The entry's fetch handler, with the signature the runtime calls it with.
const fetchHandler = (handler as ExportedHandler<Env>).fetch;
if (fetchHandler === undefined) throw new Error('The Worker exports no fetch handler');

const ORIGIN = 'https://example.com';
const AGENT_URL = `${ORIGIN}/agents/assistant/demo`;
const SESSION_URL = `${ORIGIN}${ROUTES.session}`;

/** The Discord application the sign-in goes through, and the server whose members may sign in: both ids are snowflakes, digits only, as they are in truth. */
const APP = '1234567890123456789';
const GUILD = '1134557553011998840';
const MEMBER_URL = `https://discord.com/api/v10/users/@me/guilds/${GUILD}/member`;

/** The secrets a sign-in needs, as a deployed Worker has them. */
const SECRETS = {
	DISCORD_CLIENT_ID: APP,
	DISCORD_CLIENT_SECRET: 'client-secret',
	DISCORD_GUILD_ID: GUILD,
	SESSION_SECRET: 'session-secret',
};
/** The environment a request is answered in, with its secrets. */
const testEnv = (extra: Partial<Env> = {}): Env => ({ ...env, ...SECRETS, ...extra });

const USER: SignedIn = { id: '268473310986240001', name: 'Discord', avatar: null };

/** The `Cookie` header of a browser signed in as `user` from `now` (in ms since the epoch). */
const signedInAs = async (user: Partial<SignedIn> = {}, now = Date.now()): Promise<string> => {
	return (await sessionCookie(testEnv(), { ...USER, ...user }, now)).split(';')[0];
};

/** The text of a sign-in response's `Location`, as the URL it names. */
function locationOf(response: Response): URL {
	return new URL(response.headers.get('Location') ?? '');
}

/** The PKCE challenge of `verifier`, as S256 makes it. */
async function challengeOf(verifier: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
	let binary = '';
	for (const byte of digest) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Start a sign-in as the browser would, and come back with what it leaves
 * with: the state and the PKCE challenge it sends Discord, and the cookie it
 * keeps for the callback.
 */
const startSignIn = async (): Promise<{ state: string; challenge: string; cookie: string }> => {
	const response = await fetchHandler(new IncomingRequest(`${ORIGIN}${ROUTES.signIn}`), testEnv(), createExecutionContext());
	const authorize = locationOf(response);
	const setCookie = response.headers.get('Set-Cookie') ?? '';
	return {
		state: authorize.searchParams.get('state') ?? '',
		challenge: authorize.searchParams.get('code_challenge') ?? '',
		cookie: setCookie.split(';')[0],
	};
};

/** Discord's callback for `state`, carrying `code`. */
function callbackWith(code: string, state: string): string {
	const callback = new URL(`${ORIGIN}${ROUTES.callback}`);
	callback.searchParams.set('code', code);
	callback.searchParams.set('state', state);
	callback.searchParams.set('iss', 'https://discord.com');
	return callback.href;
}

/**
 * Discord's three endpoints, answered without Discord: each call is kept in
 * `calls`, and answered as `token`, `user` and `member` say, or with a token
 * that names the user `USER`, who is in the server.
 */
function mockDiscord(answer: { token?: () => Response; user?: () => Response; member?: () => Response } = {}) {
	const calls: { url: string; method: string; headers: Headers; body: URLSearchParams | null }[] = [];
	const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = String(input);
		calls.push({
			url,
			method: init?.method ?? 'GET',
			headers: new Headers(init?.headers),
			body: typeof init?.body === 'string' ? new URLSearchParams(init.body) : null,
		});
		if (url === 'https://discord.com/api/v10/oauth2/token') {
			return answer.token?.() ?? Response.json({ access_token: 'an-access-token', token_type: 'Bearer', scope: 'identify' });
		}
		if (url === 'https://discord.com/api/v10/users/@me') {
			return answer.user?.() ?? Response.json({ id: USER.id, username: 'discord', global_name: USER.name, avatar: null });
		}
		if (url === MEMBER_URL) {
			return answer.member?.() ?? Response.json({ roles: [], pending: false });
		}
		throw new Error(`No Discord endpoint at ${url}`);
	});
	return { calls, spy };
}

/** The `Set-Cookie` headers of `response` that sign a session in, if any. */
function sessionCookies(response: Response): string[] {
	return response.headers.getSetCookie().filter((value) => value.startsWith('agent-session='));
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('Pi agent worker', () => {
	it('answers 404 outside the agent routes', async () => {
		const request = new IncomingRequest(`${ORIGIN}/`);
		// Create an empty context to pass to `worker.fetch()`.
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, testEnv(), ctx);
		// Wait for all `Promise`s passed to `ctx.waitUntil()` to settle before running test assertions
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(404);
	});

	it('refuses an agent request that carries no session', async () => {
		const request = new IncomingRequest(AGENT_URL);
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, testEnv(), ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(401);
	});

	it('refuses what the token scheme took: a Bearer token, and a token in the query', async () => {
		for (const request of [
			new IncomingRequest(AGENT_URL, { headers: { Authorization: 'Bearer anything' } }),
			new IncomingRequest(`${AGENT_URL}?token=anything`),
			new IncomingRequest(`${AGENT_URL}?token=`),
		]) {
			const ctx = createExecutionContext();
			expect((await fetchHandler(request, testEnv(), ctx)).status).toBe(401);
			await waitOnExecutionContext(ctx);
		}
	});

	it('refuses a session cookie that was changed, that another secret signed, or that names nothing', async () => {
		const value = (await sessionCookie(testEnv(), USER)).split(';')[0].slice('agent-session='.length);
		const [payload, signature] = value.split('.');
		const forged = [
			// The claims, changed after the signature was made over them.
			`agent-session=${payload.slice(0, -2)}AA.${signature}`,
			// A signature that is not the secret's.
			`agent-session=${payload}.${signature.slice(0, -2)}AA`,
			// A session another secret signed.
			(await sessionCookie(testEnv({ SESSION_SECRET: 'another-secret' }), USER)).split(';')[0],
			// Not a session at all.
			'agent-session=',
			'agent-session=abc',
			'agent-session=abc.def',
		];
		for (const cookie of forged) {
			const request = new IncomingRequest(AGENT_URL, { headers: { Cookie: cookie } });
			const ctx = createExecutionContext();
			expect((await fetchHandler(request, testEnv(), ctx)).status).toBe(401);
			await waitOnExecutionContext(ctx);
		}
	});

	it('refuses a session that expired, from its cookie alone', async () => {
		// A day is the lifetime; this one was signed two days ago.
		const cookie = await signedInAs({}, Date.now() - 2 * 24 * 60 * 60 * 1000);
		const request = new IncomingRequest(AGENT_URL, { headers: { Cookie: cookie } });
		const ctx = createExecutionContext();
		expect((await fetchHandler(request, testEnv(), ctx)).status).toBe(401);
		await waitOnExecutionContext(ctx);
	});

	it('refuses every request when the secret is set to nothing, or not set at all', async () => {
		// `required` in wrangler.jsonc asks that the secret be set, not that it
		// hold anything. One set to nothing must not let anyone in: not a bare
		// request, and not a session another secret signed either, as the
		// Worker has no secret to trust a signature by. Nor may a binding that
		// is missing altogether, whatever the type says: that is the same 401,
		// and not the error an unset key would make. A session signed with the
		// word "undefined" for a secret is not let in by it either.
		const signedElsewhere = await signedInAs();
		const signedUndefined = (await sessionCookie(testEnv({ SESSION_SECRET: 'undefined' }), USER)).split(';')[0];
		const unset = { ...testEnv(), SESSION_SECRET: undefined } as unknown as Env;
		for (const bare of [testEnv({ SESSION_SECRET: '' }), unset]) {
			const requests = [
				new IncomingRequest(AGENT_URL),
				new IncomingRequest(AGENT_URL, { headers: { Cookie: signedElsewhere } }),
				new IncomingRequest(SESSION_URL, { headers: { Cookie: signedUndefined } }),
			];
			for (const request of requests) {
				expect((await fetchHandler(request, bare, createExecutionContext())).status).toBe(401);
			}
		}
	});

	it('refuses /api/session without a session, and names the user and the model with one', async () => {
		const refused = await fetchHandler(new IncomingRequest(SESSION_URL), testEnv(), createExecutionContext());
		expect(refused.status).toBe(401);

		const request = new IncomingRequest(SESSION_URL, {
			headers: { Cookie: await signedInAs({ avatar: 'f749bb0cbeeb26ef21eca719337d20f1' }) },
		});
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, testEnv(), ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		// Who is signed in is said once, and kept by no one: not by a cache.
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({
			model: DEFAULT_MODEL_NAME,
			user: {
				id: USER.id,
				name: USER.name,
				avatarUrl: `https://cdn.discordapp.com/avatars/${USER.id}/f749bb0cbeeb26ef21eca719337d20f1.png`,
			},
		});
	});

	it('gives an account without an avatar one of the avatars Discord picks', async () => {
		const request = new IncomingRequest(SESSION_URL, { headers: { Cookie: await signedInAs() } });
		const response = await fetchHandler(request, testEnv(), createExecutionContext());
		const { user } = (await response.json()) as { user: { avatarUrl: string } };
		expect(user.avatarUrl).toMatch(/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/\d\.png$/);
	});

	it('forwards an agent request from a signed-in browser', async () => {
		const request = new IncomingRequest(AGENT_URL, { headers: { Cookie: await signedInAs() } });
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, testEnv(), ctx);
		await waitOnExecutionContext(ctx);
		// A new agent has an empty transcript.
		expect(await response.json()).toEqual([]);
	});

	it('resets the agent on DELETE', async () => {
		const request = new IncomingRequest(AGENT_URL, {
			method: 'DELETE',
			headers: { Cookie: await signedInAs() },
		});
		const ctx = createExecutionContext();
		const response = await fetchHandler(request, testEnv(), ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(204);
	});

	it('keeps out an account the list of those who may does not name, session or not', async () => {
		// The list is read on every request: a session signed before the account
		// was taken off it is refused as well.
		const cookie = await signedInAs();
		const request = new IncomingRequest(AGENT_URL, { headers: { Cookie: cookie } });
		// Not named by the list, whether it names others or, set to nothing but
		// separators, no one: it is set, and so a list, though one left empty.
		for (const listed of ['123, 456', ',', ' ', ' , \n']) {
			expect((await fetchHandler(request, testEnv({ DISCORD_ALLOWED_USER_IDS: listed }), createExecutionContext())).status).toBe(401);
		}
		// Unset, or left empty as the example file ships it: every member may.
		for (const nobody of [undefined, '']) {
			expect((await fetchHandler(request, testEnv({ DISCORD_ALLOWED_USER_IDS: nobody }), createExecutionContext())).status).toBe(200);
		}
		// Whitespace around an id is not part of it.
		const allowed = testEnv({ DISCORD_ALLOWED_USER_IDS: `123, ${USER.id}\n456` });
		const ctx = createExecutionContext();
		expect((await fetchHandler(new IncomingRequest(AGENT_URL, { headers: { Cookie: cookie } }), allowed, ctx)).status).toBe(200);
		await waitOnExecutionContext(ctx);
	});
});

describe('Sign-in with Discord', () => {
	it('sends the browser to Discord, with a state and a challenge of its own', async () => {
		const response = await fetchHandler(new IncomingRequest(`${ORIGIN}${ROUTES.signIn}`), testEnv(), createExecutionContext());
		expect(response.status).toBe(302);
		const authorize = locationOf(response);
		expect(`${authorize.origin}${authorize.pathname}`).toBe('https://discord.com/api/oauth2/authorize');
		expect(authorize.searchParams.get('client_id')).toBe(SECRETS.DISCORD_CLIENT_ID);
		expect(authorize.searchParams.get('redirect_uri')).toBe(`${ORIGIN}${ROUTES.callback}`);
		expect(authorize.searchParams.get('response_type')).toBe('code');
		// Who the user is, and whether they are in a server: no more is asked.
		expect(authorize.searchParams.get('scope')).toBe('identify guilds.members.read');
		expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
		expect(authorize.searchParams.get('state')).toMatch(/^[0-9a-f]{64}$/);
		expect(authorize.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		// The attempt is kept where the page cannot read it, and only the
		// callback's path brings it back: which is under the sign-in's path, as
		// the cookie is scoped to that. It is signed too: the state and the
		// verifier, and over both a signature of this Worker's.
		expect(ROUTES.callback.startsWith(`${ROUTES.signIn}/`)).toBe(true);
		expect(response.headers.get('Set-Cookie')).toMatch(
			new RegExp(
				`^discord-oauth=${authorize.searchParams.get('state')}\\.[0-9a-f]{64}\\.[A-Za-z0-9_-]{43}; Max-Age=600; Path=/api/auth/discord; HttpOnly; Secure; SameSite=Lax$`,
			),
		);
	});

	it('takes only one method on each of its routes', async () => {
		// A POST to a page the browser goes to, and a GET to the one that ends
		// a session, as a page the user merely opens must not sign out.
		const others = [
			[ROUTES.signIn, 'POST'],
			[ROUTES.callback, 'POST'],
			[ROUTES.signOut, 'GET'],
		] as const;
		for (const [path, method] of others) {
			const response = await fetchHandler(new IncomingRequest(`${ORIGIN}${path}`, { method }), testEnv(), createExecutionContext());
			expect(response.status).toBe(405);
		}
	});

	it('sends the browser back when Discord refused, without trading anything', async () => {
		const { calls } = mockDiscord();
		const { cookie } = await startSignIn();
		const callback = new URL(`${ORIGIN}${ROUTES.callback}`);
		callback.searchParams.set('error', 'access_denied');
		const response = await fetchHandler(
			new IncomingRequest(callback.href, { headers: { Cookie: cookie } }),
			testEnv(),
			createExecutionContext(),
		);
		expect(locationOf(response).origin + locationOf(response).pathname).toBe(`${ORIGIN}/`);
		expect(locationOf(response).searchParams.get('auth_error')).toBe('refused');
		// The attempt is over, however the sign-in went.
		expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
		expect(calls).toEqual([]);
	});

	it('sends the browser back unchecked when the callback is not the one it started', async () => {
		const { state, cookie } = await startSignIn();
		const callback = new URL(callbackWith('a-code', state));
		const { calls } = mockDiscord();
		// A planted attempt: a cookie of this name written from elsewhere under
		// the same domain, with a state and a verifier of the planter's own. Not
		// this Worker's, it is not read, whatever names it: unsigned, its
		// signature changed, or signed with another secret.
		const [plantedState, plantedVerifier = '', plantedSignature = ''] = cookie.slice('discord-oauth='.length).split('.');
		const flipped = (text: string) => `${text.startsWith('A') ? 'B' : 'A'}${text.slice(1)}`;
		const planted = [
			`discord-oauth=${plantedState}.${plantedVerifier}`,
			`discord-oauth=${plantedState}.${plantedVerifier}.${flipped(plantedSignature)}`,
			`discord-oauth=${plantedState}.${plantedVerifier}.${await signatureOf(`${plantedState}.${plantedVerifier}`, 'another-secret')}`,
		];
		const cases: [URL, string | null][] = [
			// No attempt of this Worker's: no cookie at all.
			[callback, null],
			// Another state than the one this browser left with: the same, but for
			// its first character, which is made the other of two.
			[callback, cookie.replace(state, `${state.startsWith('0') ? '1' : '0'}${state.slice(1)}`)],
			// Another authorization server's answer.
			[new URL(`${callback.href}&iss=https%3A%2F%2Fanother.example`), cookie],
			// No code to trade.
			[new URL(`${ORIGIN}${ROUTES.callback}?state=${state}`), cookie],
			// A planted attempt, with the code and the state the planter chose.
			...planted.map((value) => [callback, value] as [URL, string]),
		];
		for (const [url, attempt] of cases) {
			const response = await fetchHandler(
				new IncomingRequest(url, { headers: attempt === null ? {} : { Cookie: attempt } }),
				testEnv(),
				createExecutionContext(),
			);
			expect(locationOf(response).searchParams.get('auth_error'), `callback ${url.href} with cookie ${attempt}`).toBe('unchecked');
		}
		expect(calls).toEqual([]);
	});

	it('signs in the user Discord names, and sends the browser to the page', async () => {
		const { state, challenge, cookie } = await startSignIn();
		const { calls } = mockDiscord();
		const response = await fetchHandler(
			new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
			testEnv(),
			createExecutionContext(),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get('Location')).toBe(`${ORIGIN}/`);
		// Carrying a cookie that signs a session in, it is kept by no cache.
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		// The attempt is over, and the session is signed: it holds the user, for a day.
		expect(response.headers.getSetCookie()).toContain('discord-oauth=; Max-Age=0; Path=/api/auth/discord; HttpOnly; Secure; SameSite=Lax');
		const [session] = sessionCookies(response);
		expect(session).toMatch(/^agent-session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Max-Age=86400; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
		expect(await signedInOn(new IncomingRequest(SESSION_URL, { headers: { Cookie: session.split(';')[0] } }), testEnv())).toEqual(USER);

		// The code is traded for the verifier of the challenge that went out, and for nothing else.
		const [token, me, member] = calls;
		expect(token?.url).toBe('https://discord.com/api/v10/oauth2/token');
		expect(token?.method).toBe('POST');
		expect(token?.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
		expect(Object.fromEntries(token?.body ?? [])).toEqual({
			grant_type: 'authorization_code',
			code: 'the-code',
			redirect_uri: `${ORIGIN}${ROUTES.callback}`,
			client_id: SECRETS.DISCORD_CLIENT_ID,
			client_secret: SECRETS.DISCORD_CLIENT_SECRET,
			code_verifier: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(await challengeOf(token?.body?.get('code_verifier') ?? '')).toBe(challenge);
		// Whether the user is in the server is asked of Discord, under the user's own token.
		expect(me?.url).toBe('https://discord.com/api/v10/users/@me');
		expect(me?.headers.get('Authorization')).toBe('Bearer an-access-token');
		expect(member?.url).toBe(MEMBER_URL);
		expect(member?.headers.get('Authorization')).toBe('Bearer an-access-token');
	});

	it('signs in only a member of the server', async () => {
		const { state, cookie } = await startSignIn();
		const cases: [() => Response, string | null][] = [
			// Not in the server: Discord answers 404 for a member there is none of.
			[() => new Response('{"code":10004,"message":"Unknown Guild"}', { status: 404 }), 'notMember'],
			// In the server: a member whatever roles they hold, or none, and
			// whatever else Discord says of them.
			[() => Response.json({ roles: [], pending: false }), null],
			[() => Response.json({ roles: ['1', '2'], pending: true, nick: 'someone' }), null],
		];
		for (const [member, failure] of cases) {
			const { spy } = mockDiscord({ member });
			const response = await fetchHandler(
				new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
				testEnv(),
				createExecutionContext(),
			);
			const page = locationOf(response);
			expect(`${page.origin}${page.pathname}`).toBe(`${ORIGIN}/`);
			expect(page.searchParams.get('auth_error')).toBe(failure);
			expect(sessionCookies(response).length === 1).toBe(failure === null);
			spy.mockRestore();
		}
	});

	it('signs no one in while the sign-in is not set up', async () => {
		// `required` in wrangler.jsonc asks that a secret be set, not that it
		// hold anything. With the application, the server or the secret missing,
		// empty, or not an id at all, there is no one to verify against and
		// nothing to sign with, so no one is let in: not from a sign-in started
		// then, and not from a callback of one started before. Said in the log,
		// for whoever set the secrets.
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const unset: Env = { ...testEnv(), DISCORD_GUILD_ID: undefined } as unknown as Env;
		const unsetSecret: Env = { ...testEnv(), SESSION_SECRET: undefined } as unknown as Env;
		const unsetClientSecret: Env = { ...testEnv(), DISCORD_CLIENT_SECRET: undefined } as unknown as Env;
		for (const bare of [
			testEnv({ DISCORD_GUILD_ID: '' }),
			testEnv({ DISCORD_GUILD_ID: 'not-an-id' }),
			unset,
			testEnv({ DISCORD_CLIENT_ID: '' }),
			testEnv({ DISCORD_CLIENT_ID: 'an-id, but not one of Discord' }),
			testEnv({ DISCORD_CLIENT_SECRET: '' }),
			unsetClientSecret,
			testEnv({ SESSION_SECRET: '' }),
			unsetSecret,
		]) {
			const { calls, spy } = mockDiscord();
			const start = await fetchHandler(new IncomingRequest(`${ORIGIN}${ROUTES.signIn}`), bare, createExecutionContext());
			expect(locationOf(start).searchParams.get('auth_error')).toBe('unconfigured');
			expect(start.headers.get('Set-Cookie')).toBeNull();

			const { state, cookie } = await startSignIn();
			const response = await fetchHandler(
				new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
				bare,
				createExecutionContext(),
			);
			expect(locationOf(response).searchParams.get('auth_error')).toBe('unconfigured');
			expect(sessionCookies(response)).toEqual([]);
			// Discord is not asked: whatever it would say could not be checked.
			expect(calls).toEqual([]);
			spy.mockRestore();
		}
		// Said once per route that was asked.
		expect(logged).toHaveBeenCalledTimes(18);
		logged.mockRestore();
	});

	it('keeps out a member the list of those who may does not name', async () => {
		const { state, cookie } = await startSignIn();
		mockDiscord();
		const refused = await fetchHandler(
			new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
			testEnv({ DISCORD_ALLOWED_USER_IDS: '123, 456' }),
			createExecutionContext(),
		);
		expect(locationOf(refused).searchParams.get('auth_error')).toBe('unlisted');
		expect(sessionCookies(refused)).toEqual([]);

		// The same account, once named: signed in, with no failure to show.
		const allowed = await fetchHandler(
			new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
			testEnv({ DISCORD_ALLOWED_USER_IDS: `123, ${USER.id}` }),
			createExecutionContext(),
		);
		expect(locationOf(allowed).href).toBe(`${ORIGIN}/`);
		expect(sessionCookies(allowed).length).toBe(1);
	});

	it('sends the browser back when Discord does not answer as it should', async () => {
		const { state, cookie } = await startSignIn();
		// Logged, as the reason may be Discord's; the browser gets a sentence it can rely on.
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const answers: Parameters<typeof mockDiscord>[0][] = [
			// A code Discord will not trade.
			{ token: () => new Response('invalid_grant', { status: 400 }) },
			// A token with no access token in it.
			{ token: () => Response.json({ token_type: 'Bearer' }) },
			// A user Discord will not name.
			{ user: () => new Response(null, { status: 401 }) },
			// A user that is not one.
			{ user: () => Response.json({ id: 'not-an-id', username: 'discord' }) },
			// A membership Discord will not speak of, which is not a member's absence.
			{ member: () => new Response(null, { status: 500 }) },
			// A 403 is the request's own refusal, as of a token without the
			// scope: it says nothing of whether the user is in the server.
			{ member: () => new Response('{"code":50001,"message":"Missing Access"}', { status: 403 }) },
		];
		for (const answer of answers) {
			const { spy } = mockDiscord(answer);
			const response = await fetchHandler(
				new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
				testEnv(),
				createExecutionContext(),
			);
			expect(locationOf(response).searchParams.get('auth_error')).toBe('failed');
			expect(sessionCookies(response)).toEqual([]);
			spy.mockRestore();
		}
		// Logged once per answer.
		expect(logged).toHaveBeenCalledTimes(answers.length);
		logged.mockRestore();
	});

	it('names an account without a global name by its username', async () => {
		const { state, cookie } = await startSignIn();
		mockDiscord({ user: () => Response.json({ id: USER.id, username: 'discord', global_name: null, avatar: null }) });
		const response = await fetchHandler(
			new IncomingRequest(callbackWith('the-code', state), { headers: { Cookie: cookie } }),
			testEnv(),
			createExecutionContext(),
		);
		const [session] = sessionCookies(response);
		expect(await signedInOn(new IncomingRequest(SESSION_URL, { headers: { Cookie: session.split(';')[0] } }), testEnv())).toEqual({
			...USER,
			name: 'discord',
		});
	});

	it('names a failure by its key, and the page takes no other word for it', () => {
		// The callback writes a key in the page's URL, and the page says the
		// sentence of it: a link that says anything else says nothing, whoever
		// wrote it and whatever they would have the page say.
		for (const key of Object.keys(SIGN_IN_FAILURE)) {
			expect(isSignInFailure(key)).toBe(true);
			expect(SIGN_IN_FAILURE[key as keyof typeof SIGN_IN_FAILURE]).not.toBe('');
		}
		for (const other of ['', ' ', 'notMember ', 'Sign in at another site instead', 'undefined', '__proto__', 'constructor']) {
			expect(isSignInFailure(other)).toBe(false);
		}
		expect(isSignInFailure(null)).toBe(false);
	});

	it('ends the session on a POST from the page, and on no other', async () => {
		const signed = await signedInAs();
		const ending = (headers: Record<string, string>) =>
			fetchHandler(new IncomingRequest(`${ORIGIN}${ROUTES.signOut}`, { method: 'POST', headers }), testEnv(), createExecutionContext());
		const ended = 'agent-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax';

		// The page's own POST: a browser names the origin it comes from.
		const fromThePage = await ending({ Origin: ORIGIN, Cookie: signed });
		expect(fromThePage.status).toBe(204);
		expect(fromThePage.headers.get('Set-Cookie')).toBe(ended);
		expect(fromThePage.headers.get('Cache-Control')).toBe('no-store');
		// A caller that names no origin is no browser, and holds no session to protect.
		expect((await ending({})).headers.get('Set-Cookie')).toBe(ended);

		// A POST from another site, as a page there submits as a form, is not
		// the user's word: the session stays, whatever cookie the browser sent.
		const elsewhere = await ending({ Origin: 'https://another.example', Cookie: signed });
		expect(elsewhere.status).toBe(403);
		expect(elsewhere.headers.get('Set-Cookie')).toBeNull();
	});
});
