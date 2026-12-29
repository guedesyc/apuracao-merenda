const HML_QUERY = "hml";
const HML_STORAGE_KEY = "apuracao-comandas-hml-db";
const PROD_SESSION_KEY = "apuracao-session-token";
const HML_SESSION_KEY = "apuracao-hml-session-token";
const SAVE_DRAFT_PREFIX = "apuracao-comandas-save-draft";
const OFFICIAL_ROUTES = [
  "GRE CAJAZEIRAS",
  "GRE CENTRO",
  "GRE CIDADE BAIXA",
  "GRE LIBERDADE",
  "GRE SAO CAETANO",
  "GRE SUBURBIO I",
  "GRE SUBURBIO II"
];

function isHmlMode() {
  const params = new URLSearchParams(location.search);
  return params.get(HML_QUERY) === "1" || location.pathname.replace(/\/+$/, "") === "/hml";
}

function authStorageKey() {
  return isHmlMode() ? HML_SESSION_KEY : PROD_SESSION_KEY;
}

const state = {
  db: null,
  user: null,
  view: "lancamentos",
  selectedDate: new Date().toISOString().slice(0, 10),
  selectedMonth: "2026-07",
  routeFilter: "todas",
  nutritionistFilter: "todos",
  expandedSchools: new Set(),
  expandedLaunchDates: new Set(),
  expandedMonthSchools: new Set(),
  expandedMonthDates: new Set(),
  expandedMonthCards: new Set(),
  expandedAdminSchools: new Set(),
  expandedAdminDates: new Set(),
  expandedAdminEntries: new Set(),
  apuracoes: { entries: [], total: 0, page: 1, pageSize: 50, loading: false, loadedKey: "", error: "" },
  apuracoesNutritionistFilter: "todos",
  apuracoesDateFilter: "",
  apuracoesRouteFilter: "todas",
  sessionToken: localStorage.getItem(authStorageKey()) || "",
  message: "",
  isSaving: false,
  editing: false,
  adminPeriodDirty: false,
  adminRefreshTimer: null
};

let staticDbCache = null;

const $ = selector => document.querySelector(selector);
const app = $("#app");

function isStaticMode() {
  return isHmlMode() || location.hostname.endsWith("github.io") || location.protocol === "file:";
}

function staticStorageKey() {
  return isHmlMode() ? HML_STORAGE_KEY : "apuracao-comandas-db";
}

function staticDataFile() {
  return isHmlMode() ? "hml-data.json" : "demo-data.json";
}

function saveDraftStorageKey() {
  return `${SAVE_DRAFT_PREFIX}:${isStaticMode() ? "static" : "prod"}:${state.user?.id || "anon"}`;
}

function saveLocalDraft(reason = "pending-save") {
  if (!state.user || !state.db) return;
  const draft = {
    reason,
    savedAt: new Date().toISOString(),
    userId: state.user.id,
    selectedMonth: state.selectedMonth,
    entries: (state.db.entries || []).filter(entry => entry.nutritionistId === state.user.id),
    closures: (state.db.closures || []).filter(item => item.nutritionistId === state.user.id)
  };
  localStorage.setItem(saveDraftStorageKey(), JSON.stringify(draft));
}

function getLocalDraft() {
  if (!state.user) return null;
  try {
    return JSON.parse(localStorage.getItem(saveDraftStorageKey()) || "null");
  } catch (_) {
    return null;
  }
}

function clearLocalDraft() {
  if (!state.user) return;
  localStorage.removeItem(saveDraftStorageKey());
}

function entryIdentityKey(entry) {
  return `${entry?.date || ""}:${entry?.schoolId || ""}:${entry?.nutritionistId || ""}`;
}

function mergeDraftEntries(currentEntries, draftEntries, userId) {
  const currentByKey = new Map((currentEntries || [])
    .filter(entry => entry.nutritionistId === userId)
    .map(entry => [entryIdentityKey(entry), entry]));
  const draftByKey = new Map();

  for (const draftEntry of draftEntries || []) {
    if (draftEntry.nutritionistId !== userId) continue;
    const key = entryIdentityKey(draftEntry);
    const currentEntry = currentByKey.get(key);
    draftByKey.set(key, currentEntry
      ? { ...draftEntry, id: currentEntry.id }
      : draftEntry);
  }

  return [
    ...(currentEntries || []).filter(entry => entry.nutritionistId !== userId || !draftByKey.has(entryIdentityKey(entry))),
    ...draftByKey.values()
  ];
}

function restoreLocalDraft() {
  const draft = getLocalDraft();
  if (!draft || draft.userId !== state.user.id) return false;
  state.db.entries = mergeDraftEntries(state.db.entries, draft.entries, state.user.id);
  const draftClosureKeys = new Set((draft.closures || []).map(item => `${item.month}:${item.nutritionistId}`));
  state.db.closures = [
    ...(state.db.closures || []).filter(item => !draftClosureKeys.has(`${item.month}:${item.nutritionistId}`)),
    ...(draft.closures || [])
  ];
  state.selectedMonth = draft.selectedMonth || state.selectedMonth;
  state.message = "Rascunho local restaurado. Confira os dados e clique em Salvar.";
  return true;
}

function hmlBanner() {
  if (!isHmlMode()) return "";
  return `
    <div class="hml-banner" role="status">
      <strong>Ambiente de Homologação</strong>
      <span>Dados fictícios salvos apenas neste navegador. O Supabase de produção não é acessado.</span>
    </div>
  `;
}

