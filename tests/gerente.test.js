const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

// Base própria e descartável: não toca em local-data/ nem no Supabase.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "gerente-"));
process.env.LOCAL_MODE = "1";
process.env.LOCAL_DATA_DIR = DATA;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const profile = (id, role) => ({ id, name: id, username: id, password_hash: hash("x"), role, active: true });
fs.writeFileSync(path.join(DATA, "db.json"), JSON.stringify({
  profiles: [profile("coord", "admin"), profile("chefe", "gerente"), profile("nutri", "nutritionist"), profile("adm", "adm")],
  routes: [{ id: "route-gre-centro", name: "GRE CENTRO" }],
  schools: [{ id: "s1", row_number: 5, code: null, name: "ESCOLA 1", short_name: "ESCOLA 1", route_id: "route-gre-centro", company: "", address: "", active: true }],
  nutritionist_schools: [{ profile_id: "nutri", school_id: "s1" }],
  cards: [{ id: "card10", number: 10, label: "CARD 10", description: "", price: 5, column_number: 10, active: true }],
  settings: [{ key: "app", value: { currentMonth: "2026-12", reasons: [], workingDaysByMonth: {} } }]
}));

const { handler } = require("../netlify/functions/api");
const modulesApi = require("../local/modules-api");
const { localStore } = require("../local/local-supabase");
const { createSql, passwordSql, checkPassword, checkUsername } = require("../scripts/criar_gerente");
process.on("exit", () => fs.rmSync(DATA, { recursive: true, force: true })); // depois da gravação final da base

async function login(username) {
  const result = await handler({ httpMethod: "POST", path: "/api/login", headers: {}, body: JSON.stringify({ username, password: "x" }) });
  const body = JSON.parse(result.body);
  return { user: body.user, headers: { authorization: `Bearer ${body.token}` } };
}
async function core(session, method, action, body, extra = {}) {
  const result = await handler({ httpMethod: method, path: `/api/${action}`, headers: { ...session.headers, ...extra }, queryStringParameters: {}, body: body && JSON.stringify(body) });
  return { status: result.statusCode, body: JSON.parse(result.body) };
}
const mod = (session, method, route, body, extra = {}) =>
  modulesApi.handleModules({ method, pathname: `/api/m/${route}`, headers: { ...session.headers, ...extra }, body: body && JSON.stringify(body) });
const EDIT = { "x-modo-edicao": "1" };
const audits = () => localStore().audit_logs;

test("gerente vê tudo como a coordenação e recebe a lista de Merendas", async () => {
  const boss = await login("chefe");
  assert.equal(boss.user.role, "gerente");
  const { body } = await core(boss, "GET", "data");
  assert.equal(body.currentUser.role, "gerente");
  assert.equal(body.schools.length, 1);
  assert.deepEqual(body.unidades, [{ id: "salvador", name: "Salvador" }]);
  const modules = await mod(boss, "GET", "state");
  assert.equal(modules.status, 200);
  assert.equal(modules.body.ownSchoolIds, null);
});

test("a conta da gerente não aparece para ninguém e não pode ser criada nem alterada pelo sistema", async () => {
  const coord = await login("coord");
  const { body: db } = await core(coord, "GET", "data");
  assert.equal(db.unidades, undefined);
  assert.ok(!db.users.some(user => user.id === "chefe"));
  const before = JSON.stringify(localStore().profiles.find(item => item.id === "chefe"));
  const attempt = async user => (await core(coord, "POST", "save", { ...db, users: [...db.users, user] })).status;
  assert.equal(await attempt({ id: "chefe", name: "X", username: "outro", password: "nova", role: "admin" }), 403);
  assert.equal(await attempt({ id: "chefe", name: "X", username: "outro", active: false, role: "nutritionist" }), 403);
  assert.equal(await attempt({ id: "novo", name: "X", username: "novo", password: "nova", role: "gerente" }), 403);
  assert.equal(await attempt({ id: "novo", name: "X", username: " Chefe ", password: "nova", role: "adm" }), 409);
  assert.equal((await core(coord, "POST", "save", db)).status, 200);
  assert.equal(JSON.stringify(localStore().profiles.find(item => item.id === "chefe")), before);
  assert.ok(!localStore().profiles.some(item => item.id === "novo"));
  assert.ok(!JSON.stringify((await mod(coord, "GET", "state")).body.people).includes("chefe"));
});

test("sem habilitar a edição o servidor recusa gravar, mas exporta", async () => {
  const boss = await login("chefe");
  const { body: db } = await core(boss, "GET", "data");
  const count = audits().length;
  assert.equal((await core(boss, "POST", "save", db)).status, 403);
  assert.equal((await mod(boss, "POST", "gas/prices", { prices: {} })).status, 403);
  assert.equal((await mod(boss, "POST", "supervision/delete", { id: "x" })).status, 403);
  assert.equal(audits().length, count);
  assert.equal((await mod(boss, "POST", "exports/km", { month: "2026-12" })).status, 200);
});

test("com a edição habilitada grava, e o registro diz o que mudou sem guardar a senha", async () => {
  const boss = await login("chefe");
  const { body: db } = await core(boss, "GET", "data");
  db.cards[0].price = 7;
  db.users.find(user => user.id === "nutri").password = "segredo-novo";
  assert.equal((await core(boss, "POST", "save", db, EDIT)).status, 200);
  assert.equal(localStore().cards[0].price, 7);
  assert.equal(localStore().profiles.find(item => item.id === "chefe").role, "gerente");
  const saved = audits().at(-1);
  assert.equal(saved.actor_id, "chefe");
  assert.equal(saved.details.role, "gerente");
  assert.deepEqual(saved.details.alteracoes, [
    { tipo: "usuario", id: "nutri", nome: "nutri", campos: { senha: "alterada" } },
    { tipo: "card", id: "card10", nome: "CARD 10", campos: { price: { de: 5, para: 7 } } }
  ]);
  assert.ok(!JSON.stringify(audits()).includes("segredo-novo"));

  const event = await mod(boss, "POST", "training/save", { month: "2026-12", theme: "Boas Práticas", deadline: "2026-12-30" }, EDIT);
  assert.equal(event.status, 200);
  assert.equal(audits().at(-1).entity, "modulos/training/save");
  assert.equal(audits().at(-1).details.dados.theme, "Boas Práticas");
  // etapas da nutricionista continuam só dela
  assert.equal((await mod(boss, "POST", "training/submit", { month: "2026-12" }, EDIT)).status, 403);
});

test("a coordenação continua gravando sem o modo de edição", async () => {
  const coord = await login("coord");
  const { body: db } = await core(coord, "GET", "data");
  assert.equal((await core(coord, "POST", "save", db)).status, 200);
  assert.equal((await mod(coord, "POST", "training/delete", { month: "2026-12" })).status, 200);
});

test("SQL da conta: só o hash, aspas protegidas e senha longa", () => {
  const sql = createSql({ name: "D'Ávila", username: "Maria.Gerente", password: "uma senha bem longa" });
  assert.ok(sql.includes("'D''Ávila'") && sql.includes("'maria.gerente'") && sql.includes(hash("uma senha bem longa")));
  assert.ok(!sql.includes("uma senha bem longa"));
  assert.ok(passwordSql({ username: "maria.gerente", password: "y" }).includes("role = 'gerente'"));
  assert.throws(() => checkPassword("curta", "curta"));
  assert.throws(() => checkPassword("uma senha bem longa", "outra senha bem longa"));
  assert.throws(() => checkUsername("a' or 1=1"));
});
