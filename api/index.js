// Route all /api/* requests through the shared application API handler.
const { handleRequest } = require('../server');

module.exports = (request, response) => {
  const requestUrl = new URL(request.url, `https://${request.headers.host || 'localhost'}`);
  const route = requestUrl.searchParams.get('__route');

  if (!route) {
    response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'API route not found.' }));
    return;
  }

  requestUrl.searchParams.delete('__route');
  request.url = `/api/${route.replace(/^\/+/, '')}${requestUrl.search}`;
  return handleRequest(request, response);
};
