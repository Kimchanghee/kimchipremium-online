// 즐겨찾기 코인: browser-only, stored in localStorage (no account, nothing sent anywhere).
const KEY = 'kp:fav';
const SORT = 'kp:sort';
export function getFavs(): string[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v.filter((s) => typeof s === 'string').slice(0, 40) : []; } catch { return []; }
}
export function setFavs(list: string[]) {
  try { localStorage.setItem(KEY, JSON.stringify([...new Set(list)])); } catch { /* storage blocked */ }
  document.dispatchEvent(new CustomEvent('kp:fav'));
}
export function toggleFav(sym: string): boolean {
  const f = getFavs();
  const on = !f.includes(sym);
  setFavs(on ? [...f, sym] : f.filter((s) => s !== sym));
  return on;
}
export function getSort(): string { try { return localStorage.getItem(SORT) || 'vol'; } catch { return 'vol'; } }
export function setSort(v: string) { try { localStorage.setItem(SORT, v); } catch { /* ignore */ } }
