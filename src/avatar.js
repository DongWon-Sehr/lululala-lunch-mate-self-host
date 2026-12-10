import { createHash } from 'node:crypto';

// Warm tones that sit with the app's orange accents.
const PALETTE = ['#f97316', '#fb923c', '#f59e0b', '#eab308', '#84cc16', '#14b8a6', '#0ea5e9', '#a855f7'];

/** Avatar keys are user ids (UUIDs, or legacy seed ids); nothing else reaches the SVG. */
export const AVATAR_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Fixed silhouette SVG; only the palette colour picked from the key's hash varies. */
export function avatarSvg(key) {
  const color = PALETTE[createHash('sha256').update(key).digest()[0] % PALETTE.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" fill="${color}"/><circle cx="32" cy="25" r="11" fill="#fff" fill-opacity="0.9"/><path d="M12 56c0-11 9-18 20-18s20 7 20 18z" fill="#fff" fill-opacity="0.9"/></svg>`;
}

/** Stored Google photo if any, else the generated avatar for this user id. */
export const photoUrlOf = (user) => user.photo_url || `/avatar/${user.id}.svg`;

/** Only https Google-hosted photos are stored, so no arbitrary URL ends up in an img src. */
export function safeGooglePhoto(url) {
  try {
    const u = new URL(String(url ?? ''));
    return u.protocol === 'https:' && u.hostname.endsWith('.googleusercontent.com') ? u.href : null;
  } catch {
    return null;
  }
}
