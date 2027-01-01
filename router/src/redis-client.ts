import net from 'node:net';
import tls from 'node:tls';

// Zero-dependency RESP2/TLS Redis client over node:net / node:tls.
// Supports redis:// and rediss:// (TLS with SNI), Redis 6+ ACL AUTH and legacy AUTH,
// SELECT <db>, byte-exact chunked TCP frame parsing, bounded per-command timeouts,
// credential-free error messages, and clean socket teardown on close().

export interface RedisClient {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: { ex?: number; px?: number }): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, field: string, value: string): Promise<number>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  close(): Promise<void>;
}

export interface RedisClientOptions {
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

interface ParsedRedisUrl {
  host: string;
  port: number;
  useTls: boolean;
  username: string;
  password: string;
  db: number;
  secrets: string[];
}

function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  const trimmed = String(rawUrl ?? '').trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL with a non-empty hostname');
  }
  if ((parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') || parsed.hostname.length === 0) {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL with a non-empty hostname');
  }
  const port = parsed.port ? Number(parsed.port) : 6379;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('REDIS_URL port must be between 1 and 65535');
  }
  let db = 0;
  const cleanPath = parsed.pathname.replace(/^\/+/, '');
  if (cleanPath.length > 0) {
    if (!/^\d+$/.test(cleanPath)) {
      throw new Error('REDIS_URL database index must be a non-negative integer');
    }
    db = Number(cleanPath);
  }
  const username = parsed.username ? decodeURIComponent(parsed.username) : '';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  const secrets = Array.from(
    new Set(
      [trimmed, parsed.username, username, parsed.password, password].filter(
        (s): s is string => typeof s === 'string' && s.length > 0
      )
    )
  ).sort((a, b) => b.length - a.length);

  return {
    host: parsed.hostname,
    port,
    useTls: parsed.protocol === 'rediss:',
    username,
    password,
    db,
    secrets
  };
}

