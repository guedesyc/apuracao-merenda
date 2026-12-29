const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");
const WebSocket = require("ws");
const { createClient } = require("@supabase/supabase-js");

const ROOT = process.cwd();
const TEMPLATE = path.join(ROOT, "data", "templates", "Pasta1.xlsx");
const DEMO_DATA = path.join(ROOT, "public", "demo-data.json");

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body)
  };
}

function parseBody(event) {
  if (!event.body) return {};
  return JSON.parse(event.body);
}

function isLocalMode() {
  return process.env.LOCAL_MODE === "1" || !process.env.SUPABASE_URL;
}

function supabase() {
  if (isLocalMode()) return require("../../local/local-supabase").createLocalClient();
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY na hospedagem.");
  return createClient(url, key, {
    auth: { persistSession: false },
    realtime: { transport: WebSocket }
  });
}

function secret() {
  return process.env.SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "dev-secret";
}

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

function hashPassword(password) {
  return crypto.createHash("sha256").update(String(password)).digest("hex");
}

function routeId(name) {
  return `route-${String(name || "sem-rota")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "sem-rota"}`;
}

function createToken(user) {
  const payload = base64url(JSON.stringify({
    sub: user.id,
    role: user.role,
    exp: Date.now() + 1000 * 60 * 60 * 12
  }));
  const signature = crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyToken(event) {
  const header = event.headers.authorization || event.headers.Authorization || "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (Date.now() > data.exp) return null;
  return data;
}

// Perfil "gerente": criado só pelo banco (scripts/criar_gerente.js). Trabalha com os poderes da coordenação,
// entra em modo de visualização e só grava com a edição habilitada na tela (cabeçalho X-Modo-Edicao: 1).
// A coordenação não vê essa conta nem consegue criá-la ou alterá-la.
const GERENTE = "gerente";

// Merendas Escolares que a Gerente pode escolher. Por enquanto só Salvador está ativa.
const UNIDADES_ATIVAS = [{ id: "salvador", name: "Salvador" }];

function effectiveActor(profile) {
  if (!profile || profile.role !== GERENTE) return profile || null;
  return { ...profile, role: "admin", gerente: true };
}

function assertEditingEnabled(actor, headers = {}) {
  if (!actor?.gerente || String(headers["x-modo-edicao"] || headers["X-Modo-Edicao"] || "") === "1") return;
  const error = new Error("Modo de visualização: habilite a edição para alterar.");
  error.statusCode = 403;
  throw error;
}

async function actorFromEvent(client, event) {
  const token = verifyToken(event);
  if (!token) return null;
  const { data, error } = await client.from("profiles").select("*").eq("id", token.sub).eq("active", true).maybeSingle();
  if (error) throw error;
  return effectiveActor(data);
}

async function logAudit(client, actor, action, entity, entityId, details = {}) {
  const { error } = await client.from("audit_logs").insert({
    actor_id: actor?.id || null,
    action,
    entity,
    entity_id: entityId || null,
    details: actor?.gerente ? { ...details, role: GERENTE, name: actor.name } : details
  });
  if (error && actor?.gerente) console.error("[registro] alteração da Gerente não registrada:", error.message);
}

// O que mudou num salvamento de Configurações/Painel, para o registro da Gerente (senha nunca é registrada).
function describeStateChanges(before, after) {
  const changes = [];
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const compare = (kind, previous, next, fields) => {
    const byId = new Map((previous || []).map(item => [item.id, item]));
    for (const item of next || []) {
      const old = byId.get(item.id);
      const fieldsChanged = {};
      for (const [field, read] of Object.entries(fields)) {
        const from = old ? read(old) : null;
        const to = read(item);
        if (!same(from, to)) fieldsChanged[field] = { de: from ?? null, para: to ?? null };
      }
      if (kind === "usuario" && String(item.password || "").trim()) fieldsChanged.senha = "alterada";
      if (Object.keys(fieldsChanged).length) changes.push({ tipo: kind, id: item.id, nome: item.shortName || item.name || item.label || "", campos: fieldsChanged });
    }
  };
  const plain = names => Object.fromEntries(names.map(name => [name, item => item[name]]));
  compare("usuario", before.users, after.users, { ...plain(["name", "username", "role"]), active: item => item.active !== false });
  compare("escola", before.schools, after.schools, {
    ...plain(["name", "shortName", "route", "company", "address"]),
    active: item => item.active !== false,
    nutritionistIds: item => [...(item.nutritionistIds || [])].sort()
  });
  compare("card", before.cards, after.cards, { ...plain(["number", "label", "description", "column"]), price: item => Number(item.price || 0) });
  const keys = new Set([...Object.keys(before.settings || {}), ...Object.keys(after.settings || {})]);
  for (const key of keys) {
    if (!same(before.settings?.[key], after.settings?.[key])) changes.push({ tipo: "ajuste", id: key, de: before.settings?.[key] ?? null, para: after.settings?.[key] ?? null });
  }
  return changes;
}

async function selectAll(client, table, columns = "*") {
  const { data, error } = await client.from(table).select(columns);
  if (error) throw error;
  return data || [];
}

async function selectEntriesPaged(client, actor, { columns = "*, entry_items(card_id, quantity)", months = null } = {}) {
  const pageSize = 1000;
  const rows = [];
  let from = 0;

  while (true) {
    let query = client
      .from("entries")
      .select(columns)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (actor.role !== "admin") query = query.eq("nutritionist_id", actor.id);
    if (months) query = query.in("month", months);

    const { data, error } = await query;
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
    from += pageSize;
  }

  return rows;
}

async function ensureSeeded(client) {
  const { count, error } = await client.from("profiles").select("id", { count: "exact", head: true });
  if (error) throw error;
  if (count && count > 0) return;
  const seed = JSON.parse(fs.readFileSync(DEMO_DATA, "utf8"));
  await saveRelationalState(client, { id: "seed", role: "admin", name: "Seed" }, seed, { seed: true });
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    password: "",
    role: user.gerente ? GERENTE : user.role,
    active: user.active
  };
}

