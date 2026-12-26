import crypto from "node:crypto";
import jwt from "jsonwebtoken";

export type TokenRole = "user" | "psychologist" | "scholar" | "admin";

export function signToken(sub: string, role: TokenRole, username?: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  const claims: Record<string, string> = { sub, role };
  if (username) claims.username = username;
  // admin sessions are short; people stay signed in for a month
  return jwt.sign(claims, secret, { expiresIn: role === "admin" ? "12h" : "30d" });
}

// format: scrypt$<salt hex>$<hash hex>
export function verifyPassword(password: string, stored: string): boolean {
  const [algo, salt, hash] = stored.split("$");
  if (algo !== "scrypt" || !salt || !hash) return false;
  const got = crypto.scryptSync(password, salt, 64);
  const want = Buffer.from(hash, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export function otpCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

export function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}
