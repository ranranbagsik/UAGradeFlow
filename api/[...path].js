// Vercel catch-all function for the same API routes used by the local server.
// This keeps password recovery, enrollment, and table requests on one handler.
const { handleRequest } = require('../server');

module.exports = handleRequest;
