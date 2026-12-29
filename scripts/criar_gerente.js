// Gera o SQL que cria a conta da Gerente (ou troca a senha dela, com --senha).
// Não acessa o banco e não grava nada: a senha é digitada aqui, sem aparecer, e só o código embaralhado (hash) vai para o SQL.
const crypto = require("crypto");
const readline = require("readline");
const { Writable } = require("stream");

const MIN_PASSWORD = 14;

function hashPassword(password) {
  return crypto.createHash("sha256").update(String(password)).digest("hex"); // igual ao login (netlify/functions/api.js)
}

function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function checkUsername(value) {
  const username = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new Error("Usuário inválido: use de 3 a 40 letras sem acento, números, ponto, hífen ou _.");
  return username;
}

function checkPassword(password, repeated) {
  if (password !== repeated) throw new Error("As senhas digitadas são diferentes.");
  // o login tira espaços do que é salvo pelo sistema; aqui eles são recusados para não confundir
  if (password !== password.trim()) throw new Error("A senha não pode começar nem terminar com espaço.");
  if (password.length < MIN_PASSWORD) throw new Error(`Use uma senha com pelo menos ${MIN_PASSWORD} caracteres.`);
  return password;
}

function createSql({ name, username, password, id = `gerente-${crypto.randomUUID()}` }) {
  const cleanName = String(name || "").trim();
  if (!cleanName) throw new Error("Informe o nome.");
  return `insert into public.profiles (id, name, username, password_hash, role, active)
values (${quote(id)}, ${quote(cleanName)}, ${quote(checkUsername(username))}, ${quote(hashPassword(password))}, 'gerente', true)
returning id, name, username, role;`;
}

function passwordSql({ username, password }) {
  return `update public.profiles set password_hash = ${quote(hashPassword(password))}, updated_at = now()
where username = ${quote(checkUsername(username))} and role = 'gerente'
returning id, name, username, role;  -- tem que voltar 1 linha`;
}

async function main() {
  if (!process.stdin.isTTY) throw new Error("Rode este comando direto no Terminal.");
  let hidden = false;
  const output = new Writable({ write(chunk, encoding, done) { if (!hidden) process.stdout.write(chunk, encoding); done(); } });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  rl.on("SIGINT", () => { process.stdout.write("\n"); process.exit(1); });
  const ask = question => new Promise(resolve => rl.question(question, resolve));
  const askHidden = question => new Promise(resolve => {
    process.stdout.write(question);
    hidden = true;
    rl.question("", answer => { hidden = false; process.stdout.write("\n"); resolve(answer); });
  });
  try {
    const changing = process.argv.includes("--senha");
    const name = changing ? "" : await ask("Nome da Gerente: ");
    const username = checkUsername(await ask("Usuário de login: "));
    const password = checkPassword(await askHidden(`Senha (mínimo ${MIN_PASSWORD} caracteres, não aparece na tela): `), await askHidden("Repita a senha: "));
    console.log("\nCole no SQL Editor do Supabase e execute:\n");
    console.log(changing ? passwordSql({ username, password }) : createSql({ name, username, password }));
  } finally {
    rl.close();
  }
}

module.exports = { createSql, passwordSql, checkPassword, checkUsername };

if (require.main === module) main().catch(error => { console.error(`\n${error.message}`); process.exit(1); });
