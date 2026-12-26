// Holds the loopback port that panes know as Swarmterm's address until the
// desktop app takes it over. Nothing is served before sign-in: a hook gets an
// immediate refusal instead of a timeout, and no other program can bind it.
import { createServer } from 'node:http'

function listen(port) {
  return new Promise(resolve => {
    const server = createServer((request, response) => {
      request.resume()
      response.writeHead(503, { connection: 'close' }).end()
    })
    server.once('error', () => resolve())
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(server))
  })
}

/** The preferred port, else any. Undefined if none can be bound. */
export async function reservePort(preferred) {
  const known = Number.isInteger(preferred) && preferred > 1023 && preferred < 65536
  const server = (known && await listen(preferred)) || await listen(0)
  if (!server) return
  return {
    port: server.address().port,
    close: () => new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
