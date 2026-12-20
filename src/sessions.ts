/**
 * The sessions this browser has opened, newest first, in local storage. A session
 * is an agent: its name is the id, and the Worker keeps its transcript, so the
 * page only has to remember which ones it opened to let the user go back.
 */
import { readStorage, writeStorage } from './storage';

export type SessionInfo = {
	readonly id: string;
	/** The session's first prompt, until it has one. */
	readonly title: string;
	readonly updatedAt: number;
};

const SESSIONS_KEY = 'pi-sessions';
const LIMIT = 30;
const TITLE_LENGTH = 40;

/** `title` cut to the length a session's name may have, whole characters only. */
function truncateTitle(title: string): string {
	return Array.from(title).slice(0, TITLE_LENGTH).join('');
}

/** `sessions` newest first, and each once: of two with one id, the first stays. */
function newestFirst(sessions: readonly SessionInfo[]): SessionInfo[] {
	const seen = new Set<string>();
	return sessions
		.filter((session) => {
			if (seen.has(session.id)) return false;
			seen.add(session.id);
			return true;
		})
		.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * The sessions this browser opened, newest first. What is stored is checked
 * first, as another tab, an older version, or damage may have left it in
 * another shape or order.
 */
export function loadSessions(): SessionInfo[] {
	try {
		const stored: unknown = JSON.parse(readStorage(SESSIONS_KEY) ?? '[]');
		if (!Array.isArray(stored)) return [];
		const sessions: SessionInfo[] = [];
		for (const item of stored) {
			if (typeof item !== 'object' || item === null) continue;
			const { id, title, updatedAt } = item as Record<string, unknown>;
			// A time is a finite number: JSON reads `1e999` as infinity, which orders nowhere.
			if (typeof id === 'string' && typeof title === 'string' && typeof updatedAt === 'number' && Number.isFinite(updatedAt)) {
				sessions.push({ id, title, updatedAt });
			}
		}
		// Newest first, as this module keeps the list: `saveSessions` keeps the
		// first of it.
		return newestFirst(sessions);
	} catch {
		return [];
	}
}

/**
 * Keep the list, newest first, as far as local storage takes it. A full or
 * blocked store loses this browser's way back to older sessions, not the
 * sessions: the Worker keeps those.
 */
export function saveSessions(sessions: readonly SessionInfo[]): void {
	// Sorted and made unique as it is read, so that the first of the list is
	// the newest whatever order it came in.
	writeStorage(SESSIONS_KEY, JSON.stringify(newestFirst(sessions).slice(0, LIMIT)));
}

/** `sessions` with `id` first, titled `title` when it has none. */
export function touchSession(sessions: readonly SessionInfo[], id: string, title = ''): SessionInfo[] {
	const known = sessions.find((session) => session.id === id);
	const next: SessionInfo = {
		id,
		title: known?.title || truncateTitle(title),
		updatedAt: Date.now(),
	};
	return [next, ...sessions.filter((session) => session.id !== id)];
}

/** `title` for `id`, left where it is in the list. */
export function renameSession(sessions: readonly SessionInfo[], id: string, title: string): SessionInfo[] {
	const name = truncateTitle(title);
	return sessions.map((session) => (session.id === id && session.title !== name ? { ...session, title: name } : session));
}
