import { randomBytes, createHash, createHmac, createCipheriv, createDecipheriv, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
let passwordJobs = 0;
const busy = () => Object.assign(new Error('Sign in is temporarily busy. Try again shortly.'), { status: 503 });
export const digest = value => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('hex');
export const validEmail = value => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
export const validPassword = value => typeof value === 'string' && value.length >= 12 && value.length <= 128;
async function derive(password, salt) {
  if (passwordJobs >= Number(process.env.PASSWORD_CONCURRENCY || 4)) throw busy();
  passwordJobs++;
  try { return await scrypt(password, salt, 64); } finally { passwordJobs--; }
}
export async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + (await derive(password, salt)).toString('hex');
}
export async function matches(password, stored) {
  const [salt, key] = stored.split(':');
  const actual = await derive(password, salt);
  const expected = Buffer.from(key, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function encryptionKey() {
  const key = process.env.ADMIN_MFA_KEY || '';
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Set ADMIN_MFA_KEY to a 32 byte hexadecimal key.');
  return Buffer.from(key, 'hex');
}
export function sealSecret(secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}
function openSecret(value) {
  const data = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}
export function base32(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0, result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { result += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}
export function verifyTotp(sealed, code, lastCounter) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !sealed) return null;
  const secret = openSecret(sealed);
  const current = Math.floor(Date.now() / 30000);
  for (const counter of [current, current - 1, current + 1]) {
    if (counter <= Number(lastCounter)) continue;
    const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(counter));
    const mac = createHmac('sha1', secret).update(bytes).digest();
    const offset = mac[mac.length - 1] & 15;
    const expected = String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return counter;
  }
  return null;
}
