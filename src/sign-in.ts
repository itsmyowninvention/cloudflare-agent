/**
 * Why a sign-in did not go through, and what the page says of it. The
 * callback names the reason in the page's URL by its key, and the page says
 * the sentence: a link anyone can write can then say only what is said here,
 * and not what whoever wrote the link would have the page say.
 */
export const SIGN_IN_FAILURE = {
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
	/** The Worker is not set up to sign anyone in. */
	unconfigured: 'Sign-in is not set up on the server. Try again later.',
} as const;

/** A reason a sign-in did not go through, as the callback names it. */
export type SignInFailure = keyof typeof SIGN_IN_FAILURE;

/** Whether `value` names a sign-in failure, as the callback would have written it. */
export function isSignInFailure(value: string | null): value is SignInFailure {
	return value !== null && Object.hasOwn(SIGN_IN_FAILURE, value);
}
