/**
 * The page's color mode, `light` or `dark`: kept in local storage under
 * `THEME_KEY` once the browser chooses one, and applied to the document as
 * its `data-mode` attribute, which Kumo's styles follow.
 *
 * `index.html` applies the mode before the page paints, with a copy of this
 * small enough to inline: keep the two in step.
 */
import { readStorage, writeStorage } from './storage';

export type ThemeMode = 'light' | 'dark';

export const THEME_KEY = 'theme';

const MODES: readonly ThemeMode[] = ['light', 'dark'];

function isMode(value: unknown): value is ThemeMode {
	return MODES.some((mode) => mode === value);
}

/** The mode the OS prefers, as `prefers-color-scheme` says now. */
export function systemTheme(): ThemeMode {
	return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * The mode this browser chose, or null when it chose none that is valid: an
 * older value, a hand-edited one, or storage that refuses to answer.
 */
export function storedTheme(): ThemeMode | null {
	const stored = readStorage(THEME_KEY);
	return isMode(stored) ? stored : null;
}

/** Show `mode`: Kumo's styles and the page's tokens follow the document's. */
export function applyTheme(mode: ThemeMode): void {
	document.documentElement.setAttribute('data-mode', mode);
	// `color-scheme` is what the `light-dark()` tokens of `styles.css` and the
	// browser's own canvas and controls follow.
	document.documentElement.style.colorScheme = mode;
}

/**
 * Choose `mode` for this browser and show it. The choice is kept even when
 * storage is full or blocked: the page follows it until it reloads.
 */
export function setTheme(mode: ThemeMode): void {
	applyTheme(mode);
	writeStorage(THEME_KEY, mode);
}