function money(value) {
  return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatMonthBR(month) {
  const [year, monthNumber] = String(month || "").split("-").map(Number);
  if (!year || !monthNumber) return month || "";
  const label = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, monthNumber - 1, 1)));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function downloadBase64File({ base64, filename, contentType }) {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  const blob = new Blob([bytes], { type: contentType || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename || "exportacao.xlsx";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function formatDateBR(date) {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

function parseQuantity(value) {
  if (value === "" || value === null || value === undefined) return "";
  const parsed = Number(String(value).replace(",", "."));
  return Number.isFinite(parsed) ? parsed : value;
}

function quantityNumber(value) {
  const parsed = Number(String(value ?? "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : 0;
}

function uid(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function routes() {
  return [...new Set(state.db.schools.map(s => s.route).filter(Boolean))].sort();
}

function routeOptions() {
  return [...new Set([...OFFICIAL_ROUTES, ...routes()])].sort();
}

function nutritionists() {
  return state.db.users.filter(user => user.role === "nutritionist" && user.active !== false);
}

// Nutricionista: lançamento feito por outra pessoa numa escola que está hoje com ela (troca de responsável).
function isSchoolEntryFromOther(entry, userId) {
  return Boolean(state.user && state.user.role !== "admin" && userId === state.user.id && entry.nutritionistId !== userId
    && state.db.schools.some(school => school.id === entry.schoolId && (school.nutritionistIds || []).includes(userId)));
}

function entriesFor({ date, month, userId, schoolId } = {}) {
  return state.db.entries.filter(entry => {
    if (date && entry.date !== date) return false;
    if (month && !entry.date.startsWith(month)) return false;
    if (userId && entry.nutritionistId !== userId && !isSchoolEntryFromOther(entry, userId)) return false;
    if (schoolId && entry.schoolId !== schoolId) return false;
    return true;
  });
}

function isCompleteEntry(entry) {
  if (!entry) return false;
  if (entry.status === "not_served") return Boolean(entry.reason);
  const values = Object.values(entry.quantities || {});
  return values.length > 0 && values.every(value => value !== "" && value !== null && value !== undefined && Number.isFinite(Number(String(value).replace(",", "."))));
}

function completeEntriesFor(filters = {}) {
  return entriesFor(filters).filter(isCompleteEntry);
}

function expectedBusinessDays(month = state.selectedMonth) {
  const configured = state.db.settings?.workingDaysByMonth?.[month];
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

function businessDates(month = state.selectedMonth) {
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  const dates = [];
  for (let day = 1; day <= lastDay; day += 1) {
    const weekday = new Date(year, monthNumber - 1, day).getDay();
    if (weekday !== 0 && weekday !== 6) {
      dates.push(`${year}-${String(monthNumber).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    }
  }
  return dates;
}

function setExpectedBusinessDays(month, value) {
  state.db.settings = state.db.settings || {};
  state.db.settings.workingDaysByMonth = state.db.settings.workingDaysByMonth || {};
  const parsed = Number(String(value || "").replace(",", "."));
  state.db.settings.workingDaysByMonth[month] = parsed > 0 ? parsed : 22;
}

function pruneEntryIfEmpty(entry) {
  if (!entry || isCompleteEntry(entry) || (entry.notes || "").trim()) return;
  if (entry.reason || Object.keys(entry.quantities || {}).length > 0) return;
  state.db.entries = state.db.entries.filter(item => item.id !== entry.id);
}

function assignedSchools(userId = state.user?.id) {
  if (state.user?.role === "admin") return state.db.schools;
  return state.db.schools.filter(school => school.active && school.nutritionistIds.includes(userId));
}

// Gerente: usa as telas da coordenação, com faixa própria no topo. Sempre entra em modo de visualização.
function adoptUser(user) {
  if (!user || user.role !== "gerente") return user;
  return { ...user, role: "admin", gerente: true };
}

// Envios que só leem ou geram arquivo (o servidor tem a mesma lista): não pedem a edição habilitada.
const READ_ONLY_POSTS = new Set([
  "/api/login", "/api/export", "/api/export-maximo", "/api/export-sem-atendimento",
  "/api/m/km/export", "/api/m/exports/faturamento", "/api/m/exports/inventario", "/api/m/exports/km", "/api/m/exports/eventos",
  "/api/m/orders/template", "/api/m/orders/preview", "/api/m/orders/older", "/api/m/orders/export"
]);

async function ensureEditing(path, options) {
  if (!state.user?.gerente || state.editing || (options.method || "GET") === "GET" || READ_ONLY_POSTS.has(path)) return;
  const accepted = await askConfirm({
    title: "Habilitar edição?",
    text: "Você está só visualizando. Para gravar esta alteração, habilite a edição.",
    yesLabel: "Habilitar e gravar",
    noLabel: "Não gravar"
  });
  if (!accepted) throw Object.assign(new Error("Nada foi gravado: você está em modo de visualização"), { viewOnly: true });
  setEditing(true);
}

function gerenteBarContent() {
  const units = state.db?.unidades || [];
  return `
    <label for="unit-select">Merenda Escolar
      <select id="unit-select">${units.map(unit => `<option value="${unit.id}" ${unit.id === state.db?.unidade ? "selected" : ""}>${unit.name}</option>`).join("")}</select>
    </label>
    <span class="gerente-mode" role="status">${icon(state.editing ? "alert" : "eye")}<strong>${state.editing ? "Edição habilitada" : "Somente visualização"}</strong></span>
    <button class="secondary" id="toggle-editing" type="button">${state.editing ? "Voltar a visualizar" : "Habilitar edição"}</button>`;
}

function gerenteBar() {
  if (!state.user?.gerente) return "";
  return `<div class="gerente-bar ${state.editing ? "is-editing" : ""}" id="gerente-bar" role="region" aria-label="Gerente">${gerenteBarContent()}</div>`;
}

// Painel e Configurações mudam os cadastros direto na tela: enquanto a Gerente só visualiza, esses campos ficam travados.
// (Mês e filtros continuam livres; nos outros módulos, a pergunta aparece ao salvar.)
const VIEW_LOCKED = "#working-days, #save-period, #add-user, #add-adm, #add-qualidade, #add-manutencao, #add-school, [data-user-field], [data-delete-user], [data-school-field], [data-school-route], [data-school-nutritionist]";

function applyViewLock() {
  if (!state.user?.gerente) return;
  if (state.editing) {
    document.querySelectorAll("[data-view-locked]").forEach(element => {
      element.disabled = false;
      element.removeAttribute("data-view-locked");
      element.removeAttribute("title");
    });
    return;
  }
  document.querySelectorAll(VIEW_LOCKED).forEach(element => {
    if (element.disabled) return;
    element.disabled = true;
    element.dataset.viewLocked = "1";
    element.title = "Somente visualização: habilite a edição no topo para alterar";
  });
}

// Troca só a faixa e as travas, sem redesenhar a tela: o que já foi digitado continua lá.
function setEditing(value) {
  state.editing = value;
  applyViewLock();
  const bar = $("#gerente-bar");
  if (!bar) return;
  bar.classList.toggle("is-editing", value);
  bar.innerHTML = gerenteBarContent();
  bindGerenteBar();
}

function bindGerenteBar() {
  $("#toggle-editing")?.addEventListener("click", () => {
    setEditing(!state.editing);
    $("#toggle-editing").focus();
  });
}

async function api(path, options = {}) {
  if (isStaticMode()) {
    return staticApi(path, options);
  }
  await ensureEditing(path, options);
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.sessionToken) headers.Authorization = `Bearer ${state.sessionToken}`;
  if (state.user?.gerente && state.editing) headers["X-Modo-Edicao"] = "1";
  const response = await fetch(path, {
    headers,
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Falha na operacao.");
  return data;
}

async function getStaticDb() {
  if (staticDbCache) return staticDbCache;
  if (isHmlMode() && new URLSearchParams(location.search).get("reset") === "1") {
    localStorage.removeItem(staticStorageKey());
  }
  const stored = localStorage.getItem(staticStorageKey());
  if (stored) {
    staticDbCache = JSON.parse(stored);
    return staticDbCache;
  }
  const response = await fetch(staticDataFile(), { cache: "no-store" });
  staticDbCache = await response.json();
  localStorage.setItem(staticStorageKey(), JSON.stringify(staticDbCache));
  return staticDbCache;
}

async function staticApi(path, options = {}) {
  const db = await getStaticDb();
  if (path === "/api/data") return db;

  if (path.startsWith("/api/apuracoes?")) {
    const params = new URLSearchParams(path.split("?")[1]);
    const page = Math.max(1, Math.trunc(Number(params.get("page")) || 1));
    const pageSize = 50;
    const schoolsById = new Map((db.schools || []).map(school => [school.id, school]));
    const filtered = (db.entries || [])
      .filter(entry => !params.get("nutritionistId") || entry.nutritionistId === params.get("nutritionistId"))
      .filter(entry => !params.get("date") || entry.date === params.get("date"))
      .filter(entry => !params.get("route") || schoolsById.get(entry.schoolId)?.route === params.get("route"))
      .sort((left, right) => String(right.date || "").localeCompare(String(left.date || "")) || String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
    const from = (page - 1) * pageSize;
    return {
      page,
      pageSize,
      total: filtered.length,
      entries: filtered.slice(from, from + pageSize)
    };
  }

  if (path === "/api/login") {
    const body = options.body || {};
    const user = db.users.find(item => item.username === body.username && item.password === body.password);
    if (!user) throw new Error("Usuario ou senha invalidos.");
    return { user: { id: user.id, name: user.name, username: user.username, role: user.role } };
  }

  if (path === "/api/save") {
    staticDbCache = options.body;
    localStorage.setItem(staticStorageKey(), JSON.stringify(staticDbCache));
    return { ok: true };
  }

  if (path === "/api/export") {
    if (isHmlMode()) {
      const month = options.body?.month || db.settings.currentMonth;
      const rows = db.entries
        .filter(entry => String(entry.date || "").startsWith(month))
        .map(entry => {
          const school = db.schools.find(item => item.id === entry.schoolId);
          const total = quantityNumber(Object.values(entry.quantities || {}).reduce((sum, value) => sum + quantityNumber(value), 0));
          return `${entry.date};${school?.shortName || entry.schoolId};${entry.nutritionistName};${entry.status};${total}`;
        });
      const csv = ["data;escola;nutricionista;status;quantidade_total", ...rows].join("\n");
      return {
        ok: true,
        filename: `hml-exportacao-${month}.csv`,
        contentType: "text/csv; charset=utf-8",
        base64: btoa(csv)
      };
    }
    throw new Error("A exportacao Excel real precisa da versao com servidor local.");
  }

  if (path === "/api/export-maximo") {
    if (!isHmlMode()) throw new Error("A exportacao Excel real precisa da versao com servidor local.");
    const months = [...new Set((db.entries || []).map(entry => String(entry.date || "").slice(0, 7)).filter(Boolean))].sort();
    const rows = [];
    for (const month of months) {
      const days = Number(db.settings?.workingDaysByMonth?.[month] || 22);
      for (const school of db.schools || []) {
        const entries = (db.entries || []).filter(entry => entry.schoolId === school.id && String(entry.date || "").startsWith(month) && isCompleteEntry(entry) && entry.status !== "not_served");
        const values = [month, school.shortName, school.route, days];
        for (const card of db.cards || []) {
          values.push(entries.reduce((maximum, entry) => Math.max(maximum, quantityNumber(entry.quantities?.[card.id])), 0));
        }
        rows.push(values.join(";"));
      }
    }
    const headers = ["mes", "escola", "rota", "dias_uteis", ...(db.cards || []).map(card => `${card.label}_maximo_diario`)];
    const csv = [headers.join(";"), ...rows].join("\n");
    return { ok: true, filename: `hml-maximos-${month}.csv`, contentType: "text/csv; charset=utf-8", base64: btoa(csv) };
  }

  if (path === "/api/export-sem-atendimento") {
    if (!isHmlMode()) throw new Error("A exportacao Excel real precisa da versao com servidor local.");
    const schoolsById = new Map((db.schools || []).map(school => [school.id, school]));
    const rows = (db.entries || [])
      .filter(entry => entry.status === "not_served")
      .sort((left, right) => String(left.date || "").localeCompare(String(right.date || "")))
      .map(entry => {
        const school = schoolsById.get(entry.schoolId);
        return [
          String(entry.date || "").slice(0, 7),
          entry.date || "",
          school?.shortName || entry.schoolId,
          school?.route || "",
          entry.nutritionistName || "",
          entry.reason || "Não informado"
        ].join(";");
      });
    const csv = ["mes;data;escola;rota;nutricionista;motivo", ...rows].join("\n");
    return { ok: true, filename: "hml-sem-atendimento-todos-os-meses.csv", contentType: "text/csv; charset=utf-8", base64: btoa(csv) };
  }

  throw new Error("Rota nao encontrada.");
}

async function saveDb(message = "Salvo.") {
  saveLocalDraft("before-save");
  state.isSaving = true;
  state.message = "Salvando...";
  render();
  try {
    // Coordenação: o servidor só grava usuários, escolas, vínculos e ajustes; os lançamentos não vão junto
    // (o histórico inteiro passa do limite de envio e derrubava o salvamento das Configurações).
    const body = state.user?.role === "admin" ? { ...state.db, entries: [], closures: [] } : state.db;
    await api("/api/save", { method: "POST", body });
    const selectedMonth = state.selectedMonth;
    state.db = await api("/api/data");
    state.selectedMonth = selectedMonth;
    clearLocalDraft();
    state.message = message;
  } catch (error) {
    if (error.viewOnly) {
      // Gerente recusou: descarta a mudança da tela, para ela não ir junto num salvamento futuro.
      const selectedMonth = state.selectedMonth;
      state.db = await api("/api/data").catch(() => state.db);
      state.selectedMonth = selectedMonth;
      clearLocalDraft();
      state.message = `${error.message}.`;
    } else state.message = `Nao foi possivel salvar: ${error.message}. O preenchimento continua nesta tela; tente Salvar novamente antes de sair.`;
  } finally {
    state.isSaving = false;
    render();
  }
}

async function loadData() {
  state.db = await api("/api/data");
  state.selectedMonth = state.db.settings.currentMonth;
}

function renderLogin(error = "") {
  const hml = isHmlMode();
  app.innerHTML = `
    ${hmlBanner()}
    <main class="auth">
      <section class="auth-hero" aria-hidden="true">
        <div class="auth-orb orb-1"></div>
        <div class="auth-orb orb-2"></div>
        <div class="auth-ring ring-1"></div>
        <div class="auth-ring ring-2"></div>
        <div class="auth-pattern"></div>
        <header class="auth-brand">
          <span class="auth-brand-mark">${brandMark()}</span>
          <div><strong>Merenda Escolar</strong><span>Apuração e gestão da alimentação</span></div>
        </header>
        <div class="auth-emblem">${heroIllustration()}</div>
        <div class="auth-copy">
          <h2>Portal Merenda</h2>
          <p>Feito para o dia a dia das nutricionistas.</p>
        </div>
      </section>
      <section class="auth-panel">
        <div class="auth-glow"></div>
        <form class="auth-form" id="login-form" autocomplete="on">
          ${isLocalBuild() ? `<span class="env-pill"><i></i>Ambiente local · sem Supabase</span>` : ""}
          <span class="eyebrow">Área da nutrição escolar</span>
          <h1>Bem-vindo(a) de volta</h1>
          <p class="auth-lead">${hml ? "Entre com usuários fictícios para testar fluxos sem acessar o Supabase." : "Entre para acessar apurações, supervisões, eventos e notificações."}</p>
          ${hml ? `<p class="hml-credentials"><strong>HML:</strong> admin/adminhml ou nutri/nutrihml</p>` : ""}
          <label class="float-field">
            <span>Usuário</span>
            <input id="username" autocomplete="username" placeholder="seu.usuario" required />
          </label>
          <label class="float-field">
            <span>Senha</span>
            <div class="password-wrap">
              <input id="password" type="password" autocomplete="current-password" placeholder="••••••••" required />
              <button type="button" class="ghost-icon" id="toggle-password" aria-label="Mostrar senha">${icon("eye")}</button>
            </div>
          </label>
          <button class="auth-submit" type="submit" id="login-submit"><span>Entrar no painel</span>${icon("arrowRight")}</button>
          <p class="error" role="alert">${error}</p>
          <footer class="auth-footer">Desenvolvido por <a href="https://instagram.com/guedesyc" target="_blank" rel="noopener noreferrer">Yago Guedes</a></footer>
        </form>
      </section>
    </main>
  `;
  $("#toggle-password").addEventListener("click", () => {
    const input = $("#password");
    input.type = input.type === "password" ? "text" : "password";
  });
  $("#login-form").addEventListener("submit", async event => {
    event.preventDefault();
    const submit = $("#login-submit");
    submit.classList.add("loading");
    submit.disabled = true;
    try {
      // Entrar sempre começa do zero: nada da sessão anterior fica na memória.
      state.user = null;
      state.db = null;
      state.mod = null;
      state.modArchive = null;
      const result = await api("/api/login", {
        method: "POST",
        body: { username: $("#username").value.trim(), password: $("#password").value }
      });
      state.sessionToken = result.token || "";
      if (state.sessionToken) localStorage.setItem(authStorageKey(), state.sessionToken);
      state.user = adoptUser(result.user);
      state.editing = false;
      state.db = await api("/api/data");
      state.selectedMonth = state.db.settings.currentMonth;
      await loadModules();
      state.view = homeView();
      state.message = "";
      render();
    } catch (err) {
      renderLogin(err.message);
    }
  });
}

function homeView() {
  if (state.user?.role === "qualidade") return "capacitacao";
  if (state.user?.role === "adm" || state.user?.role === "manutencao") return "km";
  // Coordenação começa pelo Painel.
  return state.user?.role === "admin" ? "dashboard" : "lancamentos";
}

function shell(content) {
  const isAdmin = state.user.role === "admin";
  const enter = state.lastRenderedView !== state.view;
  sessionStorage.setItem("ui-view", state.view);
  state.lastRenderedView = state.view;
  const collapsed = localStorage.getItem("ui-sidebar-collapsed") === "1";
  const initials = String(state.user.name || "?").split(/\s+/).slice(0, 2).map(part => part[0] || "").join("");
  app.innerHTML = `
    ${hmlBanner()}
    <div class="app-shell ${collapsed ? "is-collapsed" : ""} ${state.mobileNavOpen ? "nav-open" : ""}">
      <aside class="sidebar">
        <div class="brand">
          <span class="brand-mark">${brandMark()}</span>
          <div class="brand-text">
            <strong>Merenda Escolar</strong>
            <span>Apuração e gestão</span>
          </div>
          <button class="collapse-btn" id="collapse-sidebar" type="button" aria-label="Recolher menu" title="Recolher menu">${icon("chevronsLeft")}</button>
        </div>
        <nav class="nav">${renderSidebarNav(isAdmin)}</nav>
        <div class="user-box">
          <span class="avatar">${initials}</span>
          <div class="user-meta">
            <strong>${state.user.name}</strong>
            <span>${state.user.gerente ? "Gerente" : isAdmin ? "Coordenação" : state.user.role === "adm" ? "ADM" : state.user.role === "manutencao" ? "Manutenção" : state.user.role === "qualidade" ? "Qualidade" : "Nutricionista"}</span>
          </div>
          <button id="logout" class="logout-btn" type="button" title="Sair" aria-label="Sair">${icon("logout")}</button>
        </div>
      </aside>
      <div class="nav-scrim" id="nav-scrim"></div>
      <main class="content">
        <div class="mobile-bar">
          <button class="ghost-icon" id="open-nav" type="button" aria-label="Abrir menu">${icon("menu")}</button>
          <strong>Merenda Escolar</strong>
        </div>
        ${gerenteBar()}
        <div class="view ${enter ? "view-enter" : ""}">
          ${content}
        </div>
        <footer class="app-footer">
          Desenvolvido por <a href="https://instagram.com/guedesyc" target="_blank" rel="noopener noreferrer">Yago Guedes</a>
        </footer>
      </main>
    </div>
  `;
  document.querySelectorAll("[data-view]").forEach(button => {
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") === "true") return;
      const nextView = button.dataset.view;
      if (!isAdmin && nextView === "lancamentos") {
        state.selectedMonth = state.db.settings.currentMonth;
        state.selectedDate = `${state.selectedMonth}-01`;
      }
      if (isAdmin && nextView !== "dashboard") state.adminPeriodDirty = false;
      state.view = nextView;
      state.message = "";
      state.mobileNavOpen = false;
      render();
      window.scrollTo({ top: 0 });
    });
  });
  document.querySelectorAll("[data-nav-group]").forEach(button => {
    button.addEventListener("click", () => {
      const key = `ui-nav-group-${button.dataset.navGroup}`;
      const group = button.closest(".nav-group");
      group.classList.toggle("is-closed");
      localStorage.setItem(key, group.classList.contains("is-closed") ? "0" : "1");
    });
  });
  bindGerenteBar();
  applyViewLock();
  $("#collapse-sidebar").addEventListener("click", () => {
    const shellEl = document.querySelector(".app-shell");
    shellEl.classList.toggle("is-collapsed");
    localStorage.setItem("ui-sidebar-collapsed", shellEl.classList.contains("is-collapsed") ? "1" : "0");
  });
  $("#open-nav").addEventListener("click", () => {
    state.mobileNavOpen = true;
    document.querySelector(".app-shell").classList.add("nav-open");
  });
  $("#nav-scrim").addEventListener("click", () => {
    state.mobileNavOpen = false;
    document.querySelector(".app-shell").classList.remove("nav-open");
  });
  $("#logout").addEventListener("click", () => {
    // Sair zera tudo que é da sessão atual (inclusive o que foi carregado sob demanda)
    // e recarrega a página: a próxima pessoa não herda dados nem permissões de quem saiu.
    state.user = null;
    state.sessionToken = "";
    state.message = "";
    state.lastRenderedView = "";
    state.mod = null;
    state.modArchive = null;
    state.db = null;
    sessionStorage.clear();
    localStorage.removeItem(authStorageKey());
    window.location.reload();
  });
}

function entryKey(date, schoolId, nutritionistId = state.user.id) {
  const own = state.db.entries.find(entry => entry.date === date && entry.schoolId === schoolId && entry.nutritionistId === nutritionistId);
  if (own || state.user?.role === "admin" || nutritionistId !== state.user?.id) return own;
  return state.db.entries.find(entry => entry.date === date && entry.schoolId === schoolId && isSchoolEntryFromOther(entry, nutritionistId));
}

function launchedByOther(entry) {
  if (!entry || !state.user || entry.nutritionistId === state.user.id) return "";
  return `<small class="muted launched-by">lançado por ${String(entry.nutritionistName || "outra nutricionista").replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char])}</small>`;
}

function cardPreferenceKey(schoolId, nutritionistId = state.user.id) {
  return `${nutritionistId}:${schoolId}`;
}

function selectedCardPreference(schoolId) {
  return state.db.settings?.cardPreferences?.[cardPreferenceKey(schoolId)] || [];
}

function saveCardPreference(schoolId, quantities) {
  state.db.settings = state.db.settings || {};
  state.db.settings.cardPreferences = state.db.settings.cardPreferences || {};
  state.db.settings.cardPreferences[cardPreferenceKey(schoolId)] = Object.keys(quantities || {});
}

function defaultQuantitiesForSchool(schoolId) {
  return Object.fromEntries(selectedCardPreference(schoolId).map(cardId => [cardId, ""]));
}

function dateStateKey(schoolId, date) {
  return `${schoolId}:${date}`;
}

function quantitiesTotal(quantities = {}) {
  return Object.entries(quantities).reduce((sum, [cardId, qty]) => {
    const card = state.db.cards.find(item => item.id === cardId);
    return sum + quantityNumber(qty) * Number(card?.price || 0);
  }, 0);
}

function filledCardLines(entry) {
  return Object.entries(entry?.quantities || {})
    .map(([cardId, qty]) => {
      const card = state.db.cards.find(item => item.id === cardId);
      return { label: card?.label || cardId, qty, price: Number(card?.price || 0) };
    })
    .filter(item => item.qty !== "" && item.qty !== null && item.qty !== undefined);
}

function monthCompletionStatus(userId = state.user.id, month = state.selectedMonth) {
  const schools = assignedSchools(userId);
  const dates = businessDates(month);
  const expected = schools.length * dates.length;
  let complete = 0;
  schools.forEach(school => {
    dates.forEach(date => {
      if (isCompleteEntry(entryKey(date, school.id, userId))) complete += 1;
    });
  });
  return { schools, dates, expected, complete, pending: Math.max(expected - complete, 0) };
}

function upsertClosure(month, status, extra = {}) {
  const existing = state.db.closures.find(item => item.month === month && item.nutritionistId === state.user.id);
  const patch = {
    month,
    nutritionistId: state.user.id,
    nutritionistName: state.user.name,
    status,
    updatedAt: new Date().toISOString(),
    ...extra
  };
  if (status === "partial") patch.partialAt = new Date().toISOString();
  if (status === "sent") patch.sentAt = new Date().toISOString();
  if (existing) Object.assign(existing, patch);
  else state.db.closures.push({ id: uid("closure"), ...patch });
}

function isMonthFinalized(month = state.selectedMonth) {
  return state.db.closures.some(item => item.month === month && item.nutritionistId === state.user.id && item.status === "sent");
}

function schoolMonthTotal(schoolId, userId = state.user.id, month = state.selectedMonth) {
  return completeEntriesFor({ month, userId, schoolId }).reduce((sum, entry) => sum + quantitiesTotal(entry.quantities), 0);
}

function schoolMonthCardTotals(schoolId, userId = state.user.id, month = state.selectedMonth) {
  const totals = new Map();
  completeEntriesFor({ month, userId, schoolId })
    .filter(entry => entry.status !== "not_served")
    .forEach(entry => {
      Object.entries(entry.quantities || {}).forEach(([cardId, quantity]) => {
        const value = quantityNumber(quantity);
        if (!value) return;
        totals.set(cardId, (totals.get(cardId) || 0) + value);
      });
    });
  return state.db.cards
    .map(card => ({ card, quantity: totals.get(card.id) || 0 }))
    .filter(item => item.quantity > 0);
}

function upsertEntry(schoolId, patch, date = state.selectedDate) {
  if (isMonthFinalized(String(date).slice(0, 7))) return;
  let entry = entryKey(date, schoolId);
  if (entry && entry.nutritionistId !== state.user.id) {
    // Assume o lançamento da escola feito pela responsável anterior (mesmo registro, sem duplicar o dia).
    entry.nutritionistId = state.user.id;
    entry.nutritionistName = state.user.name;
  }
  if (!entry) {
    entry = {
      id: uid("entry"),
      date,
      month: date.slice(0, 7),
      schoolId,
      nutritionistId: state.user.id,
      nutritionistName: state.user.name,
      status: "served",
      reason: "",
      notes: "",
      quantities: defaultQuantitiesForSchool(schoolId),
      updatedAt: new Date().toISOString()
    };
    state.db.entries.push(entry);
  }
  Object.assign(entry, patch, { updatedAt: new Date().toISOString() });
  saveLocalDraft("edit");
}

function renderNutritionistForm() {
  const activeMonth = state.db.settings.currentMonth;
  if (state.selectedMonth !== activeMonth) {
    state.selectedMonth = activeMonth;
    state.selectedDate = `${activeMonth}-01`;
  }
  const schools = assignedSchools();
  const monthDates = businessDates();
  const completion = monthCompletionStatus();
  const filled = completion.complete;
  const expected = completion.expected;
  const cards = state.db.cards;
  shell(`
    <div class="topbar">
      <div class="page-title">
        <h1>Lan&ccedil;amentos</h1>
        <p>${schools.length} escolas sob sua responsabilidade.</p>
      </div>
      <div class="active-period" aria-label="Compet&ecirc;ncia ativa">
        <span>Compet&ecirc;ncia ativa</span>
        <strong>${formatMonthBR(activeMonth)}</strong>
        <small>${expectedBusinessDays(activeMonth)} dias &uacute;teis</small>
      </div>
    </div>
    <section class="grid cols-3">
      <div class="metric"><strong>${schools.length}</strong><span>Escolas vinculadas</span></div>
      <div class="metric"><strong>${filled}</strong><span>Registros no m&ecirc;s</span></div>
      <div class="metric"><strong>${Math.max(expected - filled, 0)}</strong><span>Pendentes no m&ecirc;s</span></div>
    </section>
    <div class="toolbar">
      <button class="secondary" id="save-partial" ${isMonthFinalized() || state.isSaving ? "disabled" : ""}>${state.isSaving ? "Salvando..." : "Salvar"}</button>
      <button class="primary" id="send-final" ${completion.pending || isMonthFinalized() || state.isSaving ? "disabled" : ""}>Encerrar e Enviar para Coordena&ccedil;&atilde;o</button>
      ${getLocalDraft() ? `<button class="secondary" id="restore-draft" ${state.isSaving ? "disabled" : ""}>Restaurar rascunho local</button>` : ""}
      ${isMonthFinalized() ? `<span class="status-line">Compet&ecirc;ncia encerrada e bloqueada para edi&ccedil;&atilde;o.</span>` : ""}
      <span class="status-line">${state.message}</span>
    </div>
    <section class="school-list">
      ${schools.map(school => schoolCard(school, cards, monthDates)).join("") || `<div class="empty">Nenhuma escola vinculada ao seu usu&aacute;rio.</div>`}
    </section>
  `);
  document.querySelectorAll("[data-school-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const schoolId = event.currentTarget.dataset.schoolToggle;
      if (state.expandedSchools.has(schoolId)) state.expandedSchools.delete(schoolId);
      else state.expandedSchools.add(schoolId);
      render();
    });
  });
  document.querySelectorAll("[data-date-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const key = event.currentTarget.dataset.dateToggle;
      if (state.expandedLaunchDates.has(key)) state.expandedLaunchDates.delete(key);
      else state.expandedLaunchDates.add(key);
      render();
    });
  });
  document.querySelectorAll("[data-card-toggle]").forEach(input => {
    input.addEventListener("change", event => {
      const { school, card, date } = event.target.dataset;
      const entry = entryKey(date, school);
      const quantities = { ...(entry?.quantities || defaultQuantitiesForSchool(school)) };
      if (event.target.checked) quantities[card] = quantities[card] ?? "";
      else delete quantities[card];
      upsertEntry(school, { status: "served", quantities }, date);
      saveCardPreference(school, quantities);
      pruneEntryIfEmpty(entryKey(date, school));
      render();
    });
  });
  document.querySelectorAll("[data-qty]").forEach(input => {
    input.addEventListener("input", event => {
      const { school, card, date } = event.target.dataset;
      const entry = entryKey(date, school);
      const quantities = { ...(entry?.quantities || defaultQuantitiesForSchool(school)) };
      quantities[card] = parseQuantity(event.target.value);
      upsertEntry(school, { status: "served", quantities }, date);
    });
  });
  document.querySelectorAll("[data-reason]").forEach(select => {
    select.addEventListener("change", event => {
      const { school, date } = event.target.dataset;
      upsertEntry(school, { status: event.target.value ? "not_served" : "served", reason: event.target.value, quantities: event.target.value ? {} : entryKey(date, school)?.quantities || defaultQuantitiesForSchool(school) }, date);
      pruneEntryIfEmpty(entryKey(date, school));
      render();
    });
  });
  document.querySelectorAll("[data-notes]").forEach(textarea => {
    textarea.addEventListener("change", event => {
      const { school, date } = event.target.dataset;
      upsertEntry(school, { notes: event.target.value }, date);
    });
  });
  $("#save-partial").addEventListener("click", async () => {
    if (isMonthFinalized()) return;
    upsertClosure(state.selectedMonth, "partial", { expected: completion.expected, complete: completion.complete, pending: completion.pending });
    await saveDb("Dados salvos.");
  });
  const restoreDraftButton = $("#restore-draft");
  if (restoreDraftButton) restoreDraftButton.addEventListener("click", () => {
    if (restoreLocalDraft()) renderNutritionistForm();
  });
  $("#send-final").addEventListener("click", async () => {
    if (isMonthFinalized()) return;
    const latest = monthCompletionStatus();
    if (latest.pending > 0) {
      state.message = `Ainda existem ${latest.pending} pend&ecirc;ncias. Preencha todas as datas de todas as escolas antes de enviar.`;
      renderNutritionistForm();
      return;
    }
    upsertClosure(state.selectedMonth, "sent", { expected: latest.expected, complete: latest.complete, pending: 0 });
    await saveDb("M&ecirc;s enviado para coordena&ccedil;&atilde;o.");
  });
}

function schoolCard(school, cards, dates) {
  const collapsed = !state.expandedSchools.has(school.id);
  const schoolEntries = completeEntriesFor({ month: state.selectedMonth, userId: state.user.id, schoolId: school.id });
  const pending = Math.max(dates.length - schoolEntries.length, 0);
  return `
    <article class="school-card ${collapsed ? "collapsed" : ""}">
      <button class="school-toggle" type="button" data-school-toggle="${school.id}" aria-expanded="${!collapsed}">
        <div>
          <h3>${school.shortName}</h3>
          <p class="muted">${school.route}${school.address ? ` &bull; ${school.address}` : ""}</p>
        </div>
        <div class="school-status">
          <span class="badge done">${schoolEntries.length} registradas</span>
          <span class="badge ${pending ? "warn" : "done"}">${pending} pendentes</span>
          <span class="chevron">${collapsed ? "+" : "-"}</span>
        </div>
      </button>
      ${collapsed ? "" : `<div class="date-list">${dates.map(date => dateCard(school, cards, date)).join("")}</div>`}
    </article>
  `;
}

function dateCard(school, cards, date) {
  const entry = entryKey(date, school.id);
  const quantities = entry?.quantities || defaultQuantitiesForSchool(school.id);
  const isNotServed = entry?.status === "not_served";
  const finalized = isMonthFinalized(String(date).slice(0, 7));
  const complete = isCompleteEntry(entry);
  const total = quantitiesTotal(quantities);
  const key = dateStateKey(school.id, date);
  const expanded = state.expandedLaunchDates.has(key);
  return `
    <article class="date-card ${expanded ? "" : "collapsed"}">
      <button class="date-toggle" type="button" data-date-toggle="${key}" aria-expanded="${expanded}">
        <strong>${formatDateBR(date)}</strong>
        <div class="date-summary">
          <span class="badge ${complete ? "done" : "warn"}">${complete ? "registrada" : "pendente"}</span>
          ${launchedByOther(entry)}
          <span class="muted">${complete ? money(total) : ""}</span>
          <span class="chevron">${expanded ? "-" : "+"}</span>
        </div>
      </button>
      ${expanded ? `
        <div class="field">
          <label>Motivo sem atendimento</label>
          <select data-reason data-school="${school.id}" data-date="${date}" ${finalized ? "disabled" : ""}>
            <option value="">Teve atendimento</option>
            ${state.db.settings.reasons.map(reason => `<option ${entry?.reason === reason ? "selected" : ""}>${reason}</option>`).join("")}
          </select>
        </div>
        ${isNotServed ? "" : `
          <div class="card-selector">
            ${cards.map(card => `
              <label class="check-pill">
                <input type="checkbox" data-card-toggle data-school="${school.id}" data-date="${date}" data-card="${card.id}" ${quantities[card.id] !== undefined ? "checked" : ""} ${finalized ? "disabled" : ""} />
                ${card.label}
              </label>
            `).join("")}
          </div>
          <div class="qty-grid">
            ${cards.filter(card => quantities[card.id] !== undefined).map(card => `
              <div class="field">
                <label>${card.label} &bull; ${money(card.price)}</label>
                <input type="text" inputmode="numeric" placeholder="Quantidade" data-qty data-school="${school.id}" data-date="${date}" data-card="${card.id}" value="${quantities[card.id]}" ${finalized ? "disabled" : ""} />
              </div>
            `).join("")}
          </div>
        `}
        <div class="field">
          <label>Observa&ccedil;&atilde;o</label>
          <textarea data-notes data-school="${school.id}" data-date="${date}" ${finalized ? "disabled" : ""}>${entry?.notes || ""}</textarea>
        </div>
        <strong>Total do dia: ${money(total)}</strong>
      ` : ""}
    </article>
  `;
}
function renderMyMonth() {
  const schools = assignedSchools();
  const monthDates = businessDates();
  const monthEntries = completeEntriesFor({ month: state.selectedMonth, userId: state.user.id });
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Meu m&ecirc;s</h1><p>Acompanhamento do preenchimento da compet&ecirc;ncia.</p></div>
      <div class="field" style="min-width: 180px"><label>M&ecirc;s</label><input id="month" type="month" value="${state.selectedMonth}" /></div>
    </div>
    <section class="grid cols-3">
      <div class="metric"><strong>${monthEntries.length}</strong><span>Registros no m&ecirc;s</span></div>
      <div class="metric"><strong>${new Set(monthEntries.map(e => e.schoolId)).size}</strong><span>Escolas com algum lan&ccedil;amento</span></div>
      <div class="metric"><strong>${schools.length}</strong><span>Escolas vinculadas</span></div>
    </section>
    ${schoolTotalSummary(schools)}
    ${myMonthBySchool(schools, monthDates)}
  `);
  $("#month").addEventListener("change", event => {
    state.selectedMonth = event.target.value;
    render();
  });
  document.querySelectorAll("[data-month-school-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const schoolId = event.currentTarget.dataset.monthSchoolToggle;
      if (state.expandedMonthSchools.has(schoolId)) state.expandedMonthSchools.delete(schoolId);
      else state.expandedMonthSchools.add(schoolId);
      render();
    });
  });
  document.querySelectorAll("[data-month-date-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const key = event.currentTarget.dataset.monthDateToggle;
      if (state.expandedMonthDates.has(key)) state.expandedMonthDates.delete(key);
      else state.expandedMonthDates.add(key);
      render();
    });
  });
  document.querySelectorAll("[data-month-card-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const key = event.currentTarget.dataset.monthCardToggle;
      if (state.expandedMonthCards.has(key)) state.expandedMonthCards.delete(key);
      else state.expandedMonthCards.add(key);
      render();
    });
  });
}