// options.months: só os lançamentos desses meses (atualização leve do Painel); sem isso, todo o histórico.
async function loadRelationalState(client, actor, options = {}) {
  await ensureSeeded(client);

  const [
    profiles,
    routes,
    cards,
    settingsRows,
    assignments,
    closures,
    exportsRows
  ] = await Promise.all([
    selectAll(client, "profiles"),
    selectAll(client, "routes"),
    selectAll(client, "cards"),
    selectAll(client, "settings"),
    selectAll(client, "nutritionist_schools"),
    selectAll(client, "monthly_closures"),
    selectAll(client, "exports")
  ]);

  const routeById = new Map(routes.map(route => [route.id, route.name]));
  const profileById = new Map(profiles.map(profile => [profile.id, profile]));
  const assignmentsBySchool = new Map();
  for (const item of assignments) {
    if (!assignmentsBySchool.has(item.school_id)) assignmentsBySchool.set(item.school_id, []);
    assignmentsBySchool.get(item.school_id).push(item.profile_id);
  }

  let schoolsQuery = client.from("schools").select("*").order("row_number", { ascending: true });
  if (actor.role !== "admin") {
    const ownSchoolIds = assignments.filter(item => item.profile_id === actor.id).map(item => item.school_id);
    schoolsQuery = ownSchoolIds.length ? schoolsQuery.in("id", ownSchoolIds) : schoolsQuery.eq("id", "__none__");
  }
  const { data: schoolsData, error: schoolsError } = await schoolsQuery;
  if (schoolsError) throw schoolsError;
  const entriesData = await selectEntriesPaged(client, actor, { months: options.months || null });
  if (actor.role !== "admin") {
    // Troca de responsável: no mês corrente, a nutricionista vê o que já foi lançado nas escolas que estão
    // com ela hoje, mesmo que outra pessoa tenha lançado (o lançamento continua com o nome de quem lançou).
    const currentMonth = settingsRows.find(row => row.key === "app")?.value?.currentMonth || "";
    const ownSchoolIds = assignments.filter(item => item.profile_id === actor.id).map(item => item.school_id);
    if (currentMonth && ownSchoolIds.length && (!options.months || options.months.includes(currentMonth))) {
      entriesData.push(...await selectSchoolEntriesFromOthers(client, actor, ownSchoolIds, currentMonth));
    }
  }

  const settings = settingsRows.find(row => row.key === "app")?.value || { currentMonth: "2026-07", reasons: ["Sem aula", "Segurança", "Greve", "Feriado", "Outro"], workingDaysByMonth: { "2026-07": 22 } };

  return {
    version: 2,
    currentUser: publicUser(actor),
    ...(actor.gerente ? { unidade: UNIDADES_ATIVAS[0].id, unidades: UNIDADES_ATIVAS } : {}),
    createdAt: "",
    updatedAt: new Date().toISOString(),
    settings,
    cards: cards
      .filter(card => card.active !== false)
      .sort((a, b) => a.number - b.number)
      .map(card => ({
        id: card.id,
        number: card.number,
        label: card.label,
        description: card.description || "",
        price: Number(card.price || 0),
        column: card.column_number
      })),
    schools: (schoolsData || []).map(school => ({
      id: school.id,
      row: school.row_number,
      name: school.name,
      shortName: school.short_name,
      route: routeById.get(school.route_id) || "SEM ROTA",
      company: school.company || "",
      address: school.address || "",
      active: school.active,
      nutritionistIds: assignmentsBySchool.get(school.id) || []
    })),
    users: actor.role === "admin"
      ? profiles.filter(profile => profile.role !== GERENTE).map(publicUser)
      : [publicUser(actor)],
    entries: entriesData
      .map(entry => ({
        id: entry.id,
        date: entry.entry_date,
        month: entry.month,
        schoolId: entry.school_id,
        nutritionistId: entry.nutritionist_id,
        nutritionistName: profileById.get(entry.nutritionist_id)?.name || "",
        status: entry.status,
        reason: entry.reason || "",
        notes: entry.notes || "",
        quantities: Object.fromEntries((entry.entry_items || []).map(item => [item.card_id, Number(item.quantity)])),
        updatedAt: entry.updated_at
      })),
    closures: closures
      .filter(item => actor.role === "admin" || item.nutritionist_id === actor.id)
      .map(item => ({
        id: item.id,
        month: item.month,
        nutritionistId: item.nutritionist_id,
        nutritionistName: item.nutritionist_name,
        status: item.status,
        expected: item.expected,
        complete: item.complete,
        pending: item.pending,
        test: item.test,
        sentAt: item.sent_at,
        updatedAt: item.updated_at
      })),
    exports: actor.role === "admin"
      ? exportsRows.map(item => ({ id: item.id, month: item.month, filename: item.filename, rows: item.rows, createdAt: item.created_at }))
      : []
  };
}

