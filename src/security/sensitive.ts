const SAFE_ENV_SUFFIXES = ['.example', '.sample', '.template', '.dist'];

const SENSITIVE_BASENAMES = new Set([
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  '.pypirc',
  '.pgpass',
  '.my.cnf',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

const SENSITIVE_NAMES = /^(secrets?|credentials?)\.(json|ya?ml|toml|ini|conf|txt)$/i;
const SENSITIVE_KEYS = /\.(pem|key|p12|pfx|jks|keystore)$/i;
const SERVICE_ACCOUNT = /(service[-_]?account|serviceaccount).*\.json$/i;
const SENSITIVE_DIRS = new Set(['.git', '.ssh', '.gnupg', '.aws']);

/**
 * Arquivos que podem conter credenciais e que, portanto, não devem ser lidos,
 * editados ou pesquisados pelas ferramentas de filesystem. Arquivos de
 * exemplo (.env.example etc.) continuam permitidos.
 */
export function isSensitiveRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((segment) => SENSITIVE_DIRS.has(segment))) return true;

  const base = segments[segments.length - 1] ?? '';
  if (/^\.env(\.|$)/.test(base)) {
    return !SAFE_ENV_SUFFIXES.some((suffix) => base.endsWith(suffix));
  }
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (SENSITIVE_NAMES.test(base) || SENSITIVE_KEYS.test(base) || SERVICE_ACCOUNT.test(base)) return true;
  return false;
}