function schoolTotalSummary(schools) {
  if (!schools.length) return "";
  return `
    <section class="panel">
      <h2>Total por escola</h2>
      <div class="school-total-grid">
        ${schools.map(school => {
          const cardTotals = schoolMonthCardTotals(school.id);
          return `
            <div class="school-total-item">
              <span>${school.shortName}</span>
              <div class="school-card-totals">
                ${cardTotals.length
                    ? cardTotals.map(({ card, quantity }) => `
                    <button class="school-card-total-line" type="button" data-month-card-toggle="${school.id}:${card.id}" aria-expanded="${state.expandedMonthCards.has(`${school.id}:${card.id}`)}">
                      <span>${card.label}</span>
                      <strong>${quantity.toLocaleString("pt-BR")}</strong>
                    </button>
                    ${state.expandedMonthCards.has(`${school.id}:${card.id}`) ? monthCardDailyDetails(school.id, card.id) : ""}
                  `).join("")
                  : `<span class="muted">Nenhum card preenchido no mês.</span>`}
              </div>
              <div class="school-total-general">
                <span>Total geral</span>
                <strong>${money(schoolMonthTotal(school.id))}</strong>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    </section>
  `;
}

function monthCardDailyDetails(schoolId, cardId) {
  const entries = completeEntriesFor({ month: state.selectedMonth, userId: state.user.id, schoolId })
    .filter(entry => entry.status !== "not_served")
    .map(entry => ({ date: entry.date, quantity: quantityNumber(entry.quantities?.[cardId]) }))
    .filter(item => item.quantity > 0)
    .sort((left, right) => left.date.localeCompare(right.date));
  return `<div class="school-card-daily-list">
    ${entries.length
      ? entries.map(item => `<div><span>${formatDateBR(item.date)}</span><strong>${item.quantity.toLocaleString("pt-BR")}</strong></div>`).join("")
      : `<span class="muted">Nenhuma quantidade registrada nesse card.</span>`}
  </div>`;
}

function myMonthBySchool(schools, dates) {
  if (!schools.length) return `<div class="empty">Nenhuma escola vinculada ao seu usu&aacute;rio.</div>`;
  return `
    <section class="month-school-list">
      ${schools.map(school => {
        const completeCount = dates.filter(date => isCompleteEntry(entryKey(date, school.id))).length;
        const collapsed = !state.expandedMonthSchools.has(school.id);
        const total = schoolMonthTotal(school.id);
        return `
          <article class="month-school ${collapsed ? "collapsed" : ""}">
            <button class="school-toggle" type="button" data-month-school-toggle="${school.id}" aria-expanded="${!collapsed}">
              <div>
                <h3>${school.shortName}</h3>
                <p class="muted">${school.route}${school.address ? ` &bull; ${school.address}` : ""}</p>
              </div>
              <div class="school-status">
                <span class="badge ${completeCount === dates.length ? "done" : "warn"}">${completeCount}/${dates.length} registradas</span>
                <span class="badge progress">${money(total)}</span>
                <span class="chevron">${collapsed ? "+" : "-"}</span>
              </div>
            </button>
            ${collapsed ? "" : `<div class="month-date-list">
              ${dates.map(date => monthDateRow(school, date)).join("")}
            </div>`}
          </article>
        `;
      }).join("")}
    </section>
  `;
}

function monthDateRow(school, date) {
  const entry = entryKey(date, school.id);
  const complete = isCompleteEntry(entry);
  const total = quantitiesTotal(entry?.quantities || {});
  const status = entry?.status === "not_served" ? "Sem atendimento" : complete ? "Preenchido" : "Pendente";
  const key = dateStateKey(school.id, date);
  const expanded = state.expandedMonthDates.has(key);
  const cards = filledCardLines(entry);
  return `
    <article class="month-date-card ${expanded ? "" : "collapsed"}">
      <button class="month-date-row" type="button" data-month-date-toggle="${key}" aria-expanded="${expanded}">
        <strong>${formatDateBR(date)}</strong>
        <span class="badge ${complete ? "done" : "warn"}">${status}</span>
        <span>${entry?.reason || ""}${launchedByOther(entry)}</span>
        <span>${complete ? money(total) : ""}</span>
        <span class="chevron">${expanded ? "-" : "+"}</span>
      </button>
      ${expanded ? `
        <div class="month-date-detail">
          <strong>Total da refei&ccedil;&atilde;o: ${money(total)}</strong>
          ${entry?.status === "not_served" ? `<span>Motivo: ${entry.reason}</span>` : cards.length ? `
            <div class="card-lines">
              ${cards.map(item => `
                <div class="card-line">
                  <span>${item.label}</span>
                  <strong>${item.qty}</strong>
                  <span>${money(quantityNumber(item.qty) * item.price)}</span>
                </div>
              `).join("")}
            </div>
          ` : `<span class="muted">Nenhum card preenchido nessa data.</span>`}
          ${entry?.notes ? `<span>Observa&ccedil;&atilde;o: ${entry.notes}</span>` : ""}
        </div>
      ` : ""}
    </article>
  `;
}

function apuracoesFilterKey(page = state.apuracoes.page) {
  return [page, state.apuracoesNutritionistFilter, state.apuracoesDateFilter, state.apuracoesRouteFilter].join("|");
}

async function loadApuracoesPage(page = 1) {
  const key = apuracoesFilterKey(page);
  state.apuracoes = { ...state.apuracoes, page, loading: true, error: "" };
  renderApuracoes();
  try {
    const params = new URLSearchParams({
      page: String(page),
      nutritionistId: state.apuracoesNutritionistFilter === "todos" ? "" : state.apuracoesNutritionistFilter,
      date: state.apuracoesDateFilter,
      route: state.apuracoesRouteFilter === "todas" ? "" : state.apuracoesRouteFilter
    });
    const result = await api(`/api/apuracoes?${params.toString()}`);
    if (state.view !== "apuracoes" || apuracoesFilterKey(page) !== key) return;
    state.apuracoes = { ...result, loading: false, loadedKey: key, error: "" };
  } catch (error) {
    state.apuracoes = { ...state.apuracoes, loading: false, loadedKey: key, error: error.message };
  }
  renderApuracoes();
}

function apuracaoStatus(entry) {
  if (entry.status === "not_served") return { label: "Sem atendimento", className: "warn" };
  if (isCompleteEntry(entry)) return { label: "Registrada", className: "done" };
  return { label: "Pendente", className: "warn" };
}

function adminApuracaoEntry(entry) {
  const school = state.db.schools.find(item => item.id === entry.schoolId);
  const user = state.db.users.find(item => item.id === entry.nutritionistId);
  const status = apuracaoStatus(entry);
  const expanded = state.expandedAdminEntries.has(entry.id);
  const cards = filledCardLines(entry);
  const total = quantitiesTotal(entry.quantities || {});
  return `
    <article class="admin-apuracao-entry ${expanded ? "" : "collapsed"}">
      <button class="admin-apuracao-toggle" type="button" data-admin-apuracao-toggle="${entry.id}" aria-expanded="${expanded}">
        <div class="admin-apuracao-main">
          <strong>${formatDateBR(entry.date)}</strong>
          <div><strong>${school?.shortName || entry.schoolId}</strong><span class="muted">${school?.route || "Sem região"}</span></div>
          <span class="muted">${user?.name || entry.nutritionistName || "Nutricionista não identificada"}</span>
        </div>
        <div class="admin-apuracao-summary">
          <span class="badge ${status.className}">${status.label}</span>
          ${entry.status === "served" && isCompleteEntry(entry) ? `<strong>${money(total)}</strong>` : ""}
          <span class="chevron">${expanded ? "-" : "+"}</span>
        </div>
      </button>
      ${expanded ? `
        <div class="admin-apuracao-detail">
          ${entry.status === "not_served" ? `<strong>Motivo: ${entry.reason || "Não informado"}</strong>` : cards.length ? `
            <div class="card-lines">
              ${cards.map(item => `<div class="card-line"><span>${item.label}</span><strong>${item.qty}</strong><span>${money(quantityNumber(item.qty) * item.price)}</span></div>`).join("")}
            </div>
            <strong>Total da refeição: ${money(total)}</strong>
          ` : `<span class="muted">Nenhum card preenchido.</span>`}
          ${entry.notes ? `<span>Observação: ${entry.notes}</span>` : ""}
        </div>
      ` : ""}
    </article>
  `;
}

function renderApuracoes() {
  const entries = state.apuracoes.entries || [];
  const totalPages = Math.max(1, Math.ceil((state.apuracoes.total || 0) / state.apuracoes.pageSize));
  const page = state.apuracoes.page || 1;
  const rangeStart = state.apuracoes.total ? ((page - 1) * state.apuracoes.pageSize) + 1 : 0;
  const rangeEnd = Math.min(page * state.apuracoes.pageSize, state.apuracoes.total || 0);
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Apurações</h1><p>Acompanhe os preenchimentos de todas as nutricionistas.</p></div>
    </div>
    <section class="panel apuracoes-filters">
      <div class="filters">
        <div class="field" style="min-width: 220px"><label>Nutricionista</label><select id="apuracoes-nutritionist"><option value="todos">Todas</option>${nutritionists().map(user => `<option value="${user.id}" ${state.apuracoesNutritionistFilter === user.id ? "selected" : ""}>${user.name}</option>`).join("")}</select></div>
        <div class="field" style="min-width: 180px"><label>Data</label><input id="apuracoes-date" type="date" value="${state.apuracoesDateFilter}" /></div>
        <div class="field" style="min-width: 220px"><label>Região</label><select id="apuracoes-route"><option value="todas">Todas</option>${routes().map(route => `<option value="${route}" ${state.apuracoesRouteFilter === route ? "selected" : ""}>${route}</option>`).join("")}</select></div>
        <button class="secondary" id="clear-apuracoes-filters" type="button">Limpar filtros</button>
      </div>
      <p class="status-line">${state.apuracoes.loading ? "Carregando apurações..." : state.apuracoes.error || `${state.apuracoes.total} preenchimento(s) encontrado(s).`}</p>
    </section>
    <section class="panel">
      <div class="admin-apuracoes-list">
        ${state.apuracoes.loading ? `<div class="empty">Carregando registros...</div>` : entries.length ? entries.map(adminApuracaoEntry).join("") : `<div class="empty">Nenhum preenchimento encontrado com os filtros selecionados.</div>`}
      </div>
      ${!state.apuracoes.loading && state.apuracoes.total ? `<div class="pagination" aria-label="Paginação das apurações">
        <span>Mostrando ${rangeStart} a ${rangeEnd} de ${state.apuracoes.total}</span>
        <button class="secondary" type="button" id="apuracoes-previous" ${page <= 1 ? "disabled" : ""}>Anterior</button>
        <strong>Página ${page} de ${totalPages}</strong>
        <button class="secondary" type="button" id="apuracoes-next" ${page >= totalPages ? "disabled" : ""}>Próxima</button>
      </div>` : ""}
    </section>
  `);
  $("#apuracoes-nutritionist").addEventListener("change", event => {
    state.apuracoesNutritionistFilter = event.target.value;
    state.expandedAdminEntries.clear();
    loadApuracoesPage(1);
  });
  $("#apuracoes-date").addEventListener("change", event => {
    state.apuracoesDateFilter = event.target.value;
    state.expandedAdminEntries.clear();
    loadApuracoesPage(1);
  });
  $("#apuracoes-route").addEventListener("change", event => {
    state.apuracoesRouteFilter = event.target.value;
    state.expandedAdminEntries.clear();
    loadApuracoesPage(1);
  });
  $("#clear-apuracoes-filters").addEventListener("click", () => {
    state.apuracoesNutritionistFilter = "todos";
    state.apuracoesDateFilter = "";
    state.apuracoesRouteFilter = "todas";
    state.expandedAdminEntries.clear();
    loadApuracoesPage(1);
  });
  $("#apuracoes-previous")?.addEventListener("click", () => loadApuracoesPage(page - 1));
  $("#apuracoes-next")?.addEventListener("click", () => loadApuracoesPage(page + 1));
  document.querySelectorAll("[data-admin-apuracao-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const entryId = event.currentTarget.dataset.adminApuracaoToggle;
      if (state.expandedAdminEntries.has(entryId)) state.expandedAdminEntries.delete(entryId);
      else state.expandedAdminEntries.add(entryId);
      renderApuracoes();
    });
  });
  if (!state.apuracoes.loading && state.apuracoes.loadedKey !== apuracoesFilterKey()) loadApuracoesPage(state.apuracoes.page || 1);
}

