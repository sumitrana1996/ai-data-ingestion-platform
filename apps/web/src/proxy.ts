import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';

// Only the endpoints that need a session are protected. Everything else is public, so unknown URLs
// reach the 404 page instead of bouncing to sign-in. The dashboard itself is gated in app/page.tsx.
const isProtected = createRouteMatcher(['/api(.*)', '/oauth(.*)']);

export default clerkMiddleware(async (auth, req) => {
  if (isProtected(req)) await auth.protect();
});

export const config = { matcher: ['/((?!_next|.*\\..*).*)', '/(api)(.*)'] };
