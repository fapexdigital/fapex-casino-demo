// Contrato del wallet API del proveedor: firma HMAC-SHA256 del body crudo.
// Lo usan el server (para verificar), tools/mock-provider.mjs (para firmar) y
// los tests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WALLET_SECRET_FILE = 'wallet.secret';
export const CURRENCY = 'USD';
export const SIGNATURE_HEADER = 'x-signature';

// Se genera solo si no existe. 32 bytes en hex, permisos de dueño.
export function loadWalletSecret(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  } catch {
    /* todavía no existe: se genera abajo */
  }
  const secret = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, secret.toString('hex'), { mode: 0o600 });
  return secret;
}

export function signBody(secret, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

// timingSafeEqual necesita buffers del mismo largo: si no coincide el largo,
// comparamos igual contra un buffer basura para no filtrar información.
export function verifySignature(secret, rawBody, headerValue) {
  const provided = typeof headerValue === 'string' ? headerValue.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = Buffer.from(signBody(secret, rawBody), 'hex');
  const given = Buffer.from(provided, 'hex');
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

// Formato de respuesta del estándar: el saldo va como STRING de centavos.
export function okResponse(balanceCents, transactionId) {
  const out = { balance: String(balanceCents), currency: CURRENCY };
  if (transactionId !== undefined && transactionId !== null) out.transaction_id = transactionId;
  return out;
}

export function errorResponse(code, message) {
  return { error: { code, message } };
}