// Atualização leve: busca só os lançamentos de um mês e troca esse mês no estado (o resto do histórico continua).
async function refreshMonthData(month) {
  if (isStaticMode() || !/^\d{4}-\d{2}$/.test(month || "") || !state.db) {
    state.db = await api("/api/data");
    return;
  }
  const fresh = await api(`/api/data?months=${month}`);
  const others = (state.db.entries || []).filter(entry => entry.month !== month);
  delete fresh.partialMonths;
  state.db = { ...fresh, entries: [...others, ...(fresh.entries || [])] };
}

// Painel: atualiza sozinho a cada 2 minutos só com a aba visível; ao voltar para a aba, atualiza na hora.
const ADMIN_REFRESH_MS = 120000;
async function refreshDashboard({ force = false } = {}) {
  if (!state.user || state.user.role !== "admin" || state.view !== "dashboard" || state.adminPeriodDirty) return;
  if (!force && (document.hidden || state.adminRefreshing)) return;
  if (!force && Date.now() - (state.adminRefreshedAt || 0) < ADMIN_REFRESH_MS - 2000) return;
  state.adminRefreshing = true;
  try {
    const selectedMonth = state.selectedMonth;
    await refreshMonthData(selectedMonth);
    state.selectedMonth = selectedMonth;
    state.adminRefreshedAt = Date.now();
    if (state.view === "dashboard") renderDashboard();
  } finally {
    state.adminRefreshing = false;
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshDashboard().catch(() => {});
});

