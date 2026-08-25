/**
 * Theme selection.
 *
 * The palette lives entirely in CSS custom properties, so switching themes is
 * one attribute on <html> rather than a React context threaded through every
 * component. Nothing re-renders; the browser repaints.
 *
 * Dark is the default because that is what the app has always looked like and
 * what the screenshots show. An explicit choice is remembered; if the user has
 * never chosen, the operating system preference decides.
 */

export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'jobkitchen.theme';

/** localStorage throws in some privacy modes, so every access is guarded. */
function stored(): Theme | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === 'dark' || value === 'light' ? value : null;
  } catch {
    return null;
  }
}

function systemPreference(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function initialTheme(): Theme {
  return stored() ?? systemPreference();
}

/**
 * Apply a theme to the document.
 *
 * Dark removes the attribute rather than setting `data-theme="dark"`, so the
 * default styling path is the one with no attribute at all - the same CSS that
 * renders before this module has run.
 */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'light') root.setAttribute('data-theme', 'light');
  else root.removeAttribute('data-theme');

  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // A remembered preference is a convenience, not a requirement.
  }
}