async function replaceRows(client, table, rows, conflictTarget) {
  if (!rows.length) return;
  const { error } = await client.from(table).upsert(rows, { onConflict: conflictTarget });
  if (error) throw error;
}

function profileRowsFromDb(db, existingProfiles) {
  const existingById = new Map(existingProfiles.map(profile => [profile.id, profile]));
  const reservedNames = new Set(existingProfiles.filter(profile => profile.role === GERENTE).map(profile => String(profile.username).trim().toLowerCase()));
  const refuse = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
  return (db.users || []).map(user => {
    const existing = existingById.get(user.id);
    if (user.role === GERENTE || existing?.role === GERENTE) refuse(403, "Este perfil não pode ser criado nem alterado pelo sistema.");
    if (reservedNames.has(String(user.username || "").trim().toLowerCase())) refuse(409, `O usuário "${user.username}" já está em uso. Escolha outro.`);
    const password = String(user.password || "").trim();
    return {
      id: user.id,
      name: user.name,
      username: user.username,
      password_hash: password ? hashPassword(password) : existing?.password_hash || hashPassword("123"),
      role: user.role,
      active: user.active !== false,
      updated_at: new Date().toISOString()
    };
  });
}

function routeRowsFromDb(db) {
  const names = [...new Set((db.schools || []).map(school => school.route || "SEM ROTA"))];
  return names.map(name => ({ id: routeId(name), name }));
}

function schoolRowsFromDb(db) {
  return (db.schools || []).map(school => ({
    id: school.id,
    row_number: school.row,
    code: String(school.name || "").includes(" - ") ? String(school.name).split(" - ", 1)[0] : null,
    name: school.name,
    short_name: school.shortName || school.name,
    route_id: routeId(school.route || "SEM ROTA"),
    company: school.company || "",
    address: school.address || "",
    active: school.active !== false,
    updated_at: new Date().toISOString()
  }));
}

function cardRowsFromDb(db) {
  return (db.cards || []).map(card => ({
    id: card.id,
    number: card.number,
    label: card.label,
    description: card.description || "",
    price: card.price || 0,
    column_number: card.column,
    active: true
  }));
}

function entryRowsFromDb(db, actor) {
  return (db.entries || [])
    .filter(entry => actor.role === "admin" || entry.nutritionistId === actor.id)
    .map(entry => ({
      id: entry.id,
      entry_date: entry.date,
      month: entry.month || String(entry.date || "").slice(0, 7),
      school_id: entry.schoolId,
      nutritionist_id: entry.nutritionistId,
      status: entry.status,
      reason: entry.reason || "",
      notes: entry.notes || "",
      updated_at: new Date().toISOString()
    }));
}

function entryItemRowsFromDb(db, actor) {
  const rows = [];
  for (const entry of db.entries || []) {
    if (actor.role !== "admin" && entry.nutritionistId !== actor.id) continue;
    for (const [cardId, quantity] of Object.entries(entry.quantities || {})) {
      if (quantity === "" || quantity === null || quantity === undefined) continue;
      rows.push({ entry_id: entry.id, card_id: cardId, quantity: Number(String(quantity).replace(",", ".")) || 0 });
    }
  }
  return rows;
}

function entriesForActorState(entries, actor) {
  if (actor.role === "admin") return entries || [];
  return (entries || []).filter(entry => entry.nutritionist_id === actor.id);
}

