import { createServer, type Server, type Socket } from "node:net";
import { TLSSocket } from "node:tls";

// A stand-in for Postgres that speaks just enough of the protocol to prove what the client did:
// it answers an SSLRequest with "S", upgrades to TLS with the given certificate, and then rejects
// the startup message with an ErrorResponse whose text says whether that message arrived over TLS.
const SSL_REQUEST_CODE = 80877103;

export type Seen = { sslRequested: boolean; startupOverTls: boolean | undefined };

function errorResponse(message: string): Buffer {
  const fields = Buffer.concat([
    Buffer.from("SFATAL\0"),
    Buffer.from("C28000\0"),
    Buffer.from(`M${message}\0`),
    Buffer.from([0]),
  ]);
  const header = Buffer.alloc(5);
  header.write("E", 0);
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}

export function startFakePostgres(cert: { cert: string; key: string }) {
  const seen: Seen[] = [];
  const server: Server = createServer((socket: Socket) => {
    const entry: Seen = { sslRequested: false, startupOverTls: undefined };
    seen.push(entry);
    socket.on("error", () => {});
    socket.once("data", (first: Buffer) => {
      if (first.length >= 8 && first.readInt32BE(4) === SSL_REQUEST_CODE) {
        entry.sslRequested = true;
        socket.write("S");
        const tls = new TLSSocket(socket, { isServer: true, cert: cert.cert, key: cert.key });
        tls.on("error", () => {});
        tls.once("data", () => {
          entry.startupOverTls = true;
          tls.end(errorResponse("fake-postgres: startup received over TLS"));
        });
      } else {
        entry.startupOverTls = false;
        socket.end(errorResponse("fake-postgres: startup received in plaintext"));
      }
    });
  });
  return new Promise<{ server: Server; port: number; seen: Seen[] }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0, seen });
    });
  });
}

