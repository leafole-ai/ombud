import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const VERSION = 'v1';
const AAD = Buffer.from('diamind:provider-api-key:v1', 'utf8');

/**
 * Cofre local para chaves de API.
 *
 * As chaves são cifradas com AES-256-GCM usando uma chave mestra aleatória
 * mantida em `data/.diamind.key` (permissão 0600 em POSIX). Isso evita texto
 * puro no SQLite, na saída da CLI, em URLs e em logs. Limitação importante: a
 * chave mestra fica no mesmo host; quem tiver acesso irrestrito ao sistema de
 * arquivos do usuário e ao processo consegue decifrar os valores. Para
 * proteção equivalente a um cofre de sistema operacional seria necessário
 * integrar keychain/DPAPI (fora do escopo do MVP).
 */
export class SecretBox {
  private readonly key: Buffer;

  constructor(keyPath: string) {
    this.key = loadOrCreateKey(keyPath);
  }

  encrypt(plainText: string): string {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(ALGORITHM, this.key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
  }

  decrypt(payload: string): string {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== VERSION) {
      throw new Error('Formato de segredo inválido.');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv(ALGORITHM, this.key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

function loadOrCreateKey(keyPath: string): Buffer {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  if (fs.existsSync(keyPath)) {
    const key = fs.readFileSync(keyPath);
    if (key.length !== KEY_BYTES) {
      throw new Error(`Chave mestra inválida em ${keyPath}. Remova o arquivo apenas se aceitar perder as chaves de API salvas.`);
    }
    return key;
  }

  const key = crypto.randomBytes(KEY_BYTES);
  try {
    fs.writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return loadOrCreateKey(keyPath);
    }
    throw error;
  }
  return key;
}
