// Stands in for Supabase Auth on the benchmark server: one account, one password, and only the two calls
// Volley makes at sign-in. Sign-in itself is not benchmarked.
//   node auth-stand-in.mjs <user id> <email> <password>
import { createServer } from 'node:http';
const [id, email, password] = process.argv.slice(2);
createServer(async (request, response) => {
	let text = '';
	for await (const chunk of request) text += chunk;
	const reply = (status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(body && JSON.stringify(body));
	if (request.url.startsWith('/auth/v1/logout')) return reply(204);
	const given = JSON.parse(text || '{}');
	if (given.email !== email || given.password !== password) return reply(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
	const user = { id, email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString() };
	reply(200, { access_token: 'stand-in', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'stand-in', user });
}).listen(9999, '127.0.0.1');
