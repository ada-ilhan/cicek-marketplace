/**
 * Leaves the sign-in or registration page with a full page load instead of a client-side transition.
 *
 * The client router keeps prefetched answers, including a redirect: a protected page that was prefetched while nobody was
 * signed in (for example through the logo link of the florist or administrator portal, whose home redirects to a private
 * page) is remembered as "redirect to sign in". A transition made right after signing in would replay that stale answer and
 * send the user back to the sign-in page although the session cookies are now set. A real navigation always asks the server.
 */
export function hardNavigate(path: string): void {
  window.location.assign(path);
}
