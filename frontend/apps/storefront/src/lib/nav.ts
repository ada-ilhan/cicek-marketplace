/**
 * Whether `pathname` is the page of a navigation link (`aria-current="page"`). Matching is by whole path segment, so
 * `/admin/shops` is current for `/admin/shops/42` but `/admin/shops-archive` is not, and `/admin` (a section root) can be
 * matched exactly so it is not current on every administrator page.
 */
export function isActivePath(pathname: string, href: string, exact = false): boolean {
  if (pathname === href) return true;
  return !exact && pathname.startsWith(href.endsWith("/") ? href : `${href}/`);
}
