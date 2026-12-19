/**
 * Genera el hash de la contraseña de AulaRec para el .env del servidor.
 * Uso: npm run hash-password
 * Pide la contraseña dos veces sin mostrarla y escribe solo el hash.
 * La contraseña en claro no se guarda en ningún sitio.
 */
import { hashPassword } from '../server/index.mjs';

function askHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      // Entrada por tubería (scripts): lee una línea.
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => (data += c));
      process.stdin.on('end', () => resolve(data.split('\n')[0] || ''));
      return;
    }
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\n' || ch === '\r' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const password = await askHidden('Contraseña para AulaRec: ');
if (!password || password.length < 8) {
  console.error('Usa una contraseña de al menos 8 caracteres.');
  process.exit(1);
}
if (process.stdin.isTTY) {
  const again = await askHidden('Repítela: ');
  if (again !== password) {
    console.error('Las contraseñas no coinciden.');
    process.exit(1);
  }
}
console.log('\nPega esta línea en el .env del servidor:\n');
console.log(`AULAREC_PASSWORD_HASH=${await hashPassword(password)}`);