// Lançamentos de outras nutricionistas nas escolas informadas, num mês (troca de responsável).
async function selectSchoolEntriesFromOthers(client, actor, schoolIds, month, columns = "*, entry_items(card_id, quantity)") {
  const rows = [];
  for (let index = 0; index < schoolIds.length; index += 100) {
    const { data, error } = await client
      .from("entries")
      .select(columns)
      .in("school_id", schoolIds.slice(index, index + 100))
      .eq("month", month)
      .neq("nutritionist_id", actor.id);
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

// Antes de gravar: um lançamento de outra nutricionista só pode ser assumido se a escola está hoje com quem
// grava e se é do mês corrente. Um dia novo que já tem lançamento de outra pessoa reaproveita esse lançamento
// (assim o mesmo dia da mesma escola nunca é contado duas vezes).
async function adoptSchoolEntries(client, actor, db) {
  const own = (db.entries || []).filter(entry => entry.nutritionistId === actor.id);
  if (!own.length) return db;
  const [{ data: settingsRow, error: settingsError }, { data: assignmentRows, error: assignmentError }] = await Promise.all([
    client.from("settings").select("value").eq("key", "app").maybeSingle(),
    client.from("nutritionist_schools").select("school_id").eq("profile_id", actor.id)
  ]);
  if (settingsError) throw settingsError;
  if (assignmentError) throw assignmentError;
  const currentMonth = settingsRow?.value?.currentMonth || "";
  const ownSchools = new Set((assignmentRows || []).map(row => row.school_id));

  const ids = own.map(entry => entry.id).filter(Boolean);
  const byId = new Map();
  for (let index = 0; index < ids.length; index += 200) {
    const { data, error } = await client
      .from("entries")
      .select("id, entry_date, month, school_id, nutritionist_id")
      .in("id", ids.slice(index, index + 200))
      .neq("nutritionist_id", actor.id);
    if (error) throw error;
    for (const row of data || []) byId.set(row.id, row);
  }
  for (const entry of own) {
    const other = byId.get(entry.id);
    if (!other) continue;
    if (!(other.month === currentMonth && ownSchools.has(other.school_id) && other.school_id === entry.schoolId && other.entry_date === entry.date)) {
      const error = new Error("Este lançamento é de outra nutricionista e não pode ser alterado.");
      error.statusCode = 403;
      throw error;
    }
  }

  const candidates = own.filter(entry => !byId.has(entry.id) && entry.month === currentMonth && ownSchools.has(entry.schoolId));
  if (!candidates.length) return db;
  const schoolIds = [...new Set(candidates.map(entry => entry.schoolId))];
  const others = await selectSchoolEntriesFromOthers(client, actor, schoolIds, currentMonth, "id, entry_date, school_id, nutritionist_id");
  const otherByDay = new Map(others.map(row => [`${row.entry_date}:${row.school_id}`, row]));
  return {
    ...db,
    entries: (db.entries || []).map(entry => {
      if (entry.nutritionistId !== actor.id || byId.has(entry.id)) return entry;
      if (!(entry.month === currentMonth && ownSchools.has(entry.schoolId))) return entry;
      const other = otherByDay.get(`${entry.date}:${entry.schoolId}`);
      return other ? { ...entry, id: other.id } : entry;
    })
  };
}

async function selectApuracoesPage(client, actor, { page = 1, pageSize = 50, nutritionistId = "", date = "", route = "" } = {}) {
  if (actor.role !== "admin") {
    const error = new Error("Apenas a coordenação pode consultar as apurações.");
    error.statusCode = 403;
    throw error;
  }

  const [profiles, routes, schools] = await Promise.all([
    selectAll(client, "profiles", "id, name, role"),
    selectAll(client, "routes", "id, name"),
    selectAll(client, "schools", "id, name, short_name, route_id")
  ]);
  const routeById = new Map(routes.map(item => [item.id, item.name]));
  const schoolById = new Map(schools.map(item => [item.id, item]));
  const profileById = new Map(profiles.map(item => [item.id, item]));
  let schoolIds = schools.map(item => item.id);

  if (route) {
    schoolIds = schools.filter(item => routeById.get(item.route_id) === route).map(item => item.id);
    if (!schoolIds.length) return { entries: [], total: 0, page, pageSize };
  }

  const from = (page - 1) * pageSize;
  let query = client
    .from("entries")
    .select("id, entry_date, month, school_id, nutritionist_id, status, reason, notes, updated_at, entry_items(card_id, quantity)", { count: "exact" })
    .in("school_id", schoolIds)
    .order("entry_date", { ascending: false })
    .order("updated_at", { ascending: false })
    .range(from, from + pageSize - 1);
  if (nutritionistId) query = query.eq("nutritionist_id", nutritionistId);
  if (date) query = query.eq("entry_date", date);

  const { data, count, error } = await query;
  if (error) throw error;
  return {
    page,
    pageSize,
    total: count || 0,
    entries: (data || []).map(entry => {
      const school = schoolById.get(entry.school_id);
      return {
        id: entry.id,
        date: entry.entry_date,
        month: entry.month,
        schoolId: entry.school_id,
        schoolName: school?.short_name || school?.name || entry.school_id,
        schoolRoute: routeById.get(school?.route_id) || "SEM ROTA",
        nutritionistId: entry.nutritionist_id,
        nutritionistName: profileById.get(entry.nutritionist_id)?.name || "",
        status: entry.status,
        reason: entry.reason || "",
        notes: entry.notes || "",
        quantities: Object.fromEntries((entry.entry_items || []).map(item => [item.card_id, Number(item.quantity)])),
        updatedAt: entry.updated_at
      };
    })
  };
}

function entryIdentityKey(entry) {
  const date = entry?.date || entry?.entry_date || "";
  const schoolId = entry?.schoolId || entry?.school_id || "";
  const nutritionistId = entry?.nutritionistId || entry?.nutritionist_id || "";
  return `${date}:${schoolId}:${nutritionistId}`;
}

function reconcileEntriesWithExisting(incomingEntries, existingEntries, nutritionistId) {
  const existingByKey = new Map((existingEntries || [])
    .map(entry => [entryIdentityKey(entry), entry]));
  const reconciledByKey = new Map();

  for (const entry of incomingEntries || []) {
    if (entry.nutritionistId !== nutritionistId) continue;
    const key = entryIdentityKey(entry);
    const existing = existingByKey.get(key);
    reconciledByKey.set(key, existing ? { ...entry, id: existing.id } : entry);
  }

  return [
    ...(incomingEntries || []).filter(entry => entry.nutritionistId !== nutritionistId),
    ...reconciledByKey.values()
  ];
}

async function reconcileEntryIds(client, actor, db) {
  const existingEntries = await selectEntriesPaged(client, actor, { columns: "id, entry_date, school_id, nutritionist_id" });
  return {
    ...db,
    entries: reconcileEntriesWithExisting(db.entries, existingEntries || [], actor.id)
  };
}

function isEntryIdentityConflict(error) {
  return error?.code === "23505"
    && String(error.message || "").includes("entries_entry_date_school_id_nutritionist_id_key");
}

async function upsertNutritionistEntries(client, actor, db) {
  let reconciledDb = await reconcileEntryIds(client, actor, db);
  try {
    await replaceRows(client, "entries", entryRowsFromDb(reconciledDb, actor), "id");
  } catch (error) {
    if (!isEntryIdentityConflict(error)) throw error;
    reconciledDb = await reconcileEntryIds(client, actor, reconciledDb);
    await replaceRows(client, "entries", entryRowsFromDb(reconciledDb, actor), "id");
  }
  return reconciledDb;
}

function hasValidQuantities(entry) {
  if (!entry || entry.status === "not_served") return false;
  const quantities = entry.quantities;
  if (!quantities || typeof quantities !== "object" || Array.isArray(quantities)) return false;
  const values = Object.values(quantities);
  if (!values.length) return false;
  return values.every(value => {
    if (value === "" || value === null || value === undefined) return false;
    return Number.isFinite(Number(String(value).replace(",", ".")));
  });
}

function comparableEntry(entry) {
  const quantities = entry.quantities || Object.fromEntries((entry.entry_items || []).map(item => [item.card_id, item.quantity]));
  return {
    date: entry.date || entry.entry_date || "",
    status: entry.status || "",
    reason: entry.reason || "",
    notes: entry.notes || "",
    quantities: Object.fromEntries(Object.entries(quantities)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([cardId, quantity]) => [cardId, Number(quantity) || 0]))
  };
}

async function assertFinalizedMonthsUnchanged(client, actor, db) {
  if (actor.role === "admin") return;
  const { data: finalizedClosures, error: closuresError } = await client
    .from("monthly_closures")
    .select("month")
    .eq("nutritionist_id", actor.id)
    .eq("status", "sent");
  if (closuresError) throw closuresError;
  const finalizedMonths = new Set((finalizedClosures || []).map(item => item.month));
  if (!finalizedMonths.size) return;

  for (const month of finalizedMonths) {
    const incomingClosure = (db.closures || []).find(item => item.month === month && item.nutritionistId === actor.id);
    if (!incomingClosure || incomingClosure.status !== "sent") {
      const error = new Error(`A competência ${month} já foi encerrada e não pode mais ser alterada.`);
      error.statusCode = 409;
      throw error;
    }
  }

  const existingEntries = await selectEntriesPaged(client, actor, {
    columns: "id, entry_date, month, status, reason, notes, entry_items(card_id, quantity)",
    months: [...finalizedMonths]
  });

  for (const month of finalizedMonths) {
    const current = new Map((existingEntries || [])
      .filter(entry => entry.month === month)
      .map(entry => [entry.id, comparableEntry(entry)]));
    const incoming = new Map((db.entries || [])
      .filter(entry => entry.nutritionistId === actor.id)
      .filter(entry => (entry.month || String(entry.date || "").slice(0, 7)) === month)
      .filter(entry => entry.id)
      .map(entry => [entry.id, comparableEntry(entry)]));
    if (current.size !== incoming.size || [...current].some(([id, value]) => JSON.stringify(value) !== JSON.stringify(incoming.get(id)))) {
      const error = new Error(`A competência ${month} já foi encerrada e não pode mais ser alterada.`);
      error.statusCode = 409;
      throw error;
    }
  }
}

async function entryIdsWithChangedQuantities(client, actor, db) {
  const existingEntries = await selectEntriesPaged(client, actor, { columns: "id, entry_items(card_id, quantity)" });
  const existingById = new Map((existingEntries || []).map(entry => [entry.id, entry]));

  return (db.entries || [])
    .filter(entry => entry.nutritionistId === actor.id && entry.id)
    .filter(entry => {
      const existing = existingById.get(entry.id);
      if (entry.status === "not_served") return Boolean(existing?.entry_items?.length);
      if (!hasValidQuantities(entry)) return false;
      const currentQuantities = comparableEntry(existing || {}).quantities;
      const incomingQuantities = comparableEntry(entry).quantities;
      return JSON.stringify(currentQuantities) !== JSON.stringify(incomingQuantities);
    })
    .map(entry => entry.id);
}

function closureRowsFromDb(db, actor) {
  return (db.closures || [])
    .filter(item => actor.role === "admin" || item.nutritionistId === actor.id)
    .map(item => ({
      id: item.id,
      month: item.month,
      nutritionist_id: item.nutritionistId,
      nutritionist_name: item.nutritionistName,
      status: item.status,
      expected: item.expected || 0,
      complete: item.complete || 0,
      pending: item.pending || 0,
      test: Boolean(item.test),
      sent_at: item.sentAt || null,
      updated_at: new Date().toISOString()
    }));
}

async function saveRelationalState(client, actor, db, options = {}) {
  if (actor.role === "admin") {
    const existingProfiles = await selectAll(client, "profiles");
    await replaceRows(client, "profiles", profileRowsFromDb(db, existingProfiles), "id");
    await replaceRows(client, "routes", routeRowsFromDb(db), "id");
    await replaceRows(client, "schools", schoolRowsFromDb(db), "id");
    await replaceRows(client, "cards", cardRowsFromDb(db), "id");
    const schoolIds = (db.schools || []).map(school => school.id).filter(Boolean);
    if (schoolIds.length) await client.from("nutritionist_schools").delete().in("school_id", schoolIds);
    const assignmentRows = [];
    for (const school of db.schools || []) {
      for (const profileId of school.nutritionistIds || []) assignmentRows.push({ school_id: school.id, profile_id: profileId });
    }
    await replaceRows(client, "nutritionist_schools", assignmentRows, "profile_id,school_id");
    await client.from("settings").upsert({ key: "app", value: db.settings || {}, updated_at: new Date().toISOString() }, { onConflict: "key" });
  }

  if (actor.role === "admin") {
    if (options.seed) {
      await client.from("entry_items").delete().neq("entry_id", "__never__");
      await client.from("entries").delete().neq("id", "__never__");
      await client.from("monthly_closures").delete().neq("id", "__never__");
      await replaceRows(client, "entries", entryRowsFromDb(db, actor), "id");
      await replaceRows(client, "entry_items", entryItemRowsFromDb(db, actor), "entry_id,card_id");
      await replaceRows(client, "monthly_closures", closureRowsFromDb(db, actor), "month,nutritionist_id");
    }
  } else {
    const reconciledDb = await upsertNutritionistEntries(client, actor, await adoptSchoolEntries(client, actor, db));
    const entriesToReplace = await entryIdsWithChangedQuantities(client, actor, reconciledDb);
    if (entriesToReplace.length) await client.from("entry_items").delete().in("entry_id", entriesToReplace);
    await replaceRows(
      client,
      "entry_items",
      entryItemRowsFromDb(reconciledDb, actor).filter(row => entriesToReplace.includes(row.entry_id)),
      "entry_id,card_id"
    );
    await replaceRows(client, "monthly_closures", closureRowsFromDb(reconciledDb, actor), "month,nutritionist_id");
  }

  if (!options.seed) await logAudit(client, actor, "save", "app_state", null, { role: actor.role, ...(options.changes ? { alteracoes: options.changes } : {}) });
}

function isCompleteEntry(entry) {
  if (!entry) return false;
  if (entry.status === "not_served") return Boolean(entry.reason);
  const values = Object.values(entry.quantities || {});
  return values.length > 0 && values.every(value => {
    if (value === "" || value === null || value === undefined) return false;
    return Number.isFinite(Number(String(value).replace(",", ".")));
  });
}

function quantityToInt(value) {
  return Math.trunc(Number(String(value ?? 0).replace(",", ".")) || 0);
}

function columnLetter(columnNumber) {
  let letter = "";
  let number = columnNumber;
  while (number > 0) {
    const mod = (number - 1) % 26;
    letter = String.fromCharCode(65 + mod) + letter;
    number = Math.floor((number - mod) / 26);
  }
  return letter;
}

async function exportWorkbook(db, month) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(TEMPLATE);
  const worksheet = workbook.worksheets[0];
  const schoolsByRow = new Map(db.schools.map(school => [school.row, school]));
  const totals = new Map();
  const nutritionists = new Map();

  for (const entry of db.entries || []) {
    if (!String(entry.date || "").startsWith(month)) continue;
    if (!isCompleteEntry(entry) || entry.status === "not_served") continue;
    if (!totals.has(entry.schoolId)) totals.set(entry.schoolId, new Map());
    if (!nutritionists.has(entry.schoolId)) nutritionists.set(entry.schoolId, new Set());
    if (entry.nutritionistName) nutritionists.get(entry.schoolId).add(entry.nutritionistName);
    for (const [cardId, qty] of Object.entries(entry.quantities || {})) {
      const schoolTotals = totals.get(entry.schoolId);
      schoolTotals.set(cardId, (schoolTotals.get(cardId) || 0) + quantityToInt(qty));
    }
  }

  for (let row = 5; row < 170; row += 1) {
    const school = schoolsByRow.get(row);
    if (!school) continue;
    worksheet.getCell(row, 1).value = [...(nutritionists.get(school.id) || [])].sort().join(", ") || null;
    for (const card of db.cards || []) {
      worksheet.getCell(row, card.column).value = totals.get(school.id)?.get(card.id) || 0;
    }
  }

  for (const card of db.cards || []) {
    const col = columnLetter(card.column);
    worksheet.getCell(173, card.column).value = { formula: `${col}171*${col}172` };
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function businessDaysForMonth(db, month) {
  const configured = db.settings?.workingDaysByMonth?.[month];
  if (configured) return Number(configured);
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  let total = 0;
  for (let day = 1; day <= lastDay; day += 1) {
    const weekday = new Date(year, monthNumber - 1, day).getDay();
    if (weekday !== 0 && weekday !== 6) total += 1;
  }
  return total || 22;
}

function monthsWithEntries(db) {
  return [...new Set((db.entries || [])
    .map(entry => String(entry.date || "").slice(0, 7))
    .filter(Boolean))].sort();
}

async function exportMaximumWorkbook(db) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Máximos");
  const months = monthsWithEntries(db);
  const columns = [
    { header: "Mês", key: "month", width: 13 },
    { header: "Escola", key: "school", width: 42 },
    { header: "Rota", key: "route", width: 22 },
    { header: "Nutricionista(s)", key: "nutritionists", width: 34 },
    { header: "Dias úteis", key: "days", width: 12 },
    ...(db.cards || []).map(card => ({ header: `${card.label} - Máximo diário`, key: card.id, width: 20 })),
    { header: "Total geral - Máximo diário", key: "generalMaximum", width: 25 }
  ];
  worksheet.columns = columns;
  worksheet.mergeCells(1, 1, 1, columns.length);
  worksheet.getCell(1, 1).value = "Máximos por escola, card e mês";
  worksheet.getCell(1, 1).font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  worksheet.getCell(1, 1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF146B5B" } };
  worksheet.getCell(1, 1).alignment = { horizontal: "center" };
  worksheet.mergeCells(2, 1, 2, columns.length);
  worksheet.getCell(2, 1).value = "Cada máximo corresponde à maior quantidade registrada em um único dia para o card.";
  worksheet.getCell(2, 1).font = { italic: true, color: { argb: "FF53635D" } };
  worksheet.getRow(4).values = columns.map(column => column.header);
  worksheet.getRow(4).font = { bold: true, color: { argb: "FFFFFFFF" } };
  worksheet.getRow(4).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF257B6A" } };
  worksheet.getRow(4).alignment = { wrapText: true, vertical: "middle" };
  worksheet.getRow(4).height = 32;

  const maxByMonthSchool = new Map();
  const nutritionistsByMonthSchool = new Map();
  for (const entry of db.entries || []) {
    if (!isCompleteEntry(entry) || entry.status === "not_served") continue;
    const month = String(entry.date || "").slice(0, 7);
    const key = `${month}:${entry.schoolId}`;
    if (!maxByMonthSchool.has(key)) maxByMonthSchool.set(key, new Map());
    if (!nutritionistsByMonthSchool.has(key)) nutritionistsByMonthSchool.set(key, new Set());
    if (entry.nutritionistName) nutritionistsByMonthSchool.get(key).add(entry.nutritionistName);
    for (const [cardId, quantity] of Object.entries(entry.quantities || {})) {
      const numericQuantity = Number(String(quantity ?? "").replace(",", ".")) || 0;
      const schoolMaximums = maxByMonthSchool.get(key);
      schoolMaximums.set(cardId, Math.max(schoolMaximums.get(cardId) || 0, numericQuantity));
    }
  }

  for (const month of months) {
    const days = businessDaysForMonth(db, month);
    for (const school of db.schools || []) {
      const key = `${month}:${school.id}`;
      const maximums = maxByMonthSchool.get(key) || new Map();
      const values = [month, school.shortName, school.route, [...(nutritionistsByMonthSchool.get(key) || [])].sort().join(", "), days];
      let generalMaximum = 0;
      for (const card of db.cards || []) {
        const maximum = maximums.get(card.id) || 0;
        generalMaximum += maximum;
        values.push(maximum);
      }
      values.push(generalMaximum);
      worksheet.addRow(values);
    }
  }
  for (let rowNumber = 5; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    worksheet.getRow(rowNumber).eachCell((cell, columnNumber) => {
      if (columnNumber >= 5) cell.numFmt = "0.00";
    });
  }
  worksheet.autoFilter = { from: "A4", to: `${String.fromCharCode(64 + columns.length)}${worksheet.rowCount}` };
  worksheet.views = [{ state: "frozen", ySplit: 4 }];
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function exportNotServedWorkbook(db) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Sem Atendimento");
  const columns = [
    { header: "Mês", key: "month", width: 13 },
    { header: "Data", key: "date", width: 14 },
    { header: "Escola", key: "school", width: 42 },
    { header: "Rota", key: "route", width: 22 },
    { header: "Nutricionista", key: "nutritionist", width: 28 },
    { header: "Motivo", key: "reason", width: 28 }
  ];
  worksheet.columns = columns;
  worksheet.mergeCells(1, 1, 1, columns.length);
  worksheet.getCell(1, 1).value = "Apurações sem atendimento";
  worksheet.getCell(1, 1).font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  worksheet.getCell(1, 1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF146B5B" } };
  worksheet.getCell(1, 1).alignment = { horizontal: "center" };
  worksheet.mergeCells(2, 1, 2, columns.length);
  worksheet.getCell(2, 1).value = "Relatório com todas as ocorrências classificadas como Sem atendimento.";
  worksheet.getCell(2, 1).font = { italic: true, color: { argb: "FF53635D" } };
  worksheet.getRow(4).values = columns.map(column => column.header);
  worksheet.getRow(4).font = { bold: true, color: { argb: "FFFFFFFF" } };
  worksheet.getRow(4).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF257B6A" } };
  worksheet.getRow(4).alignment = { wrapText: true, vertical: "middle" };
  worksheet.getRow(4).height = 32;

  const schoolsById = new Map((db.schools || []).map(school => [school.id, school]));
  const entries = (db.entries || [])
    .filter(entry => entry.status === "not_served")
    .sort((left, right) => {
      const dateOrder = String(left.date || "").localeCompare(String(right.date || ""));
      if (dateOrder) return dateOrder;
      const leftSchool = schoolsById.get(left.schoolId)?.shortName || left.schoolId || "";
      const rightSchool = schoolsById.get(right.schoolId)?.shortName || right.schoolId || "";
      return leftSchool.localeCompare(rightSchool, "pt-BR");
    });
  for (const entry of entries) {
    const school = schoolsById.get(entry.schoolId);
    const row = worksheet.addRow([
      String(entry.date || "").slice(0, 7),
      entry.date ? new Date(`${entry.date}T00:00:00`) : null,
      school?.shortName || entry.schoolId || "",
      school?.route || "",
      entry.nutritionistName || "",
      entry.reason || "Não informado"
    ]);
    row.getCell(2).numFmt = "dd/mm/yyyy";
  }
  worksheet.autoFilter = { from: "A4", to: `F${worksheet.rowCount}` };
  worksheet.views = [{ state: "frozen", ySplit: 4 }];
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

exports.handler = async event => {
  try {
    const client = supabase();
    const segments = event.path.split("/").filter(Boolean);
    const action = segments[segments.length - 1];

    if (event.httpMethod === "POST" && action === "login") {
      await ensureSeeded(client);
      const body = parseBody(event);
      const { data: user, error } = await client.from("profiles").select("*").eq("username", body.username).eq("active", true).maybeSingle();
      if (error) throw error;
      if (!user || user.password_hash !== hashPassword(body.password || "")) {
        return json(401, { error: "Usuario ou senha invalidos." });
      }
      return json(200, { token: createToken(user), user: publicUser(user) });
    }

    const actor = await actorFromEvent(client, event);
    if (!actor) return json(401, { error: "Sessao expirada. Entre novamente." });

    if (event.httpMethod === "GET" && (action === "data" || action === "bootstrap")) {
      // ?months=2026-11 (até 3 meses): devolve só os lançamentos desses meses, para não baixar o histórico inteiro.
      const months = String(event.queryStringParameters?.months || "").split(",").map(item => item.trim()).filter(item => /^\d{4}-\d{2}$/.test(item)).slice(0, 3);
      const state = await loadRelationalState(client, actor, { months: months.length ? months : null });
      if (months.length) state.partialMonths = months;
      return json(200, state);
    }

    if (event.httpMethod === "GET" && action === "apuracoes") {
      const params = event.queryStringParameters || {};
      const page = Math.max(1, Math.trunc(Number(params.page) || 1));
      return json(200, await selectApuracoesPage(client, actor, {
        page,
        pageSize: 50,
        nutritionistId: String(params.nutritionistId || ""),
        date: String(params.date || ""),
        route: String(params.route || "")
      }));
    }

    if (event.httpMethod === "POST" && action === "save") {
      assertEditingEnabled(actor, event.headers);
      const db = parseBody(event);
      if (!Array.isArray(db.schools) || !Array.isArray(db.entries) || !Array.isArray(db.users)) {
        return json(400, { error: "Formato de dados invalido." });
      }
      await assertFinalizedMonthsUnchanged(client, actor, db);
      // mês inexistente: compara só os cadastros e ajustes, sem baixar lançamentos
      const changes = actor.gerente ? describeStateChanges(await loadRelationalState(client, actor, { months: ["0000-00"] }), db) : null;
      await saveRelationalState(client, actor, db, { changes });
      return json(200, { ok: true });
    }

    if (event.httpMethod === "POST" && action === "export") {
      if (actor.role !== "admin") return json(403, { error: "Apenas a coordenação pode exportar." });
      const body = parseBody(event);
      if (!body.month || !/^\d{4}-\d{2}$/.test(body.month)) {
        return json(400, { error: "Informe a competencia no formato AAAA-MM." });
      }
      const db = await loadRelationalState(client, actor);
      const buffer = await exportWorkbook(db, body.month);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
      const filename = `apuracao-consolidada-${body.month}-${stamp}.xlsx`;
      await client.from("exports").insert({ id: `export-${Date.now()}`, month: body.month, filename, rows: db.schools.length });
      await logAudit(client, actor, "export", "xlsx", filename, { month: body.month });
      return json(200, {
        ok: true,
        filename,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        base64: buffer.toString("base64")
      });
    }

    if (event.httpMethod === "POST" && action === "export-maximo") {
      if (actor.role !== "admin") return json(403, { error: "Apenas a coordenação pode exportar." });
      const body = parseBody(event);
      const db = await loadRelationalState(client, actor);
      const buffer = await exportMaximumWorkbook(db);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
      const filename = `apuracao-maximos-todos-os-meses-${stamp}.xlsx`;
      await client.from("exports").insert({ id: `export-maximo-${Date.now()}`, month: "todos", filename, rows: db.schools.length * monthsWithEntries(db).length });
      await logAudit(client, actor, "export", "xlsx-maximo", filename, { months: monthsWithEntries(db) });
      return json(200, {
        ok: true,
        filename,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        base64: buffer.toString("base64")
      });
    }

    if (event.httpMethod === "POST" && action === "export-sem-atendimento") {
      if (actor.role !== "admin") return json(403, { error: "Apenas a coordenação pode exportar." });
      const db = await loadRelationalState(client, actor);
      const buffer = await exportNotServedWorkbook(db);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
      const filename = `apuracao-sem-atendimento-todos-os-meses-${stamp}.xlsx`;
      const notServedCount = (db.entries || []).filter(entry => entry.status === "not_served").length;
      await client.from("exports").insert({ id: `export-sem-atendimento-${Date.now()}`, month: "todos", filename, rows: notServedCount });
      await logAudit(client, actor, "export", "xlsx-sem-atendimento", filename, { rows: notServedCount });
      return json(200, {
        ok: true,
        filename,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        base64: buffer.toString("base64")
      });
    }

    return json(404, { error: "Rota nao encontrada." });
  } catch (error) {
    return json(error.statusCode || 500, { error: error.message });
  }
};

exports._local = { verifyToken, hashPassword, createToken, publicUser, routeId, supabase, effectiveActor, assertEditingEnabled, logAudit };

exports._test = {
  describeStateChanges,
  selectEntriesPaged,
  reconcileEntryIds,
  entryIdsWithChangedQuantities,
  entryIdentityKey,
  entriesForActorState,
  reconcileEntriesWithExisting,
  isEntryIdentityConflict,
  businessDaysForMonth,
  exportWorkbook,
  exportMaximumWorkbook,
  exportNotServedWorkbook
};
