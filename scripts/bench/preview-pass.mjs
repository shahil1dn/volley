// Loaded first (node --import) when a benchmark runs against a private Vercel preview: adds the pass that gets
// scripts through the preview's login wall, on requests to BENCH_SITE only, and refuses the live site.
//   BENCH_SITE=https://<preview>.vercel.app BENCH_HOST_FILE=<npm run load-host file> VOLLEY_HOME=<a spare folder> \
//   NODE_OPTIONS="--import ./scripts/bench/preview-pass.mjs" node --env-file=.env.local scripts/bench/delays.ts slides --old-too
import { realExec } from '../lib/vercel.ts';
import { parseTarget, vercelDeploymentFacts, verifyNotProduction } from '../lib/load-guard.ts';

const { BENCH_SITE, VERCEL_AUTOMATION_BYPASS_SECRET } = process.env;
if (!VERCEL_AUTOMATION_BYPASS_SECRET) throw new Error('VERCEL_AUTOMATION_BYPASS_SECRET is not set (.env.local).');
const { origin, hostname } = parseTarget(BENCH_SITE, { local: false }).url;
if (!process.env.BENCH_CHECKED) {
	// The Vercel command runs on Node too, and would load this file again.
	const { NODE_OPTIONS } = process.env;
	delete process.env.NODE_OPTIONS;
	await verifyNotProduction(hostname, (host) => vercelDeploymentFacts(host, realExec(process.cwd())));
	Object.assign(process.env, { NODE_OPTIONS, BENCH_CHECKED: '1' }); // the scripts this one starts needn't ask again
}

const plainFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
	const request = new Request(input, init);
	if (new URL(request.url).origin !== origin) return plainFetch(input, init);
	request.headers.set('x-vercel-protection-bypass', VERCEL_AUTOMATION_BYPASS_SECRET);
	return plainFetch(request);
};
