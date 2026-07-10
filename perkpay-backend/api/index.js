// Vercel serverless entry point. Every request to this backend deployment
// gets routed here (see vercel.json rewrites) and handled by the same
// Express app used for local dev — just wrapped so it works as a
// serverless function instead of a long-running server.
const serverless = require('serverless-http');
const app = require('../src/app');

module.exports = serverless(app);
