// SPDX-License-Identifier: MPL-2.0

/**
 * An in-process SMTP server for tests of the SMTP transport (#1836). Plain
 * text on loopback, so no certificates are needed; it records the EHLO name,
 * the login, the envelope and the message of every session, and can refuse
 * the login or the sender the way a real server does.
 */

import { type AddressInfo, createServer, type Socket } from "node:net";

/** What one SMTP session sent the fake server. */
export interface FakeSmtpSession {
  ehlo?: string;
  auth?: { method: string; user: string; pass: string };
  mailFrom?: string;
  rcptTo: string[];
  data?: string;
  commands: string[];
  /** Settles when the client has closed the connection. */
  ended: Promise<void>;
}

/** How the fake server answers. */
export interface FakeSmtpOptions {
  /** Accepted login; any other gets 535. */
  readonly login?: { user: string; pass: string };
  /** Advertise STARTTLS in the EHLO reply (the STARTTLS command itself is refused). */
  readonly advertiseStartTls?: boolean;
  /** Refuse MAIL FROM with 553. */
  readonly refuseSender?: boolean;
}

/** A running fake server: its port, the sessions it saw, and its shutdown. */
export interface FakeSmtpServer {
  readonly port: number;
  readonly sessions: FakeSmtpSession[];
  close(): Promise<void>;
}

const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

/**
 * Start a minimal SMTP server on 127.0.0.1 (EHLO, AUTH PLAIN/LOGIN, MAIL,
 * RCPT, DATA, QUIT) that records what each session sent.
 */
export async function startFakeSmtp(opts: FakeSmtpOptions = {}): Promise<FakeSmtpServer> {
  const sessions: FakeSmtpSession[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const s: FakeSmtpSession = {
      rcptTo: [],
      commands: [],
      ended: new Promise((resolve) => socket.once("close", () => resolve())),
    };
    sessions.push(s);
    let buffer = "";
    let state: "command" | "data" | "plain" | "login-user" | "login-pass" = "command";
    let loginUser = "";
    const reply = (line: string) => socket.write(`${line}\r\n`);
    const finishAuth = (method: string, user: string, pass: string) => {
      s.auth = { method, user, pass };
      state = "command";
      const ok = opts.login && opts.login.user === user && opts.login.pass === pass;
      reply(ok ? "235 2.7.0 Authentication successful" : "535 5.7.8 Authentication failed");
    };
    const handle = (line: string) => {
      if (state === "plain") {
        const [, user = "", pass = ""] = b64(line).split("\u0000");
        return finishAuth("PLAIN", user, pass);
      }
      if (state === "login-user") {
        loginUser = b64(line);
        state = "login-pass";
        return reply("334 UGFzc3dvcmQ6");
      }
      if (state === "login-pass") return finishAuth("LOGIN", loginUser, b64(line));
      s.commands.push(line.split(" ")[0]?.toUpperCase() ?? "");
      const [verb = "", ...rest] = line.split(" ");
      const arg = rest.join(" ");
      switch (verb.toUpperCase()) {
        case "EHLO":
          s.ehlo = arg;
          return socket.write(
            `250-fake.test\r\n${opts.advertiseStartTls ? "250-STARTTLS\r\n" : ""}250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n`,
          );
        case "STARTTLS":
          return reply("454 4.7.0 TLS not available");
        case "AUTH": {
          const [method = "", initial] = arg.split(" ");
          if (method.toUpperCase() === "PLAIN") {
            if (initial) {
              const [, user = "", pass = ""] = b64(initial).split("\u0000");
              return finishAuth("PLAIN", user, pass);
            }
            state = "plain";
            return reply("334 ");
          }
          if (initial) {
            loginUser = b64(initial);
            state = "login-pass";
            return reply("334 UGFzc3dvcmQ6");
          }
          state = "login-user";
          return reply("334 VXNlcm5hbWU6");
        }
        case "MAIL":
          if (opts.refuseSender)
            return reply("553 5.7.1 Sender address rejected: not owned by user");
          s.mailFrom = /<([^>]*)>/.exec(arg)?.[1];
          return reply("250 2.1.0 Ok");
        case "RCPT":
          s.rcptTo.push(/<([^>]*)>/.exec(arg)?.[1] ?? "");
          return reply("250 2.1.5 Ok");
        case "DATA":
          state = "data";
          return reply("354 End data with <CR><LF>.<CR><LF>");
        case "RSET":
        case "NOOP":
          return reply("250 2.0.0 Ok");
        case "QUIT":
          reply("221 2.0.0 Bye");
          return socket.end();
        default:
          return reply("502 5.5.2 Command not recognized");
      }
    };
    reply("220 fake.test ESMTP");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (state === "data") {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          s.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          state = "command";
          reply("250 2.0.0 Ok: queued as FAKE1");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        handle(line);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
