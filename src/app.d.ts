// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
	namespace App {
		interface Locals {
			// Set by hooks.server.ts on host pages and APIs only.
			host?: import('$lib/server/host-guard').Host;
			// True when `host` comes from a phone remote's pass for one session, not a sign-in.
			paired?: boolean;
		}
	}
}

export {};
