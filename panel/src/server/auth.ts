import crypto from "node:crypto";
import { promisify } from "node:util";
import type { FastifyReply, FastifyRequest } from "fastify";
import { SESSION_DAYS } from "./config.ts";
import { db, now } from "./db.ts";
import { randomToken, sha256 } from "./secrets.ts";

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const SESSION_COOKIE = "tdp_session";

export async function hashPassword(password: string) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string) {
  const [kind, n, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(password, Buffer.from(salt, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(actual, expected);
}

/** At least 10 characters and not a single repeated or trivially common choice. */
export function passwordProblem(password: string, username: string): string | null {
  if (password.length < 10) return "Use at least 10 characters.";
  if (password.length > 200) return "That password is too long.";
  if (password.toLowerCase().includes(username.toLowerCase()) && username.length >= 3) return "Don't put the username in the password.";
  if (new Set(password).size < 5) return "Use more different characters.";
  return null;
}

export interface User {
  id: number;
  username: string;
}

export function userCount() {
  return (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
}

export async function createUser(username: string, password: string): Promise<User> {
  const hash = await hashPassword(password);
  const info = db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)").run(username, hash, now());
  return { id: Number(info.lastInsertRowid), username };
}

export function startSession(reply: FastifyReply, userId: number, secure: boolean) {
  const token = randomToken();
  const expires = Date.now() + SESSION_DAYS * 86_400_000;
  db.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)").run(sha256(token), userId, expires, Date.now());
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure,
    expires: new Date(expires),
  });
}

export function endSession(request: FastifyRequest, reply: FastifyReply) {
  const token = request.cookies[SESSION_COOKIE];
  if (token) db.prepare("DELETE FROM sessions WHERE id = ?").run(sha256(token));
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

export function sessionUser(request: FastifyRequest): User | null {
  const token = request.cookies[SESSION_COOKIE];
  if (!token) return null;
  const row = db
    .prepare("SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?")
    .get(sha256(token), Date.now()) as { id: number; username: string } | undefined;
  return row ? { id: row.id, username: row.username } : null;
}

export async function changePassword(userId: number, current: string, next: string) {
  const row = db.prepare("SELECT username, password_hash FROM users WHERE id = ?").get(userId) as
    | { username: string; password_hash: string }
    | undefined;
  if (!row || !(await verifyPassword(current, row.password_hash))) return "The current password is wrong.";
  const problem = passwordProblem(next, row.username);
  if (problem) return problem;
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(next), userId);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  return null;
}

// ---- Login rate limit: 8 failures per IP and per username in 15 minutes -------------------------

const failures = new Map<string, { count: number; resetAt: number }>();
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 8;

export function loginBlocked(keys: string[]) {
  const t = Date.now();
  return keys.some((k) => {
    const f = failures.get(k);
    return f !== undefined && f.resetAt > t && f.count >= MAX_FAILURES;
  });
}

export function recordLoginFailure(keys: string[]) {
  const t = Date.now();
  for (const k of keys) {
    const f = failures.get(k);
    if (!f || f.resetAt <= t) failures.set(k, { count: 1, resetAt: t + WINDOW_MS });
    else f.count += 1;
  }
  if (failures.size > 10_000) for (const [k, f] of failures) if (f.resetAt <= t) failures.delete(k);
}

export function clearLoginFailures(keys: string[]) {
  for (const k of keys) failures.delete(k);
}

/** Runs a check that takes about the same time whether or not the user exists. */
export async function checkLogin(username: string, password: string): Promise<User | null> {
  const row = db.prepare("SELECT id, username, password_hash FROM users WHERE username = ?").get(username) as
    | { id: number; username: string; password_hash: string }
    | undefined;
  if (!row) {
    await hashPassword(password);
    return null;
  }
  return (await verifyPassword(password, row.password_hash)) ? { id: row.id, username: row.username } : null;
}
