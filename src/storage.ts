/**
 * Local storage, which a browser can refuse: in private modes, when a setting
 * or a sandboxed frame blocks it, or when it is full. Nothing the page keeps
 * there is more than this browser's convenience, as the Worker has the real
 * state, so a refused read answers "nothing" and a refused write is dropped.
 */

/** The value under `key`, or null when there is none or storage refuses to say. */
export function readStorage(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

/** Set `key` to `value`, or remove it when `value` is null, as far as storage takes it. */
export function writeStorage(key: string, value: string | null): void {
	try {
		if (value === null) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		// Dropped: the page goes on without it.
	}
}
