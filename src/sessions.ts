/**
 * The sessions this browser has opened, newest first, in local storage. A session
 * is an agent: its name is the id, and the Worker keeps its transcript, so the
 * page only has to remember which ones it opened to let the user go back.
 */

export type SessionInfo = {
	readonly id: string;
	/** The session's first prompt, until it has one. */
	readonly title: string;
	readonly updatedAt: number;
};

const SESSIONS_KEY = 'pi-sessions';
const LIMIT = 30;
const TITLE_LENGTH = 40;

export function loadSessions(): SessionInfo[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(SESSIONS_KEY) ?? '[]');
		if (!Array.isArray(stored)) return [];
		return stored.flatMap((item) => {
			if (typeof item !== 'object' || item === null) return [];
			const { id, title, updatedAt } = item as Record<string, unknown>;
			return typeof id === 'string' && typeof title === 'string' && typeof updatedAt === 'number' ? [{ id, title, updatedAt }] : [];
		});
	} catch {
		return [];
	}
}

export function saveSessions(sessions: readonly SessionInfo[]): void {
	localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions.slice(0, LIMIT)));
}

/** `sessions` with `id` first, titled `title` when it has none. */
export function touchSession(sessions: readonly SessionInfo[], id: string, title = ''): SessionInfo[] {
	const known = sessions.find((session) => session.id === id);
	const next: SessionInfo = {
		id,
		title: known?.title || title.slice(0, TITLE_LENGTH),
		updatedAt: Date.now(),
	};
	return [next, ...sessions.filter((session) => session.id !== id)];
}

/** `title` for `id`, left where it is in the list. */
export function renameSession(sessions: readonly SessionInfo[], id: string, title: string): SessionInfo[] {
	const name = title.slice(0, TITLE_LENGTH);
	return sessions.map((session) => (session.id === id && session.title !== name ? { ...session, title: name } : session));
}
