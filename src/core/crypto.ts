// Utilidades criptográficas via WebCrypto (Workers + Node 22+), zero dependências.
const enc = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
export function randomToken(bytes = 32): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}
export function randomId(): string { return crypto.randomUUID(); }

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

/** HMAC via WebCrypto (SHA-256 ou SHA-1 para compatibilidade com gateways legados como Kiwify). */
export async function hmacBytes(
  secret: string, payload: string, hash: "SHA-256" | "SHA-1" = "SHA-256",
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return new Uint8Array(sig);
}
export async function hmacHex(
  secret: string, payload: string, hash: "SHA-256" | "SHA-1" = "SHA-256",
): Promise<string> {
  return bytesToHex(await hmacBytes(secret, payload, hash));
}
export async function hmacBase64(
  secret: string, payload: string, hash: "SHA-256" | "SHA-1" = "SHA-256",
): Promise<string> {
  return bytesToBase64(await hmacBytes(secret, payload, hash));
}

/** Verifica se o valor já é um hash SHA-256 hex válido (evita double-hashing em CAPI). */
export function isSha256Hex(value: string | null | undefined): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value.trim());
}

/** Hash de PII para CAPI: normaliza (trim + lowercase) antes do SHA-256, preservando se já hasheado. */
export async function hashPii(value: string | null | undefined): Promise<string | null> {
  if (!value) return null;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return null;
  if (isSha256Hex(normalized)) return normalized;
  return sha256Hex(normalized);
}
export async function hashPhone(value: string | null | undefined): Promise<string | null> {
  if (!value) return null;
  const trimmed = String(value).trim().toLowerCase();
  if (isSha256Hex(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, "");
  return digits ? sha256Hex(digits) : null;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const s = String(email).trim();
  if (isSha256Hex(s)) return "hash:***" + s.slice(-6);
  const [user, domain] = s.split("@");
  if (!domain) return "***";
  return `${user.slice(0, 2)}***@${domain}`;
}

export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return `***-${digits.slice(-4)}`;
}

// PBKDF2-SHA256 para senhas (100k iterações; compatível com limite de CPU do Workers free
// para login esporádico — ver CLOUDFLARE_ARCHITECTURE.md).
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: 100_000, hash: "SHA-256" }, key, 256);
  return `pbkdf2$100000$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 1_000_000) return false;
  const salt = hexToBytes(parts[2]);
  if (salt.length < 8) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" }, key, 256);
  return timingSafeEqual(bytesToHex(new Uint8Array(bits)), parts[3]);
}

export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

// AES-GCM para segredos de integração (ex.: token Meta, segredo HMAC de webhook) com chave do ambiente.
async function aesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptSecret(plaintext: string, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource }, await aesKey(secret), enc.encode(plaintext));
  return `${bytesToHex(iv)}:${bytesToHex(new Uint8Array(cipher))}`;
}
export async function decryptSecret(payload: string, secret: string): Promise<string> {
  const [ivHex, cipherHex] = payload.split(":");
  if (!ivHex || !cipherHex) throw new Error("invalid_encrypted_payload");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: hexToBytes(ivHex) as BufferSource },
    await aesKey(secret),
    hexToBytes(cipherHex) as BufferSource);
  return new TextDecoder().decode(plain);
}
