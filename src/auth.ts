/**
 * password hashing, tokens and account checks for the API
 */
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { randomBytes } from "crypto";
import { pool } from "./db";

const JWT_SECRET =
  process.env.JWT_SECRET || randomBytes(32).toString("base64url");

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export function createToken(userId: number) {
  return jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: "7d" });
}

export function authMiddleware(req: any, res: any, next: any) {
  // the browser sends a bearer token, then routes can read req.user.id
  const header = req.headers.authorization;
  if (!header) return res.sendStatus(401);

  try {
    const token = header.split(" ")[1];
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.sendStatus(403);
  }
}

export function optionalAuthMiddleware(req: any, _res: any, next: any) {
  const header = req.headers.authorization;
  if (header) {
    try {
      req.user = jwt.verify(header.split(" ")[1], JWT_SECRET);
    } catch {
      req.user = undefined;
    }
  }
  next();
}

export async function activeAccountMiddleware(req: any, res: any, next: any) {
  try {
    const result = await pool.query("SELECT is_banned FROM users WHERE id=$1", [
      req.user.id,
    ]);
    if (!result.rows[0]) return res.sendStatus(401);
    if (result.rows[0].is_banned) {
      return res.status(403).json({ error: "This account is restricted" });
    }
    next();
  } catch (error) {
    next(error);
  }
}

export async function adminMiddleware(req: any, res: any, next: any) {
  try {
    const result = await pool.query("SELECT is_admin FROM users WHERE id=$1", [
      req.user.id,
    ]);
    if (!result.rows[0]?.is_admin) return res.sendStatus(403);
    next();
  } catch (error) {
    next(error);
  }
}