function renderDashboard() {
  state.adminRefreshedAt ||= Date.now();
  const monthEntries = completeEntriesFor({ month: state.selectedMonth });
  const sent = state.db.closures.filter(item => item.month === state.selectedMonth && item.status === "sent");
  const sentNames = [...new Set(sent.map(item => {
    return item.nutritionistName || state.db.users.find(user => user.id === item.nutritionistId)?.name;
  }).filter(Boolean))].sort((left, right) => left.localeCompare(right, "pt-BR"));
  const expectedDays = expectedBusinessDays();
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Painel da Coordenação</h1><p>Acompanhe preenchimentos, responsáveis e pendências.</p></div>
      <div class="toolbar">
        <div class="field" style="min-width: 180px"><label>Mês</label><input id="month" type="month" value="${state.selectedMonth}" /></div>
        <div class="field" style="width: 150px"><label>Dias úteis</label><input id="working-days" type="number" min="1" max="31" inputmode="numeric" value="${expectedDays}" /></div>
        <button class="primary" id="save-period" ${state.isSaving ? "disabled" : ""}>${state.isSaving ? "Salvando..." : "Salvar competência"}</button>
        <button class="secondary" id="dashboard-refresh" title="Buscar os lançamentos mais recentes deste mês" ${state.adminRefreshing ? "disabled" : ""}>${state.adminRefreshing ? "Atualizando..." : "Atualizar"}</button>
        <span class="status-line">${state.message}</span>
      </div>
    </div>
    <section class="grid cols-3 dashboard-metrics">
      <div class="metric"><strong>${state.db.schools.length}</strong><span>Escolas cadastradas</span></div>
      <div class="metric"><strong>${monthEntries.length}</strong><span>Dias preenchidos</span></div>
      <div class="metric"><strong>${new Set(monthEntries.map(e => e.schoolId)).size}</strong><span>Escolas preenchidas</span></div>
      <div class="metric finalizations-metric">
        <div class="finalizations-summary">
          <strong>${sent.length}</strong>
          <span>Envios finais</span>
        </div>
        ${sentNames.length
          ? `<div class="finalizations-list" aria-label="Nutricionistas que finalizaram">
              ${sentNames.map(name => `<span class="finalization-person">${name}</span>`).join("")}
            </div>`
          : `<div class="finalizations-empty">Nenhuma nutricionista finalizou esta compet&ecirc;ncia.</div>`}
      </div>
    </section>
    <div class="filters">
      <div class="field" style="min-width: 220px"><label>Rota</label><select id="route-filter"><option value="todas">Todas</option>${routes().map(route => `<option ${state.routeFilter === route ? "selected" : ""}>${route}</option>`).join("")}</select></div>
      <div class="field" style="min-width: 220px"><label>Nutricionista</label><select id="nutri-filter"><option value="todos">Todas</option>${nutritionists().map(user => `<option value="${user.id}" ${state.nutritionistFilter === user.id ? "selected" : ""}>${user.name}</option>`).join("")}</select></div>
    </div>
    ${adminSchoolTable()}
  `);
  $("#month").addEventListener("change", event => {
    state.selectedMonth = event.target.value;
    state.adminPeriodDirty = true;
    state.message = "";
    renderDashboard();
  });
  $("#working-days").addEventListener("input", () => {
    state.adminPeriodDirty = true;
  });
  $("#save-period").addEventListener("click", async () => {
    const month = $("#month").value;
    const workingDays = Math.trunc(Number($("#working-days").value));
    if (!/^\d{4}-\d{2}$/.test(month) || workingDays < 1 || workingDays > 31) {
      state.message = "Informe uma competência e uma quantidade de dias úteis entre 1 e 31.";
      renderDashboard();
      return;
    }
    state.selectedMonth = month;
    state.db.settings.currentMonth = month;
    setExpectedBusinessDays(month, workingDays);
    if (typeof syncModuleMonths === "function") syncModuleMonths();
    state.adminPeriodDirty = false;
    await saveDb(`Competência global atualizada para ${formatMonthBR(month)} com ${workingDays} dias úteis.`);
    if (state.message.startsWith("Nao foi possivel salvar")) state.adminPeriodDirty = true;
  });
  $("#route-filter").addEventListener("change", event => {
    state.routeFilter = event.target.value;
    render();
  });
  $("#nutri-filter").addEventListener("change", event => {
    state.nutritionistFilter = event.target.value;
    render();
  });
  document.querySelectorAll("[data-admin-school-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const schoolId = event.currentTarget.dataset.adminSchoolToggle;
      if (state.expandedAdminSchools.has(schoolId)) state.expandedAdminSchools.delete(schoolId);
      else state.expandedAdminSchools.add(schoolId);
      render();
    });
  });
  document.querySelectorAll("[data-admin-date-toggle]").forEach(button => {
    button.addEventListener("click", event => {
      const key = event.currentTarget.dataset.adminDateToggle;
      if (state.expandedAdminDates.has(key)) state.expandedAdminDates.delete(key);
      else state.expandedAdminDates.add(key);
      render();
    });
  });

  $("#dashboard-refresh")?.addEventListener("click", async event => {
    event.currentTarget.disabled = true;
    event.currentTarget.textContent = "Atualizando...";
    try {
      await refreshDashboard({ force: true });
    } catch (error) {
      state.message = error.message;
      renderDashboard();
    }
  });

  if (state.adminRefreshTimer) clearInterval(state.adminRefreshTimer);
  state.adminRefreshTimer = setInterval(() => {
    // Mantém a tela atual se a atualização em segundo plano falhar.
    refreshDashboard().catch(() => {});
  }, 30000);
}

function adminSchoolTable() {
  let schools = state.db.schools;
  const expectedDays = expectedBusinessDays();
  if (state.routeFilter !== "todas") schools = schools.filter(school => school.route === state.routeFilter);
  if (state.nutritionistFilter !== "todos") schools = schools.filter(school => school.nutritionistIds.includes(state.nutritionistFilter));
  return `
    <div class="table-wrap">
      <table class="responsive-table admin-progress-table">
        <thead><tr><th>Escola</th><th>Rota</th><th>Respons&aacute;veis</th><th>Preenchimento</th><th>Status</th></tr></thead>
        <tbody>
          ${schools.map(school => {
            // Painel é por escola: conta os dias preenchidos da escola, seja quem for que lançou (troca de responsável).
            const entries = completeEntriesFor({ month: state.selectedMonth, schoolId: school.id });
            const filledDays = new Set(entries.map(entry => entry.date)).size;
            const percent = Math.min(100, (filledDays / expectedDays) * 100);
            const displayPercent = percent.toLocaleString("pt-BR", { maximumFractionDigits: 1 });
            const status = percent === 0 ? "pendente" : percent >= 100 ? "completo" : "em andamento";
            const badgeClass = percent === 0 ? "warn" : percent >= 100 ? "done" : "progress";
            const names = school.nutritionistIds.map(id => state.db.users.find(user => user.id === id)?.name).filter(Boolean).join(", ");
            const expanded = state.expandedAdminSchools.has(school.id);
            return `<tr class="admin-school-row ${expanded ? "expanded" : ""}">
              <td data-label="Escola">
                <button class="admin-school-button" type="button" data-admin-school-toggle="${school.id}" aria-expanded="${expanded}">
                  <span>${school.shortName}</span>
                  <span class="chevron">${expanded ? "-" : "+"}</span>
                </button>
              </td>
              <td data-label="Rota">${school.route}</td>
              <td data-label="Respons&aacute;veis">${names || "Sem respons&aacute;vel"}</td>
              <td data-label="Preenchimento">
                <div class="progress-cell">
                  <strong>${displayPercent}%</strong>
                  <span>${filledDays} de ${expectedDays} dias</span>
                  <div class="progress-bar"><i style="width:${percent}%"></i></div>
                </div>
              </td>
              <td data-label="Status"><span class="badge ${badgeClass}">${status}</span></td>
            </tr>
            ${expanded ? `<tr class="admin-detail-row"><td colspan="5">${adminSchoolDetail(school)}</td></tr>` : ""}`;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

// Painel é por escola: os lançamentos do dia valem para a escola, seja quem for que lançou.
function adminDateEntries(schoolId, date) {
  return entriesFor({ schoolId, date });
}

function adminSchoolMaxCardRecords(school, dates) {
  const maxByCard = new Map();
  dates.forEach(date => {
    adminDateEntries(school.id, date)
      .filter(entry => isCompleteEntry(entry) && entry.status !== "not_served")
      .forEach(entry => {
        Object.entries(entry.quantities || {}).forEach(([cardId, quantity]) => {
          const value = quantityNumber(quantity);
          if (!value || value <= (maxByCard.get(cardId)?.quantity || 0)) return;
          const card = state.db.cards.find(item => item.id === cardId);
          maxByCard.set(cardId, {
            label: card?.label || cardId,
            quantity: value,
            date: entry.date
          });
        });
      });
  });
  return [...maxByCard.values()].sort((a, b) => b.quantity - a.quantity);
}

function adminSchoolCardTotals(school, dates) {
  const totals = new Map();
  dates.forEach(date => {
    adminDateEntries(school.id, date)
      .filter(entry => isCompleteEntry(entry) && entry.status !== "not_served")
      .forEach(entry => {
        Object.entries(entry.quantities || {}).forEach(([cardId, quantity]) => {
          const value = quantityNumber(quantity);
          if (!value) return;
          totals.set(cardId, (totals.get(cardId) || 0) + value);
        });
      });
  });
  return state.db.cards
    .map(card => ({
      label: card.label,
      quantity: totals.get(card.id) || 0,
      total: (totals.get(card.id) || 0) * Number(card.price || 0)
    }))
    .filter(item => item.quantity > 0)
    .sort((a, b) => a.label.localeCompare(b.label, "pt-BR", { numeric: true }));
}

function adminSchoolDetail(school) {
  const dates = businessDates();
  const filled = dates.filter(date => adminDateEntries(school.id, date).some(isCompleteEntry)).length;
  const pending = Math.max(dates.length - filled, 0);
  const total = dates.reduce((sum, date) => {
    return sum + adminDateEntries(school.id, date).filter(isCompleteEntry).reduce((daySum, entry) => daySum + quantitiesTotal(entry.quantities), 0);
  }, 0);
  const maxCardRecords = adminSchoolMaxCardRecords(school, dates);
  const cardTotals = adminSchoolCardTotals(school, dates);
  return `
    <section class="admin-school-detail">
      <div class="admin-detail-summary">
        <span><strong>${filled}</strong> preenchidas</span>
        <span><strong>${pending}</strong> pendentes</span>
        <span><strong>${money(total)}</strong> total estimado</span>
        ${maxCardRecords.length ? `
          <div class="admin-max-card-summary" aria-label="Maiores registros por card">
            ${maxCardRecords.map(item => `
              <span>
                <strong>${item.label}</strong> - ${item.quantity.toLocaleString("pt-BR")} | ${formatDateBR(item.date)}
              </span>
            `).join("")}
          </div>
        ` : ""}
      </div>
      ${cardTotals.length ? `
        <div class="admin-school-card-total-panel">
          <div class="school-total-item admin-school-total-item">
            <span>${school.shortName}</span>
            <div class="school-card-totals">
              ${cardTotals.map(item => `
                <div class="school-card-total-line">
                  <span>${item.label}</span>
                  <strong>${item.quantity.toLocaleString("pt-BR")}</strong>
                </div>
              `).join("")}
            </div>
            <div class="school-total-general">
              <span>Total geral</span>
              <strong>${money(total)}</strong>
            </div>
          </div>
        </div>
      ` : ""}
      <div class="admin-date-list">
        ${dates.map(date => adminDateCard(school, date)).join("")}
      </div>
    </section>
  `;
}

function adminDateCard(school, date) {
  const entries = adminDateEntries(school.id, date);
  const completeEntries = entries.filter(isCompleteEntry);
  const complete = completeEntries.length > 0;
  const total = completeEntries.reduce((sum, entry) => sum + quantitiesTotal(entry.quantities), 0);
  const status = complete ? (completeEntries.some(entry => entry.status === "not_served") ? "Sem atendimento" : "Preenchido") : "Pendente";
  const key = dateStateKey(school.id, date);
  const expanded = state.expandedAdminDates.has(key);
  return `
    <article class="admin-date-card ${expanded ? "" : "collapsed"}">
      <button class="month-date-row" type="button" data-admin-date-toggle="${key}" aria-expanded="${expanded}">
        <strong>${formatDateBR(date)}</strong>
        <span class="badge ${complete ? "done" : "warn"}">${status}</span>
        <span>${completeEntries.map(entry => entry.nutritionistName).filter(Boolean).join(", ")}</span>
        <span>${complete ? money(total) : ""}</span>
        <span class="chevron">${expanded ? "-" : "+"}</span>
      </button>
      ${expanded ? `<div class="admin-date-detail">${adminDateDetail(entries, completeEntries)}</div>` : ""}
    </article>
  `;
}

function adminDateDetail(entries, completeEntries) {
  if (!entries.length) return `<span class="muted">Nenhum preenchimento iniciado nessa data.</span>`;
  if (!completeEntries.length) return `<span class="muted">Preenchimento iniciado, mas ainda pendente de finaliza&ccedil;&atilde;o.</span>`;
  return completeEntries.map(entry => {
    const total = quantitiesTotal(entry.quantities);
    const cards = filledCardLines(entry);
    return `
      <div class="admin-entry-detail">
        <div class="admin-entry-head">
          <strong>${entry.nutritionistName || "Nutricionista"}</strong>
          <span>${entry.status === "not_served" ? "Sem atendimento" : `Total: ${money(total)}`}</span>
        </div>
        ${entry.status === "not_served" ? `<span>Motivo: ${entry.reason}</span>` : cards.length ? `
          <div class="card-lines">
            ${cards.map(item => `
              <div class="card-line">
                <span>${item.label}</span>
                <strong>${item.qty}</strong>
                <span>${money(quantityNumber(item.qty) * item.price)}</span>
              </div>
            `).join("")}
          </div>
        ` : `<span class="muted">Nenhum card preenchido.</span>`}
        ${entry.notes ? `<span>Observa&ccedil;&atilde;o: ${entry.notes}</span>` : ""}
      </div>
    `;
  }).join("");
}
function renderConfig() {
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Configurações</h1><p>Defina nutricionistas, rotas e escolas sob responsabilidade.</p></div>
      <button class="primary" id="add-user">Nova nutricionista</button>
    </div>
    ${typeof trainingConfigPanel === "function" ? trainingConfigPanel() : ""}
    <section class="panel">
      <h2>Nutricionistas</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Nome</th><th>Usuário</th><th>Senha</th><th>Escolas</th><th>Ações</th></tr></thead>
          <tbody>${nutritionists().map(userRow).join("")}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="section-head">
        <h2>Perfil ADM</h2>
        <button class="secondary" id="add-adm" type="button">Novo usuário ADM</button>
      </div>
      <p class="status-line">O perfil ADM confere o Controle de KM e a Capacitação enviados pelas nutricionistas. Não tem acesso às apurações.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Nome</th><th>Usuário</th><th>Senha</th><th>Escolas</th><th>Ações</th></tr></thead>
          <tbody>${state.db.users.filter(user => user.role === "adm" && user.active !== false).map(userRow).join("") || `<tr><td colspan="5">Nenhum usuário ADM.</td></tr>`}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="section-head">
        <h2>Perfil Qualidade</h2>
        <button class="secondary" id="add-qualidade" type="button">Novo usuário Qualidade</button>
      </div>
      <p class="status-line">O perfil Qualidade vê o módulo de Capacitação com a mesma tela da coordenação. Não tem acesso às outras telas.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Nome</th><th>Usuário</th><th>Senha</th><th>Escolas</th><th>Ações</th></tr></thead>
          <tbody>${state.db.users.filter(user => user.role === "qualidade" && user.active !== false).map(userRow).join("") || `<tr><td colspan="5">Nenhum usuário Qualidade.</td></tr>`}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="section-head">
        <h2>Perfil Manutenção</h2>
        <button class="secondary" id="add-manutencao" type="button">Novo usuário Manutenção</button>
      </div>
      <p class="status-line">O perfil Manutenção vê apenas o Controle de KM.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Nome</th><th>Usuário</th><th>Senha</th><th>Escolas</th><th>Ações</th></tr></thead>
          <tbody>${state.db.users.filter(user => user.role === "manutencao" && user.active !== false).map(userRow).join("") || `<tr><td colspan="5">Nenhum usuário Manutenção.</td></tr>`}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="section-head">
        <h2>Vínculo por escola</h2>
        <button class="secondary" id="add-school" type="button">Adicionar Escola</button>
      </div>
      <div class="filters">
        <div class="field" style="min-width:220px"><label>Rota</label><select id="route-filter"><option value="todas">Todas</option>${routes().map(route => `<option ${state.routeFilter === route ? "selected" : ""}>${route}</option>`).join("")}</select></div>
      </div>
      ${assignmentTable()}
      <p class="status-line">${state.message}</p>
    </section>
  `);
  if (typeof bindTrainingConfigPanel === "function") bindTrainingConfigPanel();
  $("#add-adm").addEventListener("click", () => {
    const count = state.db.users.filter(user => user.role === "adm").length;
    state.db.users.push({ id: uid("user"), name: "Novo ADM", username: `adm${count + 1}`, password: "", role: "adm", active: true });
    saveDb("Usuário ADM criado. Defina nome, usuário e senha na tabela.");
  });
  $("#add-qualidade").addEventListener("click", () => {
    const count = state.db.users.filter(user => user.role === "qualidade").length;
    state.db.users.push({ id: uid("user"), name: "Novo Qualidade", username: `qualidade${count + 1}`, password: "", role: "qualidade", active: true });
    saveDb("Usuário Qualidade criado. Defina nome, usuário e senha na tabela.");
  });
  $("#add-manutencao").addEventListener("click", () => {
    const count = state.db.users.filter(user => user.role === "manutencao").length;
    state.db.users.push({ id: uid("user"), name: "Novo Manutenção", username: `manutencao${count + 1}`, password: "", role: "manutencao", active: true });
    saveDb("Usuário Manutenção criado. Defina nome, usuário e senha na tabela.");
  });
  $("#add-user").addEventListener("click", () => {
    state.db.users.push({ id: uid("user"), name: "Nova Nutricionista", username: `nutri${nutritionists().length + 1}`, password: "", role: "nutritionist", active: true });
    saveDb("Nutricionista criada.");
  });
  $("#add-school").addEventListener("click", () => {
    const nextRow = Math.max(0, ...state.db.schools.map(school => Number(school.row) || 0)) + 1;
    const firstNutritionist = nutritionists()[0]?.id || "";
    const route = state.routeFilter !== "todas" ? state.routeFilter : routeOptions()[0] || "GRE CENTRO";
    const school = {
      id: uid("school"),
      row: nextRow,
      name: `Nova escola ${nextRow}`,
      shortName: `Nova escola ${nextRow}`,
      route,
      company: "",
      address: "",
      active: true,
      nutritionistIds: firstNutritionist ? [firstNutritionist] : []
    };
    state.db.schools.push(school);
    saveDb("Escola criada. Ajuste nome, rota e nutricionista na tabela.");
  });
  document.querySelectorAll("[data-user-field]").forEach(input => {
    input.addEventListener("change", event => {
      const user = state.db.users.find(item => item.id === event.target.dataset.user);
      const field = event.target.dataset.userField;
      if (field !== "password" && !event.target.value.trim()) {
        // sem nome, a pessoa aparece como "?" em todos os módulos
        event.target.value = user[field];
        toast(field === "name" ? "O nome não pode ficar vazio. Se a pessoa saiu, use Desativar." : "O usuário não pode ficar vazio.", "error");
        return;
      }
      user[field] = event.target.value;
      saveDb("Dados da nutricionista atualizados.");
    });
  });
  document.querySelectorAll("[data-delete-user]").forEach(button => {
    button.addEventListener("click", () => {
      const id = button.dataset.deleteUser;
      state.db.users.find(user => user.id === id).active = false;
      state.db.schools.forEach(school => (school.nutritionistIds = school.nutritionistIds.filter(item => item !== id)));
      saveDb("Nutricionista desativada.");
    });
  });
  $("#route-filter").addEventListener("change", event => {
    state.routeFilter = event.target.value;
    render();
  });
  document.querySelectorAll("[data-school-field]").forEach(input => {
    input.addEventListener("change", event => {
      const school = state.db.schools.find(item => item.id === event.target.dataset.school);
      const value = event.target.value.trim();
      school[event.target.dataset.schoolField] = value;
      if (event.target.dataset.schoolField === "shortName") school.name = value;
      saveDb("Escola atualizada.");
    });
  });
  document.querySelectorAll("[data-school-route]").forEach(select => {
    select.addEventListener("change", event => {
      const school = state.db.schools.find(item => item.id === event.target.dataset.schoolRoute);
      school.route = event.target.value;
      saveDb("Rota da escola atualizada.");
    });
  });
  document.querySelectorAll("[data-school-nutritionist]").forEach(select => {
    select.addEventListener("change", event => {
      const school = state.db.schools.find(item => item.id === event.target.dataset.schoolNutritionist);
      school.nutritionistIds = event.target.value ? [event.target.value] : [];
      saveDb("Vínculo atualizado.");
    });
  });
}

function userRow(user) {
  const count = state.db.schools.filter(school => school.nutritionistIds.includes(user.id)).length;
  return `
    <tr>
      <td><input data-user="${user.id}" data-user-field="name" value="${user.name}" /></td>
      <td><input data-user="${user.id}" data-user-field="username" value="${user.username}" /></td>
      <td><input data-user="${user.id}" data-user-field="password" value="${user.password}" /></td>
      <td>${count}</td>
      <td><button class="danger" data-delete-user="${user.id}">Desativar</button></td>
    </tr>
  `;
}

function assignmentTable() {
  let schools = state.db.schools;
  if (state.routeFilter !== "todas") schools = schools.filter(school => school.route === state.routeFilter);
  const routeChoices = routeOptions();
  const nutritionistChoices = nutritionists();
  return `
    <div class="table-wrap">
      <table class="config-school-table">
        <thead><tr><th>Escola</th><th>Rota</th><th>Nutricionista</th></tr></thead>
        <tbody>
          ${schools.map(school => {
            const selectedNutritionist = school.nutritionistIds?.[0] || "";
            return `
              <tr>
              <td>
                <input
                  data-school="${school.id}"
                  data-school-field="shortName"
                  value="${school.shortName || school.name || ""}"
                  aria-label="Nome da escola"
                />
              </td>
              <td>
                <select data-school-route="${school.id}" aria-label="Rota da escola">
                  ${routeChoices.map(route => `
                    <option value="${route}" ${school.route === route ? "selected" : ""}>${route}</option>
                  `).join("")}
                </select>
              </td>
              <td>
                <select data-school-nutritionist="${school.id}" aria-label="Nutricionista responsavel">
                  <option value="">Sem responsavel</option>
                  ${nutritionistChoices.map(user => `
                    <option value="${user.id}" ${selectedNutritionist === user.id ? "selected" : ""}>${user.name}</option>
                  `).join("")}
                </select>
              </td>
            </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderExport() {
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Exportação</h1><p>Gere uma única planilha consolidada para a coordenação.</p></div>
    </div>
    <section class="panel">
      <div class="toolbar">
        <div class="field" style="min-width: 180px"><label>Mês</label><input id="month" type="month" value="${state.selectedMonth}" /></div>
        <button class="primary" id="export">Gerar Excel consolidado</button>
      </div>
      <p class="status-line">${state.message}</p>
    </section>
    <section class="panel">
      <h2>Exportações recentes</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Mês</th><th>Arquivo</th><th>Criado em</th></tr></thead>
          <tbody>${(state.db.exports || []).slice().reverse().map(item => `<tr><td>${item.month}</td><td><a href="/exports/${item.filename}">${item.filename}</a></td><td>${item.createdAt}</td></tr>`).join("") || `<tr><td colspan="3">Nenhuma exportação gerada.</td></tr>`}</tbody>
        </table>
      </div>
    </section>
  `);
  $("#month").addEventListener("change", event => {
    state.selectedMonth = event.target.value;
    state.message = "";
    renderExport();
  });
  $("#export").addEventListener("click", async () => {
    const month = $("#month").value;
    state.selectedMonth = month;
    state.message = `Gerando planilha de ${month}...`;
    renderExport();
    try {
      const result = await api("/api/export", { method: "POST", body: { month } });
      if (result.base64) downloadBase64File(result);
      state.db = await api("/api/data");
      state.selectedMonth = month;
      state.message = `Planilha de ${month} gerada: ${result.filename}`;
      renderExport();
    } catch (error) {
      state.message = error.message;
      renderExport();
    }
  });
}

function renderMaximumExport() {
  const history = (state.db.exports || []).filter(item => item.filename.includes("maximos"));
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Exportação - Máximo</h1><p>Exporte o maior valor diário de cada card por escola e mês.</p></div>
    </div>
    <section class="panel">
      <div class="toolbar">
        <button class="primary" id="export-maximum">Gerar Excel de máximos de todos os meses</button>
      </div>
      <p class="status-line">O máximo considera a maior quantidade diária registrada em cada card, por escola e mês.</p>
      <p class="status-line">O arquivo inclui todos os meses disponíveis e pode ser filtrado pela coluna Mês no Excel.</p>
      <p class="status-line">${state.message}</p>
    </section>
    <section class="panel">
      <h2>Exportações de máximos recentes</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Mês</th><th>Arquivo</th><th>Criado em</th></tr></thead>
      <tbody>${history.slice().reverse().map(item => `<tr><td>${item.month}</td><td><a href="/exports/${item.filename}">${item.filename}</a></td><td>${item.createdAt}</td></tr>`).join("") || `<tr><td colspan="3">Nenhuma exportação de máximos gerada.</td></tr>`}</tbody>
        </table>
      </div>
    </section>
  `);
  $("#export-maximum").addEventListener("click", async () => {
    state.message = "Gerando máximos de todos os meses...";
    renderMaximumExport();
    try {
      const result = await api("/api/export-maximo", { method: "POST", body: {} });
      if (result.base64) downloadBase64File(result);
      state.db = await api("/api/data");
      state.message = `Planilha de máximos gerada: ${result.filename}`;
      renderMaximumExport();
    } catch (error) {
      state.message = error.message;
      renderMaximumExport();
    }
  });
}

function renderNotServedExport() {
  const history = (state.db.exports || []).filter(item => item.filename.includes("sem-atendimento"));
  shell(`
    <div class="topbar">
      <div class="page-title"><h1>Exportação - Sem Atendimento</h1><p>Exporte todas as escolas e datas sem atendimento registrado.</p></div>
    </div>
    <section class="panel">
      <div class="toolbar">
        <button class="primary" id="export-not-served">Gerar Excel de sem atendimento</button>
      </div>
      <p class="status-line">O arquivo reúne todos os meses disponíveis. Use o filtro da coluna Mês para consultar uma competência.</p>
      <p class="status-line">${state.message}</p>
    </section>
    <section class="panel">
      <h2>Exportações de sem atendimento recentes</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Arquivo</th><th>Criado em</th></tr></thead>
          <tbody>${history.slice().reverse().map(item => `<tr><td><a href="/exports/${item.filename}">${item.filename}</a></td><td>${item.createdAt}</td></tr>`).join("") || `<tr><td colspan="2">Nenhuma exportação gerada.</td></tr>`}</tbody>
        </table>
      </div>
    </section>
  `);
  $("#export-not-served").addEventListener("click", async () => {
    state.message = "Gerando relatório de sem atendimento de todos os meses...";
    renderNotServedExport();
    try {
      const result = await api("/api/export-sem-atendimento", { method: "POST", body: {} });
      if (result.base64) downloadBase64File(result);
      state.db = await api("/api/data");
      state.message = `Relatório gerado: ${result.filename}`;
      renderNotServedExport();
    } catch (error) {
      state.message = error.message;
      renderNotServedExport();
    }
  });
}

function render() {
  if (state.view !== "dashboard" && state.adminRefreshTimer) {
    clearInterval(state.adminRefreshTimer);
    state.adminRefreshTimer = null;
  }
  if (!state.user) return renderLogin();
  if (state.view === "lancamentos") return renderNutritionistForm();
  if (state.view === "meu-mes") return renderMyMonth();
  if (state.view === "dashboard") return renderDashboard();
  if (state.view === "apuracoes") return renderApuracoes();
  if (state.view === "config") return renderConfig();
  if (state.view === "exportar") return renderExport();
  if (state.view === "exportar-maximo") return renderMaximumExport();
  if (state.view === "exportar-sem-atendimento") return renderNotServedExport();
  if (typeof renderModuleView === "function" && renderModuleView(state.view)) return;
  state.view = homeView();
  return render();
}

function legacyInitialLoadDisabled() {
  if (state.sessionToken && !isStaticMode()) {
    return loadData()
      .then(async () => {
        state.user = adoptUser(state.db.currentUser || state.db.users[0] || null);
        if (typeof loadModules === "function") await loadModules();
        state.view = restoredView();
        render();
      })
      .catch(() => {
        state.sessionToken = "";
        localStorage.removeItem(authStorageKey());
        renderLogin();
      });
  }
  if (isStaticMode()) {
    return loadData().then(() => renderLogin());
  }
  renderLogin();
  return Promise.resolve();
}

window.addEventListener("DOMContentLoaded", () => legacyInitialLoadDisabled());