function sanitizeRedisMessage(msg: string, secrets: string[]): string {
  let out = String(msg ?? '');
  for (const s of secrets) {
    if (s.length > 0) out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(/(rediss?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@');
  return out;
}

export function encodeRespCommand(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const payload = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${payload.length}\r\n`, 'utf8'), payload, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

type ParseResult =
  | { complete: false }
  | { complete: true; value: unknown; isError: boolean; nextOffset: number };

function findCrlf(buf: Buffer, offset: number): number {
  for (let i = offset; i < buf.length - 1; i += 1) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

function parseRespValue(buf: Buffer, offset: number): ParseResult {
  if (offset >= buf.length) return { complete: false };
  const prefix = buf[offset];

  if (prefix === 43 || prefix === 45 || prefix === 58) {
    // '+' Simple String, '-' Error, ':' Integer
    const end = findCrlf(buf, offset + 1);
    if (end === -1) return { complete: false };
    const line = buf.subarray(offset + 1, end).toString('utf8');
    if (prefix === 43) return { complete: true, value: line, isError: false, nextOffset: end + 2 };
    if (prefix === 45) return { complete: true, value: line, isError: true, nextOffset: end + 2 };
    const num = Number(line);
    return { complete: true, value: num, isError: false, nextOffset: end + 2 };
  }

  if (prefix === 36) {
    // '$' Bulk String
    const end = findCrlf(buf, offset + 1);
    if (end === -1) return { complete: false };
    const len = Number(buf.subarray(offset + 1, end).toString('utf8'));
    if (!Number.isInteger(len)) {
      throw new Error('Malformed RESP2 bulk string length');
    }
    if (len < 0) {
      return { complete: true, value: null, isError: false, nextOffset: end + 2 };
    }
    const dataStart = end + 2;
    const dataEnd = dataStart + len;
    if (buf.length < dataEnd + 2) return { complete: false };
    if (buf[dataEnd] !== 13 || buf[dataEnd + 1] !== 10) {
      throw new Error('Malformed RESP2 bulk string terminator');
    }
    const str = buf.subarray(dataStart, dataEnd).toString('utf8');
    return { complete: true, value: str, isError: false, nextOffset: dataEnd + 2 };
  }

  if (prefix === 42) {
    // '*' Array
    const end = findCrlf(buf, offset + 1);
    if (end === -1) return { complete: false };
    const count = Number(buf.subarray(offset + 1, end).toString('utf8'));
    if (!Number.isInteger(count)) {
      throw new Error('Malformed RESP2 array length');
    }
    if (count < 0) {
      return { complete: true, value: null, isError: false, nextOffset: end + 2 };
    }
    let cursor = end + 2;
    const items: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      const elem = parseRespValue(buf, cursor);
      if (!elem.complete) return { complete: false };
      if (elem.isError) {
        items.push(new Error(String(elem.value)));
      } else {
        items.push(elem.value);
      }
      cursor = elem.nextOffset;
    }
    return { complete: true, value: items, isError: false, nextOffset: cursor };
  }

  throw new Error(`Unexpected RESP2 prefix byte 0x${prefix.toString(16)}`);
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createRedisClient(redisUrl: string, opts: RedisClientOptions = {}): RedisClient {
  const parsed = parseRedisUrl(redisUrl);
  const commandTimeoutMs =
    typeof opts.commandTimeoutMs === 'number' && Number.isFinite(opts.commandTimeoutMs) && opts.commandTimeoutMs > 0
      ? opts.commandTimeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS;
  const connectTimeoutMs =
    typeof opts.connectTimeoutMs === 'number' && Number.isFinite(opts.connectTimeoutMs) && opts.connectTimeoutMs > 0
      ? opts.connectTimeoutMs
      : DEFAULT_CONNECT_TIMEOUT_MS;

  let socket: net.Socket | tls.TLSSocket | null = null;
  let connectingSocket: net.Socket | tls.TLSSocket | null = null;
  let connectPromise: Promise<net.Socket | tls.TLSSocket> | null = null;
  let closed = false;
  let readBuf: Buffer = Buffer.alloc(0);
  const queue: PendingCommand[] = [];

  const failAll = (reason: Error, targetSocket?: net.Socket | tls.TLSSocket | null): void => {
    const safeErr = new Error(sanitizeRedisMessage(reason.message || String(reason), parsed.secrets));
    while (queue.length > 0) {
      const entry = queue.shift()!;
      clearTimeout(entry.timer);
      entry.reject(safeErr);
    }
    const sock = targetSocket ?? socket ?? connectingSocket;
    if (sock) {
      if (sock === socket) {
        socket = null;
        readBuf = Buffer.alloc(0);
      }
      if (sock === connectingSocket) {
        connectingSocket = null;
        readBuf = Buffer.alloc(0);
      }
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
  };

  const sendOnSocket = (sock: net.Socket | tls.TLSSocket, args: string[]): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('Redis client is closed'));
        return;
      }
      sock.ref();
      const timer = setTimeout(() => {
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
        const timeoutErr = new Error(`Redis command timed out after ${commandTimeoutMs}ms`);
        failAll(timeoutErr, sock);
        reject(timeoutErr);
      }, commandTimeoutMs);

      const entry: PendingCommand = {
        resolve: (val) => {
          clearTimeout(timer);
          if (queue.length === 0 && socket === sock) sock.unref();
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          if (queue.length === 0 && socket === sock) sock.unref();
          reject(err);
        },
        timer
      };
      queue.push(entry);

      try {
        sock.write(encodeRespCommand(args));
      } catch (err) {
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
        clearTimeout(timer);
        const safeErr = new Error(sanitizeRedisMessage((err as Error)?.message || 'Redis write failed', parsed.secrets));
        failAll(safeErr, sock);
        reject(safeErr);
      }
    });
  };

  const establishConnection = async (): Promise<net.Socket | tls.TLSSocket> => {
    if (closed) throw new Error('Redis client is closed');
    if (socket && !socket.destroyed && socket.writable) {
      return socket;
    }
    if (connectPromise) return connectPromise;

    connectPromise = (async () => {
      const sock = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
        let settled = false;
        const conn = parsed.useTls
          ? tls.connect({
              host: parsed.host,
              port: parsed.port,
              ...(net.isIP(parsed.host) ? {} : { servername: parsed.host })
            })
          : net.createConnection({ host: parsed.host, port: parsed.port });

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            conn.destroy();
          } catch {
            // ignore
          }
          reject(new Error(`Redis connection timed out after ${connectTimeoutMs}ms`));
        }, connectTimeoutMs);

        const onReady = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          conn.removeListener('error', onInitialError);
          resolve(conn);
        };

        const onInitialError = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            conn.destroy();
          } catch {
            // ignore
          }
          reject(new Error(sanitizeRedisMessage(err.message || 'Redis connection failed', parsed.secrets)));
        };

        conn.once(parsed.useTls ? 'secureConnect' : 'connect', onReady);
        conn.once('error', onInitialError);
      });

      if (closed) {
        sock.destroy();
        throw new Error('Redis client is closed');
      }

      // Keep socket unpublished until AUTH and SELECT finish so concurrent callers
      // await connectPromise instead of pipelining commands onto the wrong DB.
      connectingSocket = sock;
      readBuf = Buffer.alloc(0);

      sock.on('data', (chunk: Buffer) => {
        readBuf = readBuf.length === 0 ? chunk : Buffer.concat([readBuf, chunk]);
        try {
          let offset = 0;
          while (offset < readBuf.length) {
            const res = parseRespValue(readBuf, offset);
            if (!res.complete) break;
            offset = res.nextOffset;
            const next = queue.shift();
            if (!next) continue;
            if (res.isError) {
              next.reject(new Error(sanitizeRedisMessage(String(res.value), parsed.secrets)));
            } else {
              next.resolve(res.value);
            }
          }
          readBuf = offset > 0 ? readBuf.subarray(offset) : readBuf;
        } catch (err) {
          failAll(err as Error, sock);
        }
      });

      sock.on('error', (err: Error) => {
        failAll(err, sock);
      });

      sock.on('close', () => {
        if (socket === sock || connectingSocket === sock) {
          failAll(new Error('Redis connection closed'), sock);
        }
      });

      try {
        if (parsed.username && parsed.password) {
          await sendOnSocket(sock, ['AUTH', parsed.username, parsed.password]);
        } else if (parsed.password) {
          await sendOnSocket(sock, ['AUTH', parsed.password]);
        } else if (parsed.username) {
          await sendOnSocket(sock, ['AUTH', parsed.username, '']);
        }
        if (parsed.db > 0) {
          await sendOnSocket(sock, ['SELECT', String(parsed.db)]);
        }
      } catch (err) {
        failAll(err as Error, sock);
        throw err;
      }

      if (closed || sock.destroyed) {
        failAll(new Error('Redis client is closed'), sock);
        throw new Error('Redis client is closed');
      }

      connectingSocket = null;
      socket = sock;
      if (queue.length === 0) sock.unref();
      return sock;
    })();

    try {
      return await connectPromise;
    } finally {
      connectPromise = null;
    }
  };

  const exec = async (args: string[]): Promise<unknown> => {
    if (closed) throw new Error('Redis client is closed');
    const sock = await establishConnection();
    return sendOnSocket(sock, args);
  };

  return {
    async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
      return exec(['EVAL', script, String(keys.length), ...keys, ...args]);
    },
    async get(key: string): Promise<string | null> {
      const val = await exec(['GET', key]);
      return val === null || val === undefined ? null : String(val);
    },
    async set(key: string, value: string, setOpts?: { ex?: number; px?: number }): Promise<string | null> {
      const cmd = ['SET', key, value];
      if (setOpts?.px !== undefined) {
        cmd.push('PX', String(Math.floor(setOpts.px)));
      } else if (setOpts?.ex !== undefined) {
        cmd.push('EX', String(Math.floor(setOpts.ex)));
      }
      const val = await exec(cmd);
      return val === null || val === undefined ? null : String(val);
    },
    async del(...keys: string[]): Promise<number> {
      if (keys.length === 0) return 0;
      const val = await exec(['DEL', ...keys]);
      return Number(val) || 0;
    },
    async hgetall(key: string): Promise<Record<string, string>> {
      const raw = await exec(['HGETALL', key]);
      const out: Record<string, string> = {};
      if (Array.isArray(raw)) {
        for (let i = 0; i + 1 < raw.length; i += 2) {
          out[String(raw[i])] = String(raw[i + 1]);
        }
      }
      return out;
    },
    async hset(key: string, field: string, value: string): Promise<number> {
      const val = await exec(['HSET', key, field, value]);
      return Number(val) || 0;
    },
    async hdel(key: string, ...fields: string[]): Promise<number> {
      if (fields.length === 0) return 0;
      const val = await exec(['HDEL', key, ...fields]);
      return Number(val) || 0;
    },
    async smembers(key: string): Promise<string[]> {
      const raw = await exec(['SMEMBERS', key]);
      return Array.isArray(raw) ? raw.map((item) => String(item)) : [];
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      failAll(new Error('Redis client is closed'));
    }
  };
}
