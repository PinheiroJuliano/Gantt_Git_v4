'use strict';

/* ─── CONSTANTS & STATE ─────────────────────────────────────────────────── */
const STORE_PROJECTS  = 'gantt_projects_v1';
const STORE_ACTIVE    = 'gantt_active_project_v1';
const STORE_THEME     = 'gantt_theme_v1';
const ADMIN_EMAIL     = 'pisjuliano@gmail.com';
const MODULE_EXTERNAL  = 'external';

const TODAY = (() => { const d = new Date(); d.setHours(0,0,0,0); return d; })();

const STATUS_COLORS = {
  'Andamento':'var(--blue)','Pausada':'var(--amber)',
  'Concluída':'var(--green)','Aguardando':'var(--gray)','Não iniciada':'var(--gray)',
};
const STATUS_CLASS = {
  'Andamento':'sb-a','Pausada':'sb-p',
  'Concluída':'sb-c','Aguardando':'sb-w','Não iniciada':'sb-w',
};
const FIBONACCI_WEIGHTS = [1,2,3,5,8,13,21];
const IMPACT_LEVELS   = ['Baixo','Médio','Alto'];
const IMPACT_COLORS   = { 'Baixo':'var(--gray)', 'Médio':'var(--amber)', 'Alto':'var(--red)' };
const PRIORITY_LEVELS = ['Baixa','Média','Alta','Urgente'];
const PRIORITY_COLORS = { 'Baixa':'var(--gray)', 'Média':'var(--amber)', 'Alta':'var(--orange)', 'Urgente':'var(--red)' };

const SUM_CLASS = {
  'Andamento':'s-a','Pausada':'s-p',
  'Concluída':'s-c','Aguardando':'s-w','Não iniciada':'s-w',
};
const MS_COLOR_POOL = ['#2e6fcc', '#2f9e44', '#f08c00', '#e03131', '#7048e8', '#0ca678', '#495057', '#d6336c'];
const DEFAULT_KANBAN_COLUMNS = [
  { id: 'todo',  name: 'A Fazer',   color: 'var(--gray)', order: 0, isDoneColumn: false },
  { id: 'doing', name: 'Fazendo',   color: 'var(--blue)', order: 1, isDoneColumn: false },
  { id: 'done',  name: 'Concluído', color: 'var(--green)',order: 2, isDoneColumn: true  },
];

let allIssues         = [];  // tasks do Kanban (nome mantido pra não quebrar o Gantt/macro/external que já leem allIssues)
let internalMilestones= [];  // = Sprints (rótulo na UI); campo/estrutura não muda
let phases  = [];  // Fase (novo, nível acima do Milestone)
let periods = [];  // Milestone (novo, nível entre Fase e Sprint) — [{id,name,start,end,color,phaseId}]
let timeline          = null;
let macroTimeline     = null;
let db                = null;
let externalTimeline  = null;
let externalExpandedMilestones = new Set();
let taskUnsubscribe   = null;  // unsubscribe() do listener onSnapshot ativo em gantt/{projectDocId}/tasks
let msSaveFeedbackTimer = null;  // timer do aviso "Sprint salva." no formulário

const IS_EXTERNAL_MODE = new URLSearchParams(window.location.search).has('externo') ||
                         new URLSearchParams(window.location.search).has('external');

/* Auth state */
let currentUser  = null;  // firebase.User
let userProfile  = null;  // { role, allowedProjects, allowedModules, displayName }

/* ─── MULTI-PROJECT STATE ────────────────────────────────────────────────── */
/*
  projects: [{
    id: 'proj_<ts>',
    name: 'EPC',
    kanbanColumns: [{ id, name, color, order, isDoneColumn }],
    firebaseConfig: {...} | null,
  }]
  activeProjectId: string | null
*/
let projects         = [];
let activeProjectId  = null;

function getActiveProject() {
  return projects.find(p => p.id === activeProjectId) || null;
}

/* ─── PROJECTS STORE ─────────────────────────────────────────────────────── */
function saveProjectsLocal() {
  localStorage.setItem(STORE_PROJECTS, JSON.stringify(projects));
  localStorage.setItem(STORE_ACTIVE,   activeProjectId || '');
  saveProjectsToCloud();
}
function loadProjectsLocal() {
  try { projects = JSON.parse(localStorage.getItem(STORE_PROJECTS) || '[]'); } catch { projects = []; }
  activeProjectId = localStorage.getItem(STORE_ACTIVE) || null;
  if (activeProjectId && !projects.find(p => p.id === activeProjectId)) activeProjectId = null;
}

/* Documento "raiz" no Firestore que guarda a LISTA de projetos cadastrados.
   Isso é o que permite acessar os mesmos projetos de qualquer dispositivo. */
async function saveProjectsToCloud() {
  if (!db) return;
  try {
    await db.collection('gantt').doc('projects_registry').set({
      projects,
      activeProjectId,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  } catch(e) { console.error('Erro ao salvar lista de projetos no Firestore:', e); }
}

async function loadProjectsFromCloud() {
  if (!db) return false;
  try {
    const doc = await db.collection('gantt').doc('projects_registry').get();
    if (doc.exists) {
      const data = doc.data() || {};
      if (Array.isArray(data.projects) && data.projects.length) {
        projects = data.projects;
        // Só usa o activeProjectId salvo na nuvem se ainda não houver um local
        // (assim cada dispositivo pode estar olhando um projeto diferente)
        if (!activeProjectId || !projects.find(p => p.id === activeProjectId)) {
          activeProjectId = data.activeProjectId && projects.find(p => p.id === data.activeProjectId)
            ? data.activeProjectId
            : projects[0].id;
        }
        saveProjectsLocalRaw(); // espelha no localStorage sem re-disparar save na nuvem
        return true;
      }
    }
  } catch(e) { console.error('Erro ao carregar lista de projetos do Firestore:', e); }
  return false;
}

/* Versão "crua" que só grava local, sem chamar saveProjectsToCloud (evita loop) */
function saveProjectsLocalRaw() {
  localStorage.setItem(STORE_PROJECTS, JSON.stringify(projects));
  localStorage.setItem(STORE_ACTIVE,   activeProjectId || '');
}

/* ─── FIREBASE PER-PROJECT ───────────────────────────────────────────────── */
function initFirebase(fCfg) {
  db = null;
  if (!fCfg || !fCfg.projectId || !fCfg.apiKey || fCfg.apiKey === 'SUA_API_KEY') return;
  try {
    if (!firebase.apps.length) firebase.initializeApp(fCfg);
    db = firebase.firestore();
    console.log('Firebase inicializado:', fCfg.projectId);
  } catch(e) { console.error('Firebase init error:', e); }
}

/* Chave do documento no Firestore — isolada por projeto */
function projectDocId() {
  const proj = getActiveProject();
  if (!proj) return 'database';
  return `project_${proj.id}`;
}

/* ─── AUTH ─────────────────────────────────────────────────────────────────── */

const DEFAULT_PENDING_TITLE = 'Cadastro recebido!';
const DEFAULT_PENDING_MSG = 'Seu acesso ainda não foi liberado. Um administrador irá analisar seu cadastro e configurar quais projetos você poderá visualizar.\n\nPor favor, tente novamente mais tarde.';

/* Mostra/oculta as telas principais do app */
function showAppUI()     { document.body.classList.remove('auth-checking'); document.getElementById('loginScreen')?.style && (document.getElementById('loginScreen').style.display = 'none');   document.getElementById('pendingScreen')?.style && (document.getElementById('pendingScreen').style.display = 'none'); }
function showLoginUI()   { document.body.classList.remove('auth-checking'); document.getElementById('loginScreen').style.display = '';  document.getElementById('pendingScreen').style.display = 'none'; }
function showPendingUI(options = {}) {
  document.body.classList.remove('auth-checking');
  const pending = document.getElementById('pendingScreen');
  const title = pending?.querySelector('.pending-title');
  const msg = pending?.querySelector('.pending-msg');
  const icon = pending?.querySelector('.pending-icon');
  if (icon) icon.textContent = options.icon || '⏳';
  if (title) title.textContent = options.title || DEFAULT_PENDING_TITLE;
  if (msg) msg.innerHTML = (options.message || DEFAULT_PENDING_MSG).replace(/\n/g, '<br>');
  document.getElementById('loginScreen').style.display = 'none';
  pending.style.display = '';
}
function showAuthCheckingUI() {
  document.body.classList.add('auth-checking');
  document.getElementById('loginScreen')?.style && (document.getElementById('loginScreen').style.display = 'none');
  document.getElementById('pendingScreen')?.style && (document.getElementById('pendingScreen').style.display = 'none');
}

/* ─── THEME ──────────────────────────────────────────────────────────────── */
function getPreferredTheme() {
  const saved = localStorage.getItem(STORE_THEME);
  if (saved === 'dark' || saved === 'light') return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(STORE_THEME, theme);
  const btn = document.getElementById('btnTheme');
  if (btn) {
    btn.textContent = theme === 'dark' ? '☀' : '◐';
    btn.title = theme === 'dark' ? 'Usar modo claro' : 'Usar modo escuro';
    btn.setAttribute('aria-label', btn.title);
  }
}
window.toggleTheme = function() {
  const current = document.documentElement.dataset.theme || getPreferredTheme();
  applyTheme(current === 'dark' ? 'light' : 'dark');
};

/* Alterna entre as abas Entrar / Cadastrar-se */
window.switchLoginTab = function(tab) {
  const isLogin = tab === 'login';
  document.getElementById('formLogin').style.display    = isLogin ? '' : 'none';
  document.getElementById('formRegister').style.display = isLogin ? 'none' : '';
  document.getElementById('tabLogin').classList.toggle('active', isLogin);
  document.getElementById('tabRegister').classList.toggle('active', !isLogin);
  document.getElementById('loginError').textContent    = '';
  document.getElementById('registerError').textContent = '';
};

/* Mensagens de erro inline */
function setLoginError(msg)    { document.getElementById('loginError').textContent    = msg; }
function setRegisterError(msg) { document.getElementById('registerError').textContent = msg; }

/* Traduz códigos de erro do Firebase para português */
function authErrMsg(code) {
  const map = {
    'auth/invalid-email':          'E-mail inválido.',
    'auth/user-not-found':         'Usuário não encontrado.',
    'auth/wrong-password':         'Senha incorreta.',
    'auth/invalid-credential':     'E-mail ou senha incorretos.',
    'auth/email-already-in-use':   'Este e-mail já está cadastrado.',
    'auth/weak-password':          'Senha muito fraca. Use ao menos 6 caracteres.',
    'auth/too-many-requests':      'Muitas tentativas. Tente novamente em alguns minutos.',
    'auth/network-request-failed': 'Erro de conexão. Verifique sua internet.',
  };
  return map[code] || `Erro: ${code}`;
}

/* Seta o estado de loading no botão */
function setBtnLoading(id, loading, originalText) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.disabled = loading;
  btn.textContent = loading ? 'Aguarde…' : originalText;
}

/* Cria o documento do usuário no Firestore com role "pending" */
async function createUserProfile(user, displayName) {
  if (!db) return;
  try {
    const email = user.email.toLowerCase();
    const role  = (email === ADMIN_EMAIL.toLowerCase()) ? 'admin' : 'pending';
    await db.collection('gantt').doc('users').collection('items').doc(email).set({
      displayName: displayName || user.displayName || email.split('@')[0],
      email,
      role,
      allowedProjects: [],
      allowedModules: [],
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
    console.log('Perfil criado:', email, '| role:', role);
  } catch(e) { console.error('Erro ao criar perfil:', e); }
}

/* Lê o documento do usuário no Firestore */
async function loadUserProfile(user) {
  if (!db || !user) return null;
  try {
    const email = user.email.toLowerCase();
    const snap  = await db.collection('gantt').doc('users').collection('items').doc(email).get();
    if (snap.exists) return snap.data();

    // Documento ainda não existe (primeiro login via link externo ou admin criou direto no Auth)
    // Cria automaticamente como 'pending'
    await createUserProfile(user, user.displayName || '');
    return { role: 'pending', allowedProjects: [], allowedModules: [], displayName: user.email.split('@')[0] };
  } catch(e) { console.error('Erro ao carregar perfil:', e); return null; }
}

function hasExternalAccess(profile) {
  if (!profile) return false;
  if (profile.role === 'admin') return true;
  return profile.role === 'user' &&
    Array.isArray(profile.allowedModules) &&
    profile.allowedModules.includes(MODULE_EXTERNAL);
}

function canAccessConfig(profile) {
  if (!profile) return false;
  return profile.role === 'admin' || !hasExternalAccess(profile);
}

function canEditMilestones(profile) {
  return !!profile && (profile.role === 'admin' || profile.role === 'user');
}

/* Filtra a lista global de projetos pelas permissões do usuário */
function applyUserPermissions(profile) {
  if (!profile || profile.role === 'admin') return; // admin vê tudo
  if (profile.role === 'user' && Array.isArray(profile.allowedProjects)) {
    projects = projects.filter(p => profile.allowedProjects.includes(p.id));
    // Ajusta o projeto ativo se o que estava selecionado não for mais acessível
    if (activeProjectId && !projects.find(p => p.id === activeProjectId)) {
      activeProjectId = projects.length ? projects[0].id : null;
    }
  }
}

/* Atualiza o widget de avatar no header */
function updateUserWidget(user, profile) {
  const widget = document.getElementById('userWidget');
  if (!widget || !user) return;
  const name   = profile?.displayName || user.displayName || user.email.split('@')[0];
  const letter = name.charAt(0).toUpperCase();
  const btn    = document.getElementById('userAvatarBtn');
  if (btn) btn.textContent = letter;
  const nameEl  = document.getElementById('userDropdownName');
  const emailEl = document.getElementById('userDropdownEmail');
  if (nameEl)  nameEl.textContent  = name;
  if (emailEl) emailEl.textContent = user.email;
  // Mostra botão de admin apenas para role:admin
  const adminBtn = document.getElementById('btnAdminUsers');
  if (adminBtn) adminBtn.style.display = (profile?.role === 'admin') ? '' : 'none';
  const configBtn = document.getElementById('btnConfig');
  if (configBtn) {
    const allowed = canAccessConfig(profile);
    configBtn.style.display = allowed ? '' : 'none';
    configBtn.disabled = !allowed;
    configBtn.title = allowed ? 'Configurações' : 'Configurações indisponíveis';
  }
  const milestonesBtn = document.getElementById('btnMilestones');
  if (milestonesBtn) {
    const allowed = canAccessConfig(profile);
    milestonesBtn.style.display = allowed ? '' : 'none';
    milestonesBtn.disabled = !allowed;
    milestonesBtn.title = allowed ? 'Sprints' : 'Sprints indisponíveis';
  }
  widget.style.display = '';
}

/* Abre/fecha o dropdown do usuário */
window.toggleUserDropdown = function() {
  const dd = document.getElementById('userDropdown');
  if (dd) dd.classList.toggle('open');
};

// Fecha dropdown ao clicar fora
document.addEventListener('click', (e) => {
  const widget = document.getElementById('userWidget');
  const dd     = document.getElementById('userDropdown');
  if (dd && widget && !widget.contains(e.target)) dd.classList.remove('open');
});

/* Login com e-mail e senha */
window.doLogin = async function() {
  setLoginError('');
  const email    = document.getElementById('loginEmail').value.trim();
  const password = document.getElementById('loginPassword').value;
  if (!email || !password) { setLoginError('Preencha todos os campos.'); return; }
  setBtnLoading('loginBtn', true, 'Entrar');
  try {
    await firebase.auth().signInWithEmailAndPassword(email, password);
    // onAuthStateChanged cuida do resto
  } catch(e) {
    setLoginError(authErrMsg(e.code));
    setBtnLoading('loginBtn', false, 'Entrar');
  }
};

/* Validação de senha em tempo real */
function checkPasswordRules(pwd) {
  return {
    len:   pwd.length >= 8,
    upper: /[A-Z]/.test(pwd),
    num:   /[0-9]/.test(pwd),
  };
}

window.onPasswordInput = function() {
  const pwd    = document.getElementById('registerPassword')?.value || '';
  const rules  = checkPasswordRules(pwd);
  const fill   = document.getElementById('pwdStrengthFill');
  const chkLen   = document.getElementById('chkLen');
  const chkUpper = document.getElementById('chkUpper');
  const chkNum   = document.getElementById('chkNum');

  // Atualiza checklist
  if (chkLen)   { chkLen.classList.toggle('ok', rules.len);   chkLen.textContent   = (rules.len   ? '✓' : '✕') + ' Mínimo 8 caracteres'; }
  if (chkUpper) { chkUpper.classList.toggle('ok', rules.upper); chkUpper.textContent = (rules.upper ? '✓' : '✕') + ' Ao menos 1 letra maiúscula'; }
  if (chkNum)   { chkNum.classList.toggle('ok', rules.num);   chkNum.textContent   = (rules.num   ? '✓' : '✕') + ' Ao menos 1 número'; }

  // Barra de força
  if (fill) {
    const score = (rules.len ? 1 : 0) + (rules.upper ? 1 : 0) + (rules.num ? 1 : 0);
    fill.className = 'pwd-strength-fill ' + (score === 3 ? 'strong' : score >= 2 ? 'medium' : pwd.length ? 'weak' : '');
  }
};

/* Cadastro de novo usuário */
window.doRegister = async function() {
  setRegisterError('');
  const name     = document.getElementById('registerName').value.trim();
  const email    = document.getElementById('registerEmail').value.trim();
  const password = document.getElementById('registerPassword').value;
  const confirm  = document.getElementById('registerConfirm').value;
  if (!name || !email || !password || !confirm) { setRegisterError('Preencha todos os campos.'); return; }
  if (password !== confirm) { setRegisterError('As senhas não coincidem.'); return; }
  const rules = checkPasswordRules(password);
  if (!rules.len)   { setRegisterError('A senha deve ter ao menos 8 caracteres.'); return; }
  if (!rules.upper) { setRegisterError('A senha deve conter ao menos uma letra maiúscula.'); return; }
  if (!rules.num)   { setRegisterError('A senha deve conter ao menos um número.'); return; }
  setBtnLoading('registerBtn', true, 'Criar conta');
  try {
    const cred = await firebase.auth().createUserWithEmailAndPassword(email, password);
    await cred.user.updateProfile({ displayName: name });
    await createUserProfile(cred.user, name);
    // onAuthStateChanged cuida do resto
  } catch(e) {
    setRegisterError(authErrMsg(e.code));
    setBtnLoading('registerBtn', false, 'Criar conta');
  }
};

/* ─── ESQUECI MINHA SENHA ────────────────────────────────────────────────── */

/* Abre o modal de redefinição de senha, pré-preenchendo com o e-mail já digitado no login */
window.openForgotPasswordModal = function() {
  document.getElementById('forgotError').textContent   = '';
  document.getElementById('forgotSuccess').textContent = '';
  document.getElementById('forgotSuccess').classList.remove('show');
  const loginEmail = document.getElementById('loginEmail')?.value.trim() || '';
  document.getElementById('forgotEmail').value = loginEmail;
  setBtnLoading('forgotBtn', false, 'Enviar link de redefinição');
  document.getElementById('forgotPasswordBackdrop').style.display = '';
  document.getElementById('forgotPasswordModal').style.display    = '';
};

window.closeForgotPasswordModal = function() {
  document.getElementById('forgotPasswordBackdrop').style.display = 'none';
  document.getElementById('forgotPasswordModal').style.display    = 'none';
};

/* Envia o e-mail de redefinição de senha via Firebase Auth */
window.doForgotPassword = async function() {
  const errEl = document.getElementById('forgotError');
  const okEl  = document.getElementById('forgotSuccess');
  errEl.textContent = '';
  okEl.textContent  = '';
  okEl.classList.remove('show');

  const email = document.getElementById('forgotEmail').value.trim();
  if (!email) { errEl.textContent = 'Informe seu e-mail.'; return; }

  setBtnLoading('forgotBtn', true, 'Enviar link de redefinição');
  try {
    await firebase.auth().sendPasswordResetEmail(email);
    // Mensagem genérica de sucesso (não revela se o e-mail existe ou não, por segurança)
    okEl.textContent = 'Se este e-mail estiver cadastrado, você receberá um link para redefinir sua senha em instantes. Verifique também a caixa de spam.';
    okEl.classList.add('show');
  } catch(e) {
    // auth/user-not-found também recebe mensagem genérica, para não expor quais e-mails existem
    if (e.code === 'auth/user-not-found' || e.code === 'auth/invalid-email') {
      okEl.textContent = 'Se este e-mail estiver cadastrado, você receberá um link para redefinir sua senha em instantes. Verifique também a caixa de spam.';
      okEl.classList.add('show');
    } else {
      errEl.textContent = authErrMsg(e.code);
    }
  } finally {
    setBtnLoading('forgotBtn', false, 'Enviar link de redefinição');
  }
};

/* Logout */
window.doLogout = async function() {
  const dd = document.getElementById('userDropdown');
  if (dd) dd.classList.remove('open');
  await firebase.auth().signOut();
  // Limpa estado local
  if (taskUnsubscribe) { taskUnsubscribe(); taskUnsubscribe = null; }
  projects = []; activeProjectId = null;
  internalMilestones = []; phases = []; periods = []; allIssues = []; currentUser = null; userProfile = null;
  document.getElementById('userWidget').style.display = 'none';
  showLoginUI();
};

/* ─── ADMIN USERS PANEL ──────────────────────────────────────────────────────── */

let _adminProjectsTargetEmail  = null;  // e-mail do usuário cujos projetos estão sendo editados

/* Abre o modal e carrega os usuários do Firestore */
window.openAdminUsersModal = async function() {
  if (userProfile?.role !== 'admin') return;  // segurança extra
  const dd = document.getElementById('userDropdown');
  if (dd) dd.classList.remove('open');
  document.getElementById('adminModalBackdrop').style.display = '';
  document.getElementById('adminUsersModal').style.display    = '';
  document.getElementById('adminProjectsPanel').style.display = 'none';
  document.getElementById('adminListPending').innerHTML = '<p class="admin-loading"><span class="spinner"></span> Carregando…</p>';
  document.getElementById('adminListUsers').innerHTML   = '<p class="admin-loading"><span class="spinner"></span> Carregando…</p>';

  try {
    const snap = await db.collection('gantt').doc('users').collection('items').get();
    const users = snap.docs.map(d => d.data());
    renderAdminUsers(users);
  } catch(e) {
    document.getElementById('adminListPending').innerHTML = '<p class="modal-empty">Erro ao carregar usuários.</p>';
    document.getElementById('adminListUsers').innerHTML   = '';
    console.error('Admin: erro ao carregar usuários:', e);
  }
};

window.closeAdminUsersModal = function() {
  document.getElementById('adminModalBackdrop').style.display = 'none';
  document.getElementById('adminUsersModal').style.display    = 'none';
  _adminProjectsTargetEmail = null;
};

/* Renderiza as listas de pendentes e ativos */
function renderAdminUsers(users) {
  const pending = users.filter(u => u.role === 'pending');
  const active  = users.filter(u => u.role === 'user');

  // Atualiza o cache usado pela delegação de eventos (data-action/data-email)
  _adminUsersCache = {};
  users.forEach(u => { _adminUsersCache[u.email] = u; });

  const pendingEl = document.getElementById('adminListPending');
  const activeEl  = document.getElementById('adminListUsers');

  pendingEl.innerHTML = pending.length
    ? pending.map(u => adminUserCardHTML(u, 'pending')).join('')
    : '<p class="modal-empty">Nenhum usuário pendente.</p>';

  activeEl.innerHTML  = active.length
    ? active.map(u => adminUserCardHTML(u, 'user')).join('')
    : '<p class="modal-empty">Nenhum usuário ativo.</p>';
}

/* Cache dos usuários carregados, indexado por e-mail — evita ter que
   serializar objetos/arrays dentro de atributos HTML (onclick="...") */
let _adminUsersCache = {};

/* Escapa texto para uso seguro dentro de um atributo HTML entre aspas duplas */
function escAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/* Gera o HTML de um card de usuário */
function adminUserCardHTML(u, type) {
  const letter   = (u.displayName || u.email).charAt(0).toUpperCase();
  const projCount = Array.isArray(u.allowedProjects) ? u.allowedProjects.length : 0;
  const projLabel = projCount === 0 ? 'Sem projetos atribuídos' : `${projCount} projeto(s) atribuído(s)`;
  const modules = Array.isArray(u.allowedModules) ? u.allowedModules : [];
  const externalLabel = modules.includes(MODULE_EXTERNAL) ? 'Visão externa liberada' : 'Visão externa bloqueada';
  const emailAttr = escAttr(u.email);

  const actions = type === 'pending'
    ? `<button class="admin-btn-approve" data-action="approve" data-email="${emailAttr}">✓ Aprovar</button>
       <button class="admin-btn-revoke" data-action="reject" data-email="${emailAttr}">✕ Recusar</button>`
    : `<button class="admin-btn-projs" data-action="projects" data-email="${emailAttr}">📁 Projetos</button>
       <button class="admin-btn-revoke" data-action="revoke" data-email="${emailAttr}">Revogar</button>`;

  return `
    <div class="admin-user-card" id="ucard-${u.email.replace('@','_').replace('.','_')}">
      <div class="admin-user-avatar">${letter}</div>
      <div class="admin-user-info">
        <span class="admin-user-name">${u.displayName || '—'}</span>
        <span class="admin-user-email">${u.email}</span>
        ${type === 'user' ? `<span class="admin-user-projs">${projLabel} · ${externalLabel}</span>` : ''}
      </div>
      <div class="admin-user-actions">${actions}</div>
    </div>`;
}

/* Delegação de eventos: os cards são recriados a cada renderAdminUsers(),
   então usamos um único listener fixo no container, ao invés de onclick
   inline (que quebrava com e-mails/arrays contendo aspas). */
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action][data-email]');
  if (!btn) return;
  const email = btn.dataset.email;
  const user  = _adminUsersCache[email];
  switch (btn.dataset.action) {
    case 'approve':  window.approveUser(email); break;
    case 'reject':   window.rejectUser(email); break;
    case 'revoke':   window.revokeUser(email); break;
    case 'projects': window.openUserProjectsPanel(email); break;
  }
});

/* Aprova um usuário: role pending → user */
window.approveUser = async function(email) {
  try {
    await db.collection('gantt').doc('users').collection('items').doc(email).update({ role: 'user' });
    window.openAdminUsersModal(); // recarrega a lista
  } catch(e) { console.error('Erro ao aprovar usuário:', e); alert('Erro ao aprovar usuário.'); }
};

/* Recusa um cadastro pendente: remove o perfil do Firestore.
   Obs.: isso NÃO apaga a conta de autenticação (Firebase Auth) do usuário —
   apagar contas de outros usuários exige o Admin SDK (backend/Cloud Function),
   o que não é possível a partir do app cliente. Se o usuário tentar logar de
   novo, o perfil será recriado automaticamente como "pending" e precisará ser
   analisado novamente. */
window.rejectUser = async function(email) {
  if (!confirm(`Recusar o cadastro de ${email}? O usuário poderá se cadastrar novamente depois.`)) return;
  try {
    await db.collection('gantt').doc('users').collection('items').doc(email).delete();
    window.openAdminUsersModal();
  } catch(e) { console.error('Erro ao recusar usuário:', e); alert('Erro ao recusar usuário.'); }
};

/* Revoga o acesso de um usuário: role user → pending + limpa projetos/módulos */
window.revokeUser = async function(email) {
  if (!confirm(`Revogar acesso de ${email}?`)) return;
  try {
    await db.collection('gantt').doc('users').collection('items').doc(email)
      .update({ role: 'pending', allowedProjects: [], allowedModules: [] });
    window.openAdminUsersModal();
  } catch(e) { console.error('Erro ao revogar acesso:', e); alert('Erro ao revogar acesso.'); }
};

/* Abre o sub-painel de atribuição de projetos e módulos */
window.openUserProjectsPanel = function(email) {
  _adminProjectsTargetEmail = email;
  const targetUser = _adminUsersCache[email] || {};
  const currentProjects = Array.isArray(targetUser.allowedProjects) ? targetUser.allowedProjects : [];
  const currentModules = Array.isArray(targetUser.allowedModules) ? targetUser.allowedModules : [];
  const panel  = document.getElementById('adminProjectsPanel');
  const title  = document.getElementById('adminProjPanelUser');
  const listEl = document.getElementById('adminProjCheckboxes');

  title.textContent = email;
  panel.style.display = '';
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const externalChecked = currentModules.includes(MODULE_EXTERNAL);
  const moduleHTML = `
    <label class="admin-proj-row${externalChecked ? ' selected' : ''}" id="modrow-${MODULE_EXTERNAL}">
      <input type="checkbox" value="${MODULE_EXTERNAL}" data-kind="module" ${externalChecked ? 'checked' : ''}
        onchange="toggleProjRow(this)" />
      <span class="admin-proj-row-name">Visão externa</span>
    </label>`;

  const assignableProjects = projects.filter(p => !p.archived);
  const projectsHTML = assignableProjects.length ? assignableProjects.map(p => {
    const checked  = currentProjects.includes(p.id);
    return `
      <label class="admin-proj-row${checked ? ' selected' : ''}" id="projrow-${p.id}">
        <input type="checkbox" value="${p.id}" data-kind="project" ${checked ? 'checked' : ''}
          onchange="toggleProjRow(this)" />
        <span class="admin-proj-row-name">${p.name}</span>
      </label>`;
  }).join('') : '<p class="modal-empty">Nenhum projeto cadastrado no sistema.</p>';

  listEl.innerHTML = `
    <div class="admin-proj-group">
      <div class="admin-proj-group-title">Módulos</div>
      ${moduleHTML}
    </div>
    <div class="admin-proj-group">
      <div class="admin-proj-group-title">Projetos</div>
      ${projectsHTML}
    </div>`;
};

/* Atualiza o visual do checkbox ao marcar/desmarcar */
window.toggleProjRow = function(cb) {
  const row = cb.closest('.admin-proj-row');
  if (row) row.classList.toggle('selected', cb.checked);
};

window.closeProjectsPanel = function() {
  document.getElementById('adminProjectsPanel').style.display = 'none';
  _adminProjectsTargetEmail = null;
};

/* Salva os projetos e módulos atribuídos ao usuário no Firestore */
window.saveUserProjects = async function() {
  if (!_adminProjectsTargetEmail) return;
  const checkboxes  = Array.from(document.querySelectorAll('#adminProjCheckboxes input[type="checkbox"]'));
  const selectedIds = checkboxes
    .filter(c => c.dataset.kind === 'project' && c.checked)
    .map(c => c.value);
  const selectedModules = checkboxes
    .filter(c => c.dataset.kind === 'module' && c.checked)
    .map(c => c.value);
  const btn         = document.getElementById('btnSaveProjects');
  if (btn) { btn.disabled = true; btn.textContent = 'Salvando…'; }
  try {
    await db.collection('gantt').doc('users').collection('items')
      .doc(_adminProjectsTargetEmail)
      .update({ allowedProjects: selectedIds, allowedModules: selectedModules });

    // Espelha em project.members (lista de responsáveis disponíveis pra
    // atribuir tasks) — adiciona nos projetos selecionados, remove dos que
    // não estão mais selecionados.
    const email = _adminProjectsTargetEmail;
    const displayName = _adminUsersCache[email]?.displayName || email;
    const selectedSet = new Set(selectedIds);
    projects = projects.map(p => {
      const members = (p.members || []).filter(m => m.email !== email);
      if (selectedSet.has(p.id)) members.push({ email, displayName });
      return { ...p, members };
    });
    saveProjectsLocal();

    closeProjectsPanel();
    window.openAdminUsersModal(); // atualiza contador e módulos
  } catch(e) {
    console.error('Erro ao salvar permissões:', e);
    alert('Erro ao salvar permissões.');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✓ Salvar permissões'; }
  }
};

/* ─── MILESTONES STORE ───────────────────────────────────────────────────── */
function milestonesKey() {
  return activeProjectId ? `gantt_milestones_v1_${activeProjectId}` : 'gantt_milestones_v1';
}
function saveMilestonesLocal() {
  localStorage.setItem(milestonesKey(), JSON.stringify(internalMilestones));
}
function loadMilestonesLocal() {
  try { internalMilestones = JSON.parse(localStorage.getItem(milestonesKey()) || '[]'); } catch { internalMilestones = []; }
}

function buildIssueSnapshot(issue) {
  return {
    iid: issue.iid,
    id: issue.id,
    title: issue.title || '',
    url: issue.url || '',
    state: issue.state || '',
    labels: Array.isArray(issue.labels) ? issue.labels : [],
    start: issue.start || null,
    end: issue.end || null,
    pct: issue.pct ?? 0,
    status: issue.status || 'Não iniciada',
  };
}

function mergeMilestoneIssueSnapshots(ms, issueIids = ms.issueIids || []) {
  const currentByIid = new Map(allIssues.map(issue => [Number(issue.iid), issue]));
  const previousByIid = new Map((ms.issueSnapshots || []).map(issue => [Number(issue.iid), issue]));
  const normalizedIids = issueIids.map(Number).filter(Number.isFinite);
  const issueSnapshots = normalizedIids
    .map(iid => currentByIid.get(iid) || previousByIid.get(iid))
    .filter(Boolean)
    .map(buildIssueSnapshot);

  return { ...ms, issueIids: normalizedIids, issueSnapshots };
}

function syncMilestoneIssueSnapshots() {
  if (!allIssues.length || !internalMilestones.length) return false;
  let changed = false;
  internalMilestones = internalMilestones.map(ms => {
    const updated = mergeMilestoneIssueSnapshots(ms);
    const before = JSON.stringify(ms.issueSnapshots || []);
    const after = JSON.stringify(updated.issueSnapshots || []);
    if (before !== after) changed = true;
    return updated;
  });
  return changed;
}

/* ─── TASKS (Kanban, Firestore) ──────────────────────────────────────────── */
function tasksCollection() {
  return db.collection('gantt').doc(projectDocId()).collection('tasks');
}

/* Assina (onSnapshot) as tasks do projeto ativo — substitui o antigo
   "Carregar do GitLab": não existe mais sincronizar, o Firestore já é a
   fonte. Cancela qualquer listener anterior antes de assinar o novo
   projeto. */
function subscribeTasks() {
  if (taskUnsubscribe) { taskUnsubscribe(); taskUnsubscribe = null; }
  if (!db) { allIssues = []; render(); if (currentView==='fases' || currentView==='fase') refreshMacroArea(); return; }
  taskUnsubscribe = tasksCollection().onSnapshot(snap => {
    allIssues = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    allIssues.sort((a,b) =>
      (a.end || '9999-12-31').localeCompare(b.end || '9999-12-31') ||
      (a.start || '9999-12-31').localeCompare(b.start || '9999-12-31')
    );
    if (IS_EXTERNAL_MODE) { renderExternalView(); return; }
    render();
    if (currentView === 'fases' || currentView === 'fase') refreshMacroArea();
    if (currentView === 'kanban') renderKanban();
    if (currentView === 'acompanhamento') { renderBurnup(); renderAcompanhamentoGantt(); }
  }, err => console.error('Erro ao observar tasks:', err));
}

function nextTaskSeq() {
  return (allIssues.reduce((max, t) => Math.max(max, Number(t.iid) || 0), 0)) + 1;
}

async function createTask(data) {
  if (!db) return null;
  const col = getActiveProject()?.kanbanColumns?.find(c => c.id === data.columnId);
  const doc = {
    title: data.title || '', description: data.description || '', comments: data.comments || '',
    columnId: data.columnId, order: data.order ?? Date.now(),
    start: data.start || null, end: data.end || null,
    points: FIBONACCI_WEIGHTS.includes(Number(data.points)) ? Number(data.points) : FIBONACCI_WEIGHTS[0],
    status: data.status || 'Andamento', pct: Number(data.pct) || 0,
    internalMilestoneId: data.internalMilestoneId || null,
    impact: IMPACT_LEVELS.includes(data.impact) ? data.impact : 'Médio',
    priority: PRIORITY_LEVELS.includes(data.priority) ? data.priority : 'Média',
    assigneeEmail: data.assigneeEmail || null,
    iid: nextTaskSeq(), url: '', labels: Array.isArray(data.labels) ? data.labels : [],
    state: col?.isDoneColumn ? 'closed' : 'opened',
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    completedAt: col?.isDoneColumn ? firebase.firestore.FieldValue.serverTimestamp() : null,
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  };
  const ref = await tasksCollection().add(doc);
  return ref.id;
}

async function updateTask(taskId, patch) {
  if (!db || !taskId) return;
  try {
    await tasksCollection().doc(taskId).update({ ...patch, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
  } catch(e) { console.error('Erro ao atualizar task:', e); }
}

async function deleteTask(taskId) {
  if (!db || !taskId) return;
  try { await tasksCollection().doc(taskId).delete(); }
  catch(e) { console.error('Erro ao remover task:', e); }
}

/* Move uma task pra outra coluna (drag-and-drop) — grava completedAt quando
   a coluna de destino é a marcada como "coluna de concluído" (isDoneColumn),
   e limpa quando sai dela. */
async function moveTask(taskId, columnId, order) {
  const col = getActiveProject()?.kanbanColumns?.find(c => c.id === columnId);
  const patch = { columnId, order };
  if (col?.isDoneColumn) {
    patch.completedAt = firebase.firestore.FieldValue.serverTimestamp();
    patch.state = 'closed'; patch.status = 'Concluída'; patch.pct = 100;
  } else {
    patch.completedAt = null; patch.state = 'opened';
    const task = allIssues.find(t => t.id === taskId);
    if (task?.status === 'Concluída') { patch.status = 'Andamento'; patch.pct = 90; }
  }
  return updateTask(taskId, patch);
}

/* ─── CLOUD STORE (milestones do projeto) ────────────────────────────────── */
async function loadCentralData() {
  if (!db) { render(); return; }
  try {
    const doc = await db.collection('gantt').doc(projectDocId()).get();
    if (doc.exists) {
      const data = doc.data() || {};
      internalMilestones = data.milestones || internalMilestones;
      phases  = data.phases  || [];
      periods = data.periods || [];
      saveMilestonesLocal();
    }
    render();
  } catch(e) { console.error('Erro ao carregar do Firestore:', e); }
}

async function saveToCentralData() {
  if (!db) return;
  try {
    syncMilestoneIssueSnapshots();
    await db.collection('gantt').doc(projectDocId()).set({
      milestones: internalMilestones,
      phases, periods,
      projectId: activeProjectId,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  } catch(e) { console.error('Erro ao salvar no Firestore:', e); }
}

/* ─── PROJECT SWITCHING ──────────────────────────────────────────────────── */
async function switchProject(projectId) {
  if (projectId === activeProjectId) return;
  // Persiste estado atual antes de trocar
  saveMilestonesLocal();

  activeProjectId = projectId;
  saveProjectsLocal();
  // Zera a comparação do burn-up — não faz sentido comparar o projeto novo
  // contra uma seleção/estado que era do projeto anterior.
  compareProjectId = null; compareIssues = [];

  // Carrega estado do novo projeto
  loadMilestonesLocal();
  allIssues = [];

  const proj = getActiveProject();
  if (proj) {
    initFirebase(proj.firebaseConfig || null);
    await loadCentralData();
    subscribeTasks();
  }

  updateProjectBadge();
  renderProjectSelector();
  switchView('acompanhamento');
}

function updateProjectBadge() {
  const proj = getActiveProject();
  const badge = document.getElementById('msBadge');
  if (badge) badge.textContent = proj ? proj.name : '—';
}

/* ─── VIEW SWITCHER ─────────────────────────────────────────────────────── */
let currentView = 'acompanhamento';
let drillMsId   = null;
// De onde "Voltar" deve devolver ao saír do drill de uma Sprint — Acompanhamento
// e o detalhe de Fase são os dois pontos de entrada pro drill hoje.
let drillOrigin = { view: 'acompanhamento', faseId: null };
let editingMsId = null;
let selectedIssueIids = new Set();

window.switchView = function(view) {
  currentView = view;
  drillMsId = null; currentFaseId = null;
  const macroWrap  = document.getElementById('macroWrap');
  const issuesWrap = document.getElementById('issuesWrap');
  const kanbanWrap = document.getElementById('kanbanWrap');
  const burnupWrap = document.getElementById('burnupWrap');
  const acompWrap  = document.getElementById('acompanhamentoWrap');
  const macroTb    = document.getElementById('macroToolbar');
  const issueTb    = document.getElementById('issueToolbar');
  const burnupTb   = document.getElementById('burnupToolbar');
  const breadcrumb = document.getElementById('breadcrumb');
  const btnMs      = document.getElementById('btnMilestones');
  const drillEditBtn = document.getElementById('btnEditDrillMilestone');
  const fabFases   = document.getElementById('fabFases');
  const fabAcomp   = document.getElementById('fabAcompanhamento');
  const fabTasks   = document.getElementById('fabTasks');
  const fabKanban  = document.getElementById('fabKanban');
  const history    = document.getElementById('sprintHistory');
  const allWraps   = [macroWrap, issuesWrap, kanbanWrap, burnupWrap, acompWrap];
  const allFabs    = [fabFases, fabAcomp, fabTasks, fabKanban];
  allWraps.forEach(w => { if (w) w.style.display = 'none'; });
  allFabs.forEach(f => { if (f) f.classList.remove('active'); });
  if (macroTb) macroTb.style.display = 'none';
  if (issueTb) issueTb.style.display = 'none';
  if (burnupTb) burnupTb.style.display = 'none';
  breadcrumb.style.display='none'; btnMs.style.display='none';
  if (drillEditBtn) drillEditBtn.style.display='none';
  if (history) history.style.display='none';
  const faseActions = document.getElementById('faseDetailActions');
  if (faseActions) faseActions.style.display='none';

  if (view === 'fases') {
    macroWrap.style.display=''; macroTb.style.display='';
    btnMs.style.display = canAccessConfig(userProfile) ? '' : 'none';
    fabFases.classList.add('active');
    renderFases();
  } else if (view === 'acompanhamento') {
    // Tela de Acompanhamento: burn-up no topo + Gantt das sprints do
    // milestone atual (por data) embaixo — pedido explícito do usuário,
    // separado da view "Tasks" (que volta a ser só tasks cruas).
    burnupWrap.style.display=''; if (burnupTb) burnupTb.style.display='';
    acompWrap.style.display='';
    fabAcomp.classList.add('active');
    renderBurnupCompareSelect();
    renderBurnup();
    renderAcompanhamentoGantt();
  } else if (view === 'tasks') {
    issuesWrap.style.display=''; issueTb.style.display='';
    btnMs.style.display = canAccessConfig(userProfile) ? '' : 'none';
    fabTasks.classList.add('active');
    render();
  } else if (view === 'kanban') {
    kanbanWrap.style.display='';
    fabKanban.classList.add('active');
    renderKanban();
  }
};

window.enterDrill = function(msId) {
  const ms = internalMilestones.find(m => m.id === msId);
  if (!ms) return;
  // Lembra de onde viemos pro botão "Voltar" devolver pro lugar certo
  // (em vez de sempre cair na lista de Fases).
  if (currentView === 'fase') drillOrigin = { view: 'fase', faseId: currentFaseId };
  else if (currentView === 'acompanhamento') drillOrigin = { view: 'acompanhamento', faseId: null };
  else drillOrigin = { view: 'fases', faseId: null };
  currentView = 'drill'; drillMsId = msId; currentFaseId = null;
  document.getElementById('macroWrap').style.display='none';
  document.getElementById('kanbanWrap').style.display='none';
  document.getElementById('burnupWrap').style.display='none';
  document.getElementById('acompanhamentoWrap').style.display='none';
  document.getElementById('issuesWrap').style.display='';
  document.getElementById('macroToolbar').style.display='none';
  document.getElementById('burnupToolbar').style.display='none';
  document.getElementById('issueToolbar').style.display='';
  document.getElementById('sprintHistory').style.display='';
  document.getElementById('breadcrumb').style.display='flex';
  document.getElementById('breadcrumbFaseName').style.display='none';
  document.getElementById('breadcrumbMilestoneSelect').style.display='';
  renderDrillMilestoneSelect(msId);
  const editBtn = document.getElementById('btnEditDrillMilestone');
  if (editBtn) {
    const allowed = canEditMilestones(userProfile);
    editBtn.style.display = allowed ? '' : 'none';
    editBtn.disabled = !allowed;
    editBtn.onclick = () => editDrillMilestone();
  }
  document.getElementById('btnMilestones').style.display='none';
  document.getElementById('fabFases').classList.remove('active');
  document.getElementById('fabAcompanhamento').classList.remove('active');
  document.getElementById('fabTasks').classList.remove('active');
  // Limpa a busca por título ao entrar numa Sprint — navegadores (Edge em
  // particular) às vezes preenchem esse campo sozinhos com dados salvos
  // (ex.: e-mail do usuário), escondendo todas as tasks sem nenhum aviso.
  const searchEl = document.getElementById('filterSearch');
  if (searchEl) searchEl.value = '';
  render();
  renderSprintHistory(ms);
};

/* Serve de "Voltar" tanto pro drill de Sprint quanto pro detalhe de Fase.
   O detalhe de Fase sempre volta pra lista de Fases; o drill de Sprint volta
   pra onde o usuário estava antes (Acompanhamento ou o detalhe da Fase),
   guardado em drillOrigin por enterDrill(). */
window.exitDrill = function() {
  if (currentView !== 'drill') { switchView('fases'); return; }
  if (drillOrigin.view === 'fase' && drillOrigin.faseId && phases.find(p => p.id === drillOrigin.faseId)) {
    enterFase(drillOrigin.faseId);
  } else if (drillOrigin.view === 'acompanhamento') {
    switchView('acompanhamento');
  } else {
    switchView('fases');
  }
};
window.editDrillMilestone = function() {
  if (!drillMsId || !canEditMilestones(userProfile)) return;
  openMsFormModal(drillMsId);
};
function renderDrillMilestoneSelect(selectedId = drillMsId) {
  const select = document.getElementById('breadcrumbMilestoneSelect');
  if (!select) return;
  const sorted = [...internalMilestones].sort((a,b) =>
    (b.start || '').localeCompare(a.start || '') ||
    (b.end || '').localeCompare(a.end || '') ||
    (a.name || '').localeCompare(b.name || '')
  );
  select.innerHTML = sorted.map(ms =>
    `<option value="${esc(ms.id)}" ${ms.id === selectedId ? 'selected' : ''}>${esc(ms.name)}</option>`
  ).join('');
  select.value = selectedId || '';
}
window.changeDrillMilestone = function(msId) {
  if (!msId || msId === drillMsId) return;
  enterDrill(msId);
};

/* ─── FILTERS ─────────────────────────────────────────────────────────────── */
function getCurrentWeekRange() {
  const now = new Date(TODAY), day = now.getDay();
  const s   = new Date(now); s.setDate(now.getDate() - day);
  const e   = new Date(now); e.setDate(now.getDate() + (6 - day));
  return { from: fmt(s), to: fmt(e) };
}

function setDefaultFilters() {
  const range = getCurrentWeekRange();
  document.getElementById('filterFrom').value = range.from;
  document.getElementById('filterTo').value   = range.to;
}

function resetIssueFilters() {
  document.getElementById('filterSearch').value = '';
  document.getElementById('filterStatus').value = '';
  document.getElementById('filterState').value = '';
  const fp = document.getElementById('filterPriority'); if (fp) fp.value = '';
  const fm = document.getElementById('filterMine'); if (fm) fm.checked = false;
  setDefaultFilters();
}

function resetFilters() {
  resetIssueFilters();
  render();
}
function applyFilters() {
  let issues = [...allIssues];
  if (currentView === 'drill' && drillMsId !== null) {
    issues = issues.filter(i => i.internalMilestoneId === drillMsId);
  }
  const from     = document.getElementById('filterFrom').value;
  const to       = document.getElementById('filterTo').value;
  const status   = document.getElementById('filterStatus').value;
  const state    = document.getElementById('filterState').value;
  const priority = document.getElementById('filterPriority')?.value || '';
  const mineOnly = document.getElementById('filterMine')?.checked || false;
  const search   = document.getElementById('filterSearch').value.toLowerCase();
  return issues.filter(i => {
    if (state && i.state !== state) return false;
    if (status && i.status !== status) return false;
    if (priority && i.priority !== priority) return false;
    if (mineOnly && i.assigneeEmail !== currentUser?.email) return false;
    if (search && !String(i.iid).includes(search) && !i.title.toLowerCase().includes(search)) return false;
    if (from && i.end   && i.end   < from) return false;
    if (to   && i.start && i.start > to)   return false;
    return true;
  }).sort((a,b) =>
    (a.end||'9999-12-31').localeCompare(b.end||'9999-12-31') ||
    (a.start||'9999-12-31').localeCompare(b.start||'9999-12-31') ||
    (a.iid - b.iid)
  );
}

function setDefaultMacroFilters() {
  const scope = currentView === 'fase'
    ? periods.filter(p => p.phaseId === currentFaseId)
    : internalMilestones;
  const dates = scope.flatMap(m => [m.start, m.end].filter(Boolean));
  if (!dates.length) return;
  document.getElementById('macroFrom').value = dates.reduce((a,b) => a < b ? a : b);
  document.getElementById('macroTo').value   = dates.reduce((a,b) => a > b ? a : b);
}
window.resetMacroFilters = function() {
  document.getElementById('macroFrom').value = '';
  document.getElementById('macroTo').value = '';
  setDefaultMacroFilters(); refreshMacroArea();
};
window.changeMacroWeek = function(days) {
  const f = document.getElementById('macroFrom');
  const t = document.getElementById('macroTo');
  let d0 = parseD(f.value), d1 = parseD(t.value);
  d0.setDate(d0.getDate()+days); d1.setDate(d1.getDate()+days);
  f.value = fmt(d0); t.value = fmt(d1); refreshMacroArea();
};
/* Despacha pra view certa dentro da área "Fases" (reaproveitada pros dois
   níveis — lista de Fases e detalhe de uma Fase — pra não repetir a mesma
   checagem de currentView nas dezenas de lugares que salvam algo e
   precisam re-renderizar). */
function refreshMacroArea() {
  if (currentView === 'fases') renderFases();
  else if (currentView === 'fase') renderFaseDetail();
}
window.changeWeek = function(days) {
  const fFrom = document.getElementById('filterFrom');
  const fTo   = document.getElementById('filterTo');
  let d0 = parseD(fFrom.value), d1 = parseD(fTo.value);
  d0.setDate(d0.getDate()+days); d1.setDate(d1.getDate()+days);
  fFrom.value = fmt(d0); fTo.value = fmt(d1); render();
};

/* ─── HELPERS ─────────────────────────────────────────────────────────────── */
function getWeekNumber(d) {
  d = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const y = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - y) / 86400000) + 1) / 7);
}
function fmt(d) { return d.toISOString().slice(0,10); }
function parseD(s) {
  if (!s) return new Date();
  const [y,m,d] = s.split('-').map(Number);
  const dt = new Date(y,m-1,d); dt.setHours(0,0,0,0); return dt;
}
function fmtBR(s) {
  if (!s) return '—';
  return new Date(s+'T12:00:00').toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit'});
}
function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function rowOf(taskId) { return document.querySelector(`tr[data-task-id="${taskId}"]`); }
function updateProgUI_Minimal(row, pct, status) {
  if (!row) return;
  const fill  = row.querySelector('.prog-fill');
  const label = row.querySelector('.prog-label');
  const color = STATUS_COLORS[status||'Andamento']||'var(--blue)';
  if (fill)  { fill.style.width = pct+'%'; fill.style.background = color; }
  if (label) label.textContent = pct+'%';
  const select = row.querySelector('select.sbadge');
  if (select) { select.value = status; select.className = 'sbadge '+(STATUS_CLASS[status]||'sb-w'); }
}

/* ─── RENDER (ISSUES) ────────────────────────────────────────────────────── */
function render() {
  if (currentView === 'fases' || currentView === 'fase') { refreshMacroArea(); return; }
  const issues  = applyFilters();
  const countEl = document.getElementById('filterCount');
  if (countEl) countEl.textContent = issues.length < allIssues.length
    ? `${issues.length} / ${allIssues.length}` : `${issues.length} tasks`;

  const msBadge = document.getElementById('msBadge');
  if (currentView === 'drill' && drillMsId) {
    const ms = internalMilestones.find(m => m.id === drillMsId);
    msBadge.textContent = ms ? ms.name : '—';
  } else {
    const proj = getActiveProject();
    msBadge.textContent = proj ? proj.name : `Geral | Semana ${getWeekNumber(TODAY)}`;
  }
  renderSummary(issues);
  buildTimeline('filterFrom','filterTo','tlHeader');
  renderRows(issues);
  if (currentView === 'drill' && drillMsId) {
    const ms = internalMilestones.find(m => m.id === drillMsId);
    renderSprintHistory(ms);
  }
}

function renderSummary(issues) {
  const counts = {}; let totalPct = 0;
  issues.forEach(i => {
    const s = i.status;
    counts[s] = (counts[s]||0)+1; totalPct += (i.pct||0);
  });
  const avg = issues.length ? Math.round(totalPct/issues.length) : 0;
  const order = ['Andamento','Concluída','Pausada','Aguardando'];
  let html = order.map(s => counts[s]
    ? `<div class="sum-card ${SUM_CLASS[s]}"><span class="val">${counts[s]}</span> ${s}</div>` : '').join('');
  html += `<div class="sum-card s-avg"><span class="val">${avg}%</span> médio</div>`;
  document.getElementById('summary').innerHTML = html;
}
function renderSummaryMacro(mss) {
  const counts = {}; let totalPct = 0;
  mss.forEach(m => {
    const {autoProgress, manualOverride, status} = getMsProgress(m);
    counts[status] = (counts[status]||0)+1;
    totalPct += manualOverride !== null ? manualOverride : autoProgress;
  });
  const avg = mss.length ? Math.round(totalPct/mss.length) : 0;
  const order = ['Andamento','Concluída','Não iniciada','Pausada'];
  let html = order.map(s => counts[s]
    ? `<div class="sum-card ${SUM_CLASS[s]}"><span class="val">${counts[s]}</span> ${s}</div>` : '').join('');
  html += `<div class="sum-card s-avg"><span class="val">${avg}%</span> médio</div>`;
  document.getElementById('summary').innerHTML = html;
}

function buildTimeline(fromId, toId, headerId) {
  const from = document.getElementById(fromId)?.value;
  const to   = document.getElementById(toId)?.value;
  if (!from || !to) { if (fromId==='filterFrom') timeline=null; else macroTimeline=null; return; }
  const t0   = parseD(from), t1 = parseD(to);
  const span = Math.max(1, Math.round((t1-t0)/86400000));
  const tl   = {t0, t1, span};
  if (fromId==='filterFrom') timeline=tl; else macroTimeline=tl;

  const hdr = document.getElementById(headerId);
  if (!hdr) return;
  hdr.innerHTML = '';
  let dayStep = 1;
  if (span>365) dayStep=90; else if (span>180) dayStep=30; else if (span>90) dayStep=14;
  else if (span>45) dayStep=7; else if (span>20) dayStep=5; else if (span>10) dayStep=2;
  for (let i=0; i<=span; i+=dayStep) {
    const cur = new Date(t0); cur.setDate(t0.getDate()+i);
    const pct = (i/span)*100;
    const tick = document.createElement('div');
    tick.className = 'tl-tick'; tick.style.left = pct+'%';
    if (i+dayStep > span) { tick.style.transform='translateX(-100%)'; tick.style.borderLeft='none'; tick.style.textAlign='right'; }
    tick.textContent = cur.toLocaleDateString('pt-BR',{day:'2-digit',month:'short'});
    hdr.appendChild(tick);
  }
  if (TODAY >= t0 && TODAY <= t1) {
    const pct = ((TODAY-t0)/(t1-t0))*100;
    hdr.insertAdjacentHTML('beforeend',
      `<div class="today-line" style="left:${pct}%"></div>
       <div class="today-lbl" style="left:${pct}%;z-index:11">hoje</div>`);
  }
}

function timeBarColor(status, timePct, progressPct) {
  if (status==='Aguardando'||status==='Não iniciada') return 'var(--gray)';
  if (status==='Pausada')  return 'var(--amber)';
  if (status==='Concluída') return 'var(--green)';
  const gap = timePct - progressPct;
  if (gap>35) return 'var(--red)';
  if (gap>15) return 'var(--orange)';
  return 'var(--blue)';
}
function pctPosInTl(dateStr, tl) {
  if (!tl||!dateStr) return null;
  const d = parseD(dateStr);
  return Math.max(0, Math.min(100, (d-tl.t0)/(tl.t1-tl.t0)*100));
}
function buildBarHTML(start, end, status, pct, tl, isOverdue) {
  const L = pctPosInTl(start, tl), R = pctPosInTl(end, tl);
  if (L===null||R===null||R<=L) {
    if (start) {
      const l = pctPosInTl(start, tl);
      if (l!==null) {
        const color = STATUS_COLORS[status]||'var(--gray)';
        return `<div class="bar-ghost" style="left:${l}%;width:2%;min-width:4px;background:${color}"></div>`;
      }
    }
    return '';
  }
  const w = R-L;
  let fillFactor=0, isCritical=false;
  if (isOverdue) { fillFactor=1; isCritical=true; }
  else if (status==='Concluída') { fillFactor=1; }
  else {
    const t0=parseD(start), t1=parseD(end);
    fillFactor = Math.max(0, Math.min(1, (TODAY-t0)/(t1-t0)));
  }
  const timePct   = Math.round(fillFactor*100);
  const barColor  = isCritical ? 'var(--red)' : timeBarColor(status, timePct, pct);
  const critCls   = isCritical ? 'bar-overdue' : '';
  const doneW     = w*fillFactor;
  return `
    <div class="bar-ghost" style="left:${L}%;width:${w}%;background:${barColor}"></div>
    <div class="bar-done ${critCls}" style="left:${L}%;width:${doneW}%;background:${barColor}"></div>
    ${timePct>0 ? `<div class="bar-lbl" style="left:${L+doneW-1}%">${timePct}%</div>` : ''}
  `;
}

function buildIssueLabelsHTML(issue) {
  const tagIds = Array.isArray(issue.labels) ? issue.labels.filter(Boolean) : [];
  if (!tagIds.length) return '';
  const tags = getActiveProject()?.tags || [];
  return tagIds.map(id => {
    const tag = tags.find(t => t.id === id);
    const name = tag?.name || id;
    const color = tag?.color || 'var(--gray)';
    return `<span class="label-chip" style="background:${color}20;color:${color};border-color:${color}">${esc(name)}</span>`;
  }).join('');
}

function renderRows(issues) {
  const body = document.getElementById('ganttBody');
  if (!issues.length) {
    body.innerHTML='<tr><td colspan="7" class="no-data">Nenhuma task nos filtros aplicados.</td></tr>'; return;
  }
  const todayStr = fmt(TODAY);
  body.innerHTML = issues.map(issue => {
    const status    = issue.status;
    const pct       = issue.pct||0;
    const color     = STATUS_COLORS[status]||'var(--gray)';
    const sClass    = STATUS_CLASS[status]||'sb-w';
    const isOverdue = issue.end && issue.end < todayStr && status !== 'Concluída';
    const barHTML   = buildBarHTML(issue.start, issue.end, status, pct, timeline, isOverdue);
    // Show which Sprint this task belongs to
    const linkedMs  = internalMilestones.find(m => m.id === issue.internalMilestoneId);
    const msBadgeHtml = linkedMs
      ? `<span class="issue-ms-tag" style="background:${linkedMs.color||'var(--blue)'}20;color:${linkedMs.color||'var(--blue)'};">${esc(linkedMs.name)}</span>`
      : '';
    const issueLabelsHtml = buildIssueLabelsHTML(issue);
    const priorityHtml = `<span class="kanban-badge" style="background:${PRIORITY_COLORS[issue.priority]||'var(--gray)'}20;color:${PRIORITY_COLORS[issue.priority]||'var(--gray)'}">${esc(issue.priority||'Média')}</span>`;
    const assigneeHtml = issue.assigneeEmail
      ? `<span class="kanban-card-avatar" title="${escAttr(issue.assigneeEmail)}">${memberInitials(issue.assigneeEmail)}</span>` : '';
    return `<tr data-iid="${issue.iid}" data-task-id="${escAttr(issue.id)}">
      <td><span class="iid">#${issue.iid}</span></td>
      <td>
        ${issue.url
          ? `<a class="issue-link" href="${esc(issue.url)}" target="_blank">${esc(issue.title)}</a>`
          : `<span onclick="openTaskFormModal('${escAttr(issue.id)}')" style="cursor:pointer">${esc(issue.title)}</span>`}
        <div class="issue-meta-tags">${assigneeHtml}${priorityHtml}${msBadgeHtml}${issueLabelsHtml}</div>
      </td>
      <td class="date-cell">${fmtBR(issue.start)}</td>
      <td class="date-cell ${isOverdue?'overdue':''}">${fmtBR(issue.end)}</td>
      <td>
        <select class="sbadge ${sClass}" onchange="changeStatus('${escAttr(issue.id)}',this.value,this)">
          ${['Andamento','Pausada','Concluída','Aguardando'].map(s =>
            `<option value="${s}" ${s===status?'selected':''}>${s}</option>`).join('')}
        </select>
      </td>
      <td class="progress-col">
        <div class="prog-track" onmousedown="startDrag(event,'${escAttr(issue.id)}')" ontouchstart="startDragTouch(event,'${escAttr(issue.id)}')">
          <div class="prog-fill" style="width:${pct}%;background:${color}"></div>
          <div class="prog-label">${pct}%</div>
        </div>
      </td>
      <td class="bar-cell-td"><div class="bar-outer">${barHTML}</div></td>
    </tr>`;
  }).join('');
}

/* ─── RENDER (EXTERNAL) ──────────────────────────────────────────────────── */
function showExternalUI() {
  document.body.classList.remove('auth-checking');
  document.body.classList.add('external-mode');
  document.getElementById('loginScreen')?.style && (document.getElementById('loginScreen').style.display = 'none');
  document.getElementById('pendingScreen')?.style && (document.getElementById('pendingScreen').style.display = 'none');
  document.getElementById('externalView')?.style && (document.getElementById('externalView').style.display = '');
}

function setExternalStatus(msg) {
  const el = document.getElementById('externalStatus');
  if (el) el.textContent = msg;
}

function getCurrentSprintMilestone() {
  const todayStr = fmt(TODAY);
  const active = internalMilestones
    .filter(ms => ms.start && ms.end && ms.start <= todayStr && ms.end >= todayStr)
    .sort((a,b) => (a.end || '').localeCompare(b.end || ''));
  if (active.length) return active[0];

  return internalMilestones
    .filter(ms => ms.start && ms.end && ms.end >= todayStr)
    .sort((a,b) => (a.start || '').localeCompare(b.start || ''))[0] || null;
}

function getExternalIssues(ms) {
  const activeStatuses = new Set(['Andamento', 'Pausada', 'Aguardando', 'Não iniciada']);
  let issues = ms ? getIssuesForMilestone(ms) : allIssues;

  return issues
    .filter(issue => issue.state !== 'closed')
    .filter(issue => activeStatuses.has(issue.status))
    .sort((a,b) =>
      (a.end || '9999-12-31').localeCompare(b.end || '9999-12-31') ||
      (a.start || '9999-12-31').localeCompare(b.start || '9999-12-31')
    );
}

function getExternalMilestones() {
  return [...internalMilestones].sort((a,b) =>
    (a.start || '9999-12-31').localeCompare(b.start || '9999-12-31') ||
    (a.end || '9999-12-31').localeCompare(b.end || '9999-12-31') ||
    (a.name || '').localeCompare(b.name || '')
  );
}

function getExternalMilestoneIssues(ms) {
  return getIssuesForMilestone(ms)
    .sort((a,b) =>
      (a.end || '9999-12-31').localeCompare(b.end || '9999-12-31') ||
      (a.start || '9999-12-31').localeCompare(b.start || '9999-12-31')
    );
}

function simplifyExternalIssueTitle(title) {
  const raw = String(title || '').trim();
  const idx = raw.indexOf('-');
  if (idx === -1) return raw;
  const simplified = raw.slice(idx + 1).trim();
  return simplified || raw;
}

function getExternalRange(milestones, issues = []) {
  const msDates = milestones.flatMap(ms => [ms.start, ms.end].filter(Boolean));
  if (msDates.length >= 2) {
    const dates = msDates.sort();
    return { from: dates[0], to: dates[dates.length - 1] };
  }

  const dates = issues.flatMap(issue => [issue.start, issue.end].filter(Boolean)).sort();
  if (dates.length >= 2) return { from: dates[0], to: dates[dates.length - 1] };
  if (dates.length === 1) {
    const start = parseD(dates[0]);
    const end = new Date(start); end.setDate(start.getDate() + 14);
    return { from: fmt(start), to: fmt(end) };
  }

  const start = new Date(TODAY);
  start.setDate(TODAY.getDate() - TODAY.getDay() + 1);
  const end = new Date(start);
  end.setDate(start.getDate() + 13);
  return { from: fmt(start), to: fmt(end) };
}

function buildExternalTimeline(from, to) {
  const t0 = parseD(from), t1 = parseD(to);
  const span = Math.max(1, Math.round((t1 - t0) / 86400000));
  externalTimeline = { t0, t1, span };

  const hdr = document.getElementById('externalTlHeader');
  if (!hdr) return;
  hdr.innerHTML = '';

  let dayStep = 1;
  if (span > 90) dayStep = 14;
  else if (span > 45) dayStep = 7;
  else if (span > 20) dayStep = 5;
  else if (span > 10) dayStep = 2;

  for (let i = 0; i <= span; i += dayStep) {
    const cur = new Date(t0); cur.setDate(t0.getDate() + i);
    const pct = (i / span) * 100;
    const tick = document.createElement('div');
    tick.className = 'tl-tick';
    tick.style.left = pct + '%';
    if (i + dayStep > span) {
      tick.style.transform = 'translateX(-100%)';
      tick.style.borderLeft = 'none';
      tick.style.textAlign = 'right';
    }
    tick.textContent = cur.toLocaleDateString('pt-BR', { day:'2-digit', month:'short' });
    hdr.appendChild(tick);
  }

  if (TODAY >= t0 && TODAY <= t1) {
    const pct = ((TODAY - t0) / (t1 - t0)) * 100;
    hdr.insertAdjacentHTML('beforeend',
      `<div class="today-line" style="left:${pct}%"></div>
       <div class="today-lbl" style="left:${pct}%;z-index:11">hoje</div>`);
  }
}

function renderExternalView() {
  const milestones = getExternalMilestones();
  const activeMs = getCurrentSprintMilestone();
  const linkedIssues = milestones.flatMap(ms => getExternalMilestoneIssues(ms));
  const range = getExternalRange(milestones, linkedIssues);
  const title = getActiveProject()?.name || 'Demandas em andamento';
  const avg = linkedIssues.length
    ? Math.round(linkedIssues.reduce((sum, issue) => sum + (issue.pct||0), 0) / linkedIssues.length)
    : 0;
  const overdue = milestones.filter(ms => ms.end && ms.end < fmt(TODAY) && getMsProgress(ms).status !== 'Concluída').length;

  document.getElementById('externalTitle').textContent = title;
  document.getElementById('externalSubtitle').textContent = activeMs
    ? `Sprint atual | ${activeMs.name} | ${fmtBR(activeMs.start)} a ${fmtBR(activeMs.end)}`
    : 'Sprints e demandas vinculadas';
  document.getElementById('externalRange').textContent = `${fmtBR(range.from)} a ${fmtBR(range.to)}`;
  document.getElementById('msBadge').textContent = 'Externo';
  document.getElementById('externalStats').innerHTML = `
    <div class="external-stat"><strong>${milestones.length}</strong><span>milestones</span></div>
    <div class="external-stat"><strong>${linkedIssues.length}</strong><span>issues vinculadas</span></div>
    <div class="external-stat"><strong>${avg}%</strong><span>progresso médio</span></div>
    <div class="external-stat"><strong>${overdue}</strong><span>milestones em atraso</span></div>
  `;

  buildExternalTimeline(range.from, range.to);

  const body = document.getElementById('externalBody');
  if (!milestones.length) {
    body.innerHTML = '<tr><td colspan="7" class="no-data">Nenhuma milestone cadastrada para exibir.</td></tr>';
    setExternalStatus('Sem milestones');
    return;
  }

  const todayStr = fmt(TODAY);
  if (!externalExpandedMilestones.size && activeMs?.id) {
    externalExpandedMilestones.add(activeMs.id);
  }
  body.innerHTML = milestones.map(ms => {
    const {autoProgress, manualOverride, status} = getMsProgress(ms);
    const displayPct = manualOverride !== null ? manualOverride : autoProgress;
    const color = ms.color || 'var(--blue)';
    const sClass = STATUS_CLASS[status] || 'sb-w';
    const isOverdue = ms.end && ms.end < todayStr && status !== 'Concluída';
    const issues = getExternalMilestoneIssues(ms);
    const encodedId = encodeURIComponent(ms.id);
    const isExpanded = externalExpandedMilestones.has(ms.id);
    const barHTML = buildBarHTML(ms.start, ms.end, status, displayPct, externalTimeline, isOverdue);
    const issueRows = issues.length ? issues.map(issue => {
      const issueStatus = issue.status;
      const issuePct = issue.pct||0;
      const issueColor = STATUS_COLORS[issueStatus] || 'var(--gray)';
      const issueClass = STATUS_CLASS[issueStatus] || 'sb-w';
      const issueOverdue = issue.end && issue.end < todayStr && issueStatus !== 'Concluída';
      const issueBarHTML = buildBarHTML(issue.start, issue.end, issueStatus, issuePct, externalTimeline, issueOverdue);
      const issueTitle = simplifyExternalIssueTitle(issue.title);

      return `<tr class="external-issue-row" style="${isExpanded ? '' : 'display:none'}">
        <td><span class="iid">#${issue.iid}</span></td>
        <td>
          ${issue.url
            ? `<a class="issue-title-plain" href="${esc(issue.url)}" target="_blank">${esc(issueTitle)}</a>`
            : `<span class="issue-title-plain">${esc(issueTitle)}</span>`}
        </td>
        <td class="date-cell">${fmtBR(issue.start)}</td>
        <td class="date-cell ${issueOverdue ? 'overdue' : ''}">${fmtBR(issue.end)}</td>
        <td><span class="sbadge ${issueClass}">${issueStatus}</span></td>
        <td>
          <div class="external-progress">
            <div class="prog-track">
              <div class="prog-fill" style="width:${issuePct}%;background:${issueColor}"></div>
            </div>
            <span class="prog-label-static">${issuePct}%</span>
          </div>
        </td>
        <td class="bar-cell-td"><div class="bar-outer">${issueBarHTML}</div></td>
      </tr>`;
    }).join('') : `<tr class="external-issue-row" style="${isExpanded ? '' : 'display:none'}">
      <td></td>
      <td colspan="6" class="external-empty-issues">Nenhuma task vinculada a este sprint.</td>
    </tr>`;

    return `<tr class="external-ms-row${isExpanded ? ' expanded' : ''}" data-ms-id="${escAttr(ms.id)}" onclick="toggleExternalMilestone('${encodedId}')">
      <td><button class="external-accordion-btn" type="button" aria-label="Expandir milestone">${isExpanded ? '▾' : '▸'}</button></td>
      <td>
        <span class="ms-name">${esc(ms.name)}</span>
        <span class="ms-issue-count">${issues.length} task(s)</span>
      </td>
      <td class="date-cell">${fmtBR(ms.start)}</td>
      <td class="date-cell ${isOverdue ? 'overdue' : ''}">${fmtBR(ms.end)}</td>
      <td><span class="sbadge ${sClass}">${status}</span></td>
      <td>
        <div class="external-progress">
          <div class="prog-track">
            <div class="prog-fill" style="width:${displayPct}%;background:${color}"></div>
          </div>
          <span class="prog-label-static">${displayPct}%</span>
        </div>
      </td>
      <td class="bar-cell-td"><div class="bar-outer">${barHTML}</div></td>
    </tr>${issueRows}`;
  }).join('');

  setExternalStatus(`Atualizado em ${new Date().toLocaleString('pt-BR', { dateStyle:'short', timeStyle:'short' })}`);
}

window.toggleExternalMilestone = function(encodedId) {
  const msId = decodeURIComponent(encodedId);
  if (externalExpandedMilestones.has(msId)) externalExpandedMilestones.delete(msId);
  else externalExpandedMilestones.add(msId);
  renderExternalView();
};

/* ─── RENDER (MACRO) ─────────────────────────────────────────────────────── */
/* Linha de uma Sprint — reaproveitada tanto no detalhe de uma Fase (agrupada
   por Milestone) quanto, no futuro, em qualquer outra listagem de Sprints. */
function buildSprintRowHTML(ms) {
  const {autoProgress, manualOverride, status} = getMsProgress(ms);
  const displayPct = manualOverride !== null ? manualOverride : autoProgress;
  const color   = ms.color||'var(--blue)';
  const sClass  = STATUS_CLASS[status]||'sb-w';
  const todayStr = fmt(TODAY);
  const isOverdue = ms.end && ms.end < todayStr && status !== 'Concluída';
  const barHTML = buildBarHTML(ms.start, ms.end, status, displayPct, macroTimeline, isOverdue);
  return `<tr data-ms-id="${ms.id}" class="ms-row" onclick="enterDrill('${ms.id}')">
    <td style="width:32px"><span class="ms-color-dot" style="background:${color}"></span></td>
    <td>
      <span class="ms-name">${esc(ms.name)}</span>
      <span class="ms-issue-count">${getIssuesForMilestone(ms).length} tasks</span>
    </td>
    <td class="date-cell">${fmtBR(ms.start)}</td>
    <td class="date-cell ${isOverdue?'overdue':''}">${fmtBR(ms.end)}</td>
    <td onclick="event.stopPropagation()">
      <select class="sbadge ${sClass}" onchange="changeMsStatus('${ms.id}',this.value,this)">
        ${['Não iniciada','Andamento','Pausada','Concluída'].map(s =>
          `<option value="${s}" ${s===status?'selected':''}>${s}</option>`).join('')}
      </select>
    </td>
    <td class="progress-col" onclick="event.stopPropagation()">
      <div class="prog-track macro-prog-track" data-ms-id="${ms.id}"
           onmousedown="startMsDrag(event,'${ms.id}')"
           ontouchstart="startMsDragTouch(event,'${ms.id}')">
        <div class="prog-fill" style="width:${displayPct}%;background:${color}"></div>
        <div class="prog-label">${displayPct}%</div>
      </div>
      ${manualOverride !== null && manualOverride !== autoProgress ? `<div class="auto-prog-hint">auto: ${autoProgress}%</div>` : ''}
    </td>
    <td class="bar-cell-td"><div class="bar-outer">${barHTML}</div></td>
  </tr>`;
}

/* ─── ACOMPANHAMENTO: burn-up + Gantt das Sprints do Milestone atual ────── */
/* "Atual" = o Milestone cuja janela de datas contém hoje; se nenhum estiver
   ativo agora, o próximo que vai começar; se não houver nenhum no futuro,
   o último que já passou. Mesmo critério já usado pra Sprint na visão
   externa (getCurrentSprintMilestone), só que um nível acima. */
function getCurrentPeriod() {
  const todayStr = fmt(TODAY);
  const active = periods.filter(p => p.start && p.end && p.start <= todayStr && p.end >= todayStr)
    .sort((a,b) => (a.end||'').localeCompare(b.end||''));
  if (active.length) return active[0];
  const future = periods.filter(p => p.end && p.end >= todayStr)
    .sort((a,b) => (a.start||'').localeCompare(b.start||''));
  if (future.length) return future[0];
  return [...periods].sort((a,b) => (b.end||'').localeCompare(a.end||''))[0] || null;
}

let acompPeriodId = null;
function populateAcompPeriodSelect() {
  const sel = document.getElementById('acompPeriodSelect');
  if (!sel) return;
  sel.innerHTML = periods.length ? periods.map(p => {
    const faseName = phases.find(f => f.id === p.phaseId)?.name || '—';
    return `<option value="${escAttr(p.id)}" ${p.id===acompPeriodId?'selected':''}>${esc(faseName)} — ${esc(p.name)}</option>`;
  }).join('') : '<option value="">(nenhum milestone cadastrado)</option>';
}
window.onAcompPeriodChange = function() {
  acompPeriodId = document.getElementById('acompPeriodSelect').value || null;
  renderAcompanhamentoGantt();
};
function renderAcompanhamentoGantt() {
  if (!acompPeriodId || !periods.find(p => p.id === acompPeriodId)) {
    acompPeriodId = getCurrentPeriod()?.id || null;
  }
  populateAcompPeriodSelect();
  const period = periods.find(p => p.id === acompPeriodId);
  const body    = document.getElementById('acompBody');
  const countEl = document.getElementById('acompCount');
  if (!period) {
    body.innerHTML = '<tr><td colspan="7" class="no-data">Nenhum milestone cadastrado ainda. Clique em 🎯 Milestones.</td></tr>';
    if (countEl) countEl.textContent = '';
    return;
  }
  const sprints = internalMilestones.filter(m => m.periodId === period.id)
    .sort((a,b) => (a.start||'').localeCompare(b.start||''));
  if (countEl) countEl.textContent = `${sprints.length} sprint(s)`;
  const dates = sprints.flatMap(s => [s.start, s.end]).filter(Boolean);
  const from = dates.length ? dates.reduce((a,b)=>a<b?a:b) : (period.start || fmt(TODAY));
  const to   = dates.length ? dates.reduce((a,b)=>a>b?a:b) : (period.end   || fmt(TODAY));
  document.getElementById('acompFrom').value = from;
  document.getElementById('acompTo').value   = to;
  buildTimeline('acompFrom','acompTo','acompTlHeader');
  body.innerHTML = sprints.length
    ? sprints.map(buildSprintRowHTML).join('')
    : '<tr><td colspan="7" class="no-data">Nenhuma sprint neste milestone ainda.</td></tr>';
}

/* ─── NÍVEL 1: lista de Fases ─────────────────────────────────────────────── */
function renderFases() {
  const body = document.getElementById('macroBody');
  const countEl = document.getElementById('macroCount');
  if (countEl) countEl.textContent = `${phases.length} fase(s)`;
  const summaryEl = document.getElementById('summary');
  if (summaryEl) summaryEl.innerHTML = '';
  if (!phases.length) {
    body.innerHTML = '<tr><td colspan="7" class="no-data">Nenhuma fase cadastrada. Clique em 📂 Fases.</td></tr>';
    return;
  }
  const sorted = [...phases].sort((a,b) => (a.order||0)-(b.order||0));
  body.innerHTML = sorted.map(fase => {
    const msOfFase = periods.filter(p => p.phaseId === fase.id);
    const sprintCount = internalMilestones.filter(m => msOfFase.some(p=>p.id===m.periodId)).length;
    return `<tr class="ms-row" onclick="enterFase('${fase.id}')">
      <td style="width:32px"><span class="ms-color-dot" style="background:${fase.color||'var(--blue)'}"></span></td>
      <td>
        <span class="ms-name">${esc(fase.name)}</span>
        <span class="ms-issue-count">${msOfFase.length} milestone(s) · ${sprintCount} sprint(s)</span>
      </td>
      <td class="date-cell">—</td>
      <td class="date-cell">—</td>
      <td></td>
      <td class="progress-col"></td>
      <td class="bar-cell-td"></td>
    </tr>`;
  }).join('');
}

/* ─── NÍVEL 2: detalhe de uma Fase — Milestones, cada um com suas Sprints ── */
let currentFaseId = null;
function renderFaseDetail() {
  const fase = phases.find(p => p.id === currentFaseId);
  if (!fase) { switchView('fases'); return; }
  if (!document.getElementById('macroFrom').value) setDefaultMacroFilters();
  buildTimeline('macroFrom','macroTo','macroTlHeader');
  const msOfFase = periods.filter(p => p.phaseId === fase.id)
    .sort((a,b) => (a.start||'').localeCompare(b.start||''));
  const countEl = document.getElementById('macroCount');
  if (countEl) countEl.textContent = `${msOfFase.length} milestone(s)`;
  const sprintsInFase = internalMilestones.filter(m => msOfFase.some(p=>p.id===m.periodId));
  renderSummaryMacro(sprintsInFase);
  const body = document.getElementById('macroBody');
  if (!msOfFase.length) {
    body.innerHTML = '<tr><td colspan="7" class="no-data">Nenhum milestone nesta fase ainda. Clique em 🎯 Milestones.</td></tr>';
    return;
  }
  body.innerHTML = msOfFase.map(period => {
    const sprints = internalMilestones.filter(m => m.periodId === period.id)
      .sort((a,b) => (a.start||'').localeCompare(b.start||''));
    const headerRow = `<tr class="milestone-group-header">
      <td colspan="7">
        <span class="ms-color-dot" style="background:${period.color||'var(--blue)'}"></span>
        <strong>${esc(period.name)}</strong>
        <span class="ms-issue-count">${fmtBR(period.start)} → ${fmtBR(period.end)} · ${sprints.length} sprint(s)</span>
        <button class="btn" style="margin-left:8px" onclick="event.stopPropagation();openPeriodFormModal('${period.id}')">✎ Editar</button>
        <button class="btn btn-new-ms" style="margin-left:4px" onclick="event.stopPropagation();openMsFormModal(null,'${period.id}')">＋ Nova Sprint</button>
      </td>
    </tr>`;
    const sprintRows = sprints.length
      ? sprints.map(buildSprintRowHTML).join('')
      : '<tr><td colspan="7" class="no-data" style="padding:10px 16px;text-align:left">Nenhuma sprint neste milestone ainda.</td></tr>';
    return headerRow + sprintRows;
  }).join('');
}

window.enterFase = function(faseId) {
  const fase = phases.find(p => p.id === faseId);
  if (!fase) return;
  currentView = 'fase'; currentFaseId = faseId; drillMsId = null;
  document.getElementById('issuesWrap').style.display = 'none';
  document.getElementById('kanbanWrap').style.display = 'none';
  document.getElementById('burnupWrap').style.display = 'none';
  document.getElementById('macroWrap').style.display = '';
  document.getElementById('issueToolbar').style.display = 'none';
  document.getElementById('burnupToolbar').style.display = 'none';
  document.getElementById('macroToolbar').style.display = '';
  document.getElementById('breadcrumb').style.display = 'flex';
  document.getElementById('breadcrumbMilestoneSelect').style.display = 'none';
  const faseNameEl = document.getElementById('breadcrumbFaseName');
  faseNameEl.style.display = '';
  faseNameEl.textContent = fase.name;
  const editBtn = document.getElementById('btnEditDrillMilestone');
  const allowed = canEditMilestones(userProfile);
  editBtn.style.display = allowed ? '' : 'none';
  editBtn.disabled = !allowed;
  editBtn.onclick = () => openPhaseFormModal(currentFaseId);
  document.getElementById('btnMilestones').style.display = 'none';
  document.getElementById('fabFases').classList.add('active');
  document.getElementById('fabTasks').classList.remove('active');
  document.getElementById('fabKanban').classList.remove('active');
  document.getElementById('sprintHistory').style.display = 'none';
  const faseActions = document.getElementById('faseDetailActions');
  if (faseActions) faseActions.style.display = allowed ? '' : 'none';
  renderFaseDetail();
};

/* Fonte única da verdade pro vínculo task↔sprint: task.internalMilestoneId.
   (ms.issueIids era um array antigo, da época do GitLab, que só era
   atualizado pelo checklist "Issues vinculadas" do formulário de Sprint —
   ficava desincronizado sempre que a task era vinculada pelo lado dela
   mesma (formulário de task) ou pelo import do backlog, mostrando "0
   tasks" mesmo com tasks de verdade vinculadas.) */
function getIssuesForMilestone(ms) {
  return allIssues.filter(issue => issue.internalMilestoneId === ms.id);
}

/* Todas as tasks de um Milestone (period) — soma das tasks de todas as
   Sprints vinculadas a ele. Usado no hover do burn-up. */
function getTasksForPeriod(period) {
  const sprintIds = new Set(internalMilestones.filter(m => m.periodId === period.id).map(m => m.id));
  return allIssues.filter(t => sprintIds.has(t.internalMilestoneId));
}

function getCompletedIssuesForMilestone(ms) {
  return getIssuesForMilestone(ms)
    .filter(issue => issue.status === 'Concluída')
    .sort((a,b) =>
      String(b.completedAt?.toMillis?.() || 0).localeCompare(String(a.completedAt?.toMillis?.() || 0)) ||
      (b.end || '').localeCompare(a.end || '') ||
      Number(b.iid) - Number(a.iid)
    );
}

function renderSprintHistory(ms) {
  const panel = document.getElementById('sprintHistory');
  const list  = document.getElementById('historyList');
  const count = document.getElementById('historyCount');
  const subtitle = document.getElementById('historySubtitle');
  if (!panel || !list) return;

  const rows = [];
  if (ms?.history?.trim()) {
    rows.push({
      type: 'note',
      ms,
      text: ms.history.trim(),
    });
  }
  if (ms) getCompletedIssuesForMilestone(ms).forEach(issue => rows.push({ type: 'issue', ms, issue }));

  const issueCount = rows.filter(row => row.type === 'issue').length;
  if (count) count.textContent = `${issueCount} concluída${issueCount === 1 ? '' : 's'}`;
  if (subtitle) subtitle.textContent = ms
    ? `Demandas concluídas em ${ms.name}`
    : 'Demandas concluídas desta sprint';

  if (!rows.length) {
    list.innerHTML = '<p class="history-empty">Nenhuma task concluída nesta sprint.</p>';
    return;
  }

  list.innerHTML = rows.map(row => {
    if (row.type === 'note') {
      return `<div class="history-note">
        <span class="history-ms">${esc(row.ms.name)}</span>
        <p>${esc(row.text).replace(/\n/g, '<br>')}</p>
      </div>`;
    }
    const issue = row.issue;
    const doneAt = issue.completedAt?.toDate
      ? issue.completedAt.toDate().toLocaleDateString('pt-BR')
      : '';
    const title = issue.url
      ? `<a href="${esc(issue.url)}" target="_blank">${esc(issue.title)}</a>`
      : `<span>${esc(issue.title)}</span>`;
    return `<div class="history-item">
      <span class="history-iid">#${issue.iid}</span>
      <div class="history-main">
        ${title}
        <span class="history-meta">${doneAt ? `Concluída em ${doneAt}` : 'Concluída'}</span>
      </div>
    </div>`;
  }).join('');
}

/*
  Progresso da milestone:
  - autoProgress: média calculada a partir do progresso das issues vinculadas
    (sempre recalculada, reflete o estado atual das issues).
  - manualOverride: só existe se alguém arrastou manualmente a barra desta
    milestone E essa milestone NÃO TEM issues vinculadas (nesse caso não há
    progresso automático possível, então o valor manual é necessário).
    Se a milestone tem issues vinculadas, o progresso automático sempre
    prevalece e qualquer override manual antigo é ignorado.
  - status: vem do cadastro da milestone (editável agora também na grade).
*/
function getMsProgress(ms) {
  let autoProgress = 0;
  const linked = getIssuesForMilestone(ms);
  const hasLinkedIssues = linked.length > 0;
  if (hasLinkedIssues) {
    autoProgress = Math.round(linked.reduce((s,i) => s+(i.pct||0), 0) / linked.length);
  }
  const savedManual   = ms.manualProgressPct ?? null;
  const manualOverride = hasLinkedIssues ? null : savedManual;
  const status = ms.status || 'Não iniciada';
  return {autoProgress, manualOverride, status};
}

/* ─── DRAG PROGRESS ──────────────────────────────────────────────────────── */
window.changeStatus = function(taskId, val, sel) {
  const task = allIssues.find(t => t.id === taskId);
  const patch = { status: val };
  if (val === 'Concluída') patch.pct = 100;
  else if ((task?.pct||0) === 100) patch.pct = 90;
  updateTask(taskId, patch);
};

/* Altera o status de uma milestone interna diretamente na grade (sem abrir o modal) */
window.changeMsStatus = function(msId, val, sel) {
  const idx = internalMilestones.findIndex(m => m.id === msId);
  if (idx === -1) return;
  internalMilestones[idx] = { ...internalMilestones[idx], status: val };
  if (val === 'Concluída') {
    // Status concluído manualmente também fixa o progresso em 100%,
    // igual ao comportamento já existente para issues individuais.
    internalMilestones[idx].manualProgressPct = 100;
  }
  saveMilestonesLocal(); saveToCentralData(); refreshMacroArea();
};

function makeDrag(taskId, el) {
  const track = el;
  return function onMove(x) {
    const rect = track.getBoundingClientRect();
    const p    = Math.round(Math.min(100, Math.max(0, (x-rect.left)/rect.width*100)));
    const task = allIssues.find(t => t.id === taskId);
    let status = task?.status || 'Andamento';
    if (p===100) status='Concluída';
    else if (p<100 && status==='Concluída') status='Andamento';
    updateProgUI_Minimal(rowOf(taskId), p, status);
    return { p, status };
  };
}

window.startDrag = function(e, taskId) {
  e.preventDefault();
  const onMove = makeDrag(taskId, e.currentTarget);
  let last = null;
  const mv = ev => { last = onMove(ev.clientX); };
  const onUp = () => {
    if (last) updateTask(taskId, { pct: last.p, status: last.status });
    document.removeEventListener('mousemove', mv);
    document.removeEventListener('mouseup', onUp);
  };
  mv(e);
  document.addEventListener('mousemove', mv);
  document.addEventListener('mouseup', onUp);
};
window.startDragTouch = function(e, taskId) {
  const track = e.currentTarget;
  let last = null;
  const onMove = ev => {
    const t = ev.touches[0];
    const rect = track.getBoundingClientRect();
    const p = Math.round(Math.min(100,Math.max(0,(t.clientX-rect.left)/rect.width*100)));
    const task = allIssues.find(x => x.id === taskId);
    let status = task?.status || 'Andamento';
    if (p===100) status='Concluída'; else if (p<100&&status==='Concluída') status='Andamento';
    last = { p, status };
    updateProgUI_Minimal(rowOf(taskId), p, status);
  };
  const onEnd = () => {
    if (last) updateTask(taskId, { pct: last.p, status: last.status });
    document.removeEventListener('touchmove',onMove);
    document.removeEventListener('touchend',onEnd);
  };
  document.addEventListener('touchmove',onMove,{passive:false});
  document.addEventListener('touchend',onEnd);
};

window.startMsDrag = function(e, msId) {
  e.preventDefault();
  const ms = internalMilestones.find(m=>m.id===msId);
  if (ms && getIssuesForMilestone(ms).length) {
    // Progresso é automático (vem das tasks) — arrasto manual desabilitado.
    flashAutoProgressHint(msId);
    return;
  }
  const track = e.currentTarget;
  let lastP = null;
  const onMove = ev => {
    const rect = track.getBoundingClientRect();
    const p = Math.round(Math.min(100,Math.max(0,(ev.clientX-rect.left)/rect.width*100)));
    lastP = p;
    const fill=track.querySelector('.prog-fill'), label=track.querySelector('.prog-label');
    const color=ms?.color||'var(--blue)';
    if(fill){fill.style.width=p+'%';fill.style.background=color;}
    if(label) label.textContent=p+'%';
  };
  const onUp=()=>{
    if (lastP !== null) {
      const idx = internalMilestones.findIndex(m=>m.id===msId);
      if (idx !== -1) internalMilestones[idx] = { ...internalMilestones[idx], manualProgressPct: lastP };
    }
    saveMilestonesLocal(); saveToCentralData(); refreshMacroArea();
    document.removeEventListener('mousemove',onMove); document.removeEventListener('mouseup',onUp);
  };
  onMove(e);
  document.addEventListener('mousemove',onMove); document.addEventListener('mouseup',onUp);
};
window.startMsDragTouch = function(e, msId) {
  const ms = internalMilestones.find(m=>m.id===msId);
  if (ms && getIssuesForMilestone(ms).length) {
    flashAutoProgressHint(msId);
    return;
  }
  const track=e.currentTarget;
  let lastP = null;
  const onMove=ev=>{
    const t=ev.touches[0], rect=track.getBoundingClientRect();
    const p=Math.round(Math.min(100,Math.max(0,(t.clientX-rect.left)/rect.width*100)));
    lastP = p;
    const fill=track.querySelector('.prog-fill'), label=track.querySelector('.prog-label');
    if(fill) fill.style.width=p+'%'; if(label) label.textContent=p+'%';
  };
  const onEnd=()=>{
    if (lastP !== null) {
      const idx = internalMilestones.findIndex(m=>m.id===msId);
      if (idx !== -1) internalMilestones[idx] = { ...internalMilestones[idx], manualProgressPct: lastP };
    }
    saveMilestonesLocal(); saveToCentralData(); refreshMacroArea();
    document.removeEventListener('touchmove',onMove); document.removeEventListener('touchend',onEnd);
  };
  document.addEventListener('touchmove',onMove,{passive:false});
  document.addEventListener('touchend',onEnd);
};

/* Pequeno feedback visual quando o usuário tenta arrastar uma barra de
   progresso que é controlada automaticamente pelas issues vinculadas. */
function flashAutoProgressHint(msId) {
  const track = document.querySelector(`.macro-prog-track[data-ms-id="${msId}"]`);
  if (!track) return;
  track.classList.add('prog-locked-flash');
  setTimeout(() => track.classList.remove('prog-locked-flash'), 400);
}

/* ─── MODAL: MILESTONES ──────────────────────────────────────────────────── */
window.openMsModal = function() {
  if (!canAccessConfig(userProfile)) return;
  editingMsId=null; renderMsList();
  document.getElementById('msModal').style.display='';
  document.getElementById('msModalBackdrop').style.display='';
};
function populateMsPeriodSelect(selectedPeriodId) {
  const sel = document.getElementById('msPeriod');
  if (!sel) return;
  sel.innerHTML = '<option value="">(sem milestone)</option>' + periods.map(p => {
    const phaseName = phases.find(ph => ph.id === p.phaseId)?.name || '—';
    return `<option value="${escAttr(p.id)}" ${p.id===selectedPeriodId?'selected':''}>${esc(phaseName)} — ${esc(p.name)}</option>`;
  }).join('');
}
window.openMsFormModal = function(id, defaultPeriodId) {
  if (!canEditMilestones(userProfile)) return;
  clearMsSaveFeedback();
  if (id) {
    const ms=internalMilestones.find(m=>m.id===id); if(!ms) return;
    editingMsId=id;
    document.getElementById('msName').value   = ms.name;
    document.getElementById('msStart').value  = ms.start||'';
    document.getElementById('msEnd').value    = ms.end||'';
    selectMsColor(ms.color);
    document.getElementById('msStatus').value = ms.status||'Não iniciada';
    document.getElementById('msHistory').value = ms.history||'';
    populateMsPeriodSelect(ms.periodId||'');
    selectedIssueIids = new Set((ms.issueIids||[]).map(Number));
    document.getElementById('msFormTitle').textContent='Editar Sprint';
    const applyRow = document.getElementById('msApplyEndDateRow');
    if (applyRow) applyRow.style.display = '';
  } else {
    editingMsId=null; clearMsForm();
    populateMsPeriodSelect(defaultPeriodId || '');
    document.getElementById('msFormTitle').textContent='Nova Sprint';
    const applyRow = document.getElementById('msApplyEndDateRow');
    if (applyRow) applyRow.style.display = 'none';
  }
  renderMsColorPalette();
  populateIssuePicker(); updatePickerCount();
  document.getElementById('msFormModal').style.display='';
  document.getElementById('msFormModalBackdrop').style.display='';
};
window.closeMsModal = function() {
  document.getElementById('msModal').style.display='none';
  document.getElementById('msModalBackdrop').style.display='none';
  closeMsFormModal(); editingMsId=null;
};
window.closeMsFormModal = function() {
  document.getElementById('msFormModal').style.display='none';
  document.getElementById('msFormModalBackdrop').style.display='none';
  editingMsId=null;
};
function clearMsForm() {
  document.getElementById('msName').value=''; document.getElementById('msStart').value='';
  document.getElementById('msEnd').value=''; selectMsColor();
  document.getElementById('msStatus').value='Não iniciada';
  document.getElementById('msHistory').value='';
  selectedIssueIids=new Set(); updatePickerCount(); populateIssuePicker();
}
function selectMsColor(color = MS_COLOR_POOL[0]) {
  const selected = MS_COLOR_POOL.includes(color) ? color : MS_COLOR_POOL[0];
  document.getElementById('msColor').value = selected;
  renderMsColorPalette();
}
function renderMsColorPalette() {
  const palette = document.getElementById('msColorPalette');
  if (!palette) return;
  const selected = document.getElementById('msColor')?.value || MS_COLOR_POOL[0];
  palette.innerHTML = MS_COLOR_POOL.map(color =>
    `<button type="button" class="color-swatch ${color === selected ? 'selected' : ''}" ` +
    `style="background:${color}" aria-label="Selecionar cor ${color}" onclick="selectMsColor('${color}')"></button>`
  ).join('');
}
function clearMsSaveFeedback() {
  if (msSaveFeedbackTimer) clearTimeout(msSaveFeedbackTimer);
  msSaveFeedbackTimer = null;
  ['msSaveFeedback', 'msListSaveFeedback'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = '';
    el.className = 'form-save-feedback';
  });
}
function showMsSaveFeedback(message, type = 'ok') {
  clearMsSaveFeedback();
  ['msSaveFeedback', 'msListSaveFeedback'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = message;
    el.className = `form-save-feedback ${type}`;
  });
  msSaveFeedbackTimer = setTimeout(clearMsSaveFeedback, 2600);
}
function renderMsList() {
  const list=document.getElementById('msList'), empty=document.getElementById('msListEmpty');
  if (!internalMilestones.length) { empty.style.display=''; list.querySelectorAll('.ms-list-item').forEach(el=>el.remove()); return; }
  empty.style.display='none'; list.querySelectorAll('.ms-list-item').forEach(el=>el.remove());
  const sorted=[...internalMilestones].sort((a,b)=>
    (b.start||'').localeCompare(a.start||'')|| (b.end||'').localeCompare(a.end||'')|| (a.name||'').localeCompare(b.name||''));
  sorted.forEach(ms=>{
    const div=document.createElement('div'); div.className='ms-list-item';
    div.innerHTML=`
      <span class="ms-list-dot" style="background:${ms.color||'#2e6fcc'}"></span>
      <div class="ms-list-info">
        <span class="ms-list-name">${esc(ms.name)}</span>
        <span class="ms-list-meta">${fmtBR(ms.start)} → ${fmtBR(ms.end)} · ${getIssuesForMilestone(ms).length} tasks · <b>${ms.status}</b></span>
      </div>
      <div class="ms-list-actions">
        <button class="btn" onclick="editMilestone('${ms.id}')">✎ Editar</button>
        <button class="btn btn-danger" onclick="deleteMilestone('${ms.id}')">✕</button>
      </div>`;
    list.appendChild(div);
  });
}
window.editMilestone   = id => openMsFormModal(id);
window.deleteMilestone = function(id) {
  if (!confirm('Remover esta sprint?')) return;
  internalMilestones=internalMilestones.filter(m=>m.id!==id);
  saveMilestonesLocal(); saveToCentralData(); renderMsList();
  if (currentView==='fases' || currentView==='fase') refreshMacroArea();
};
window.saveMilestone = async function() {
  const saveBtn = document.getElementById('btnSaveMilestone');
  const name   = document.getElementById('msName').value.trim();
  const start  = document.getElementById('msStart').value;
  const end    = document.getElementById('msEnd').value;
  const color  = MS_COLOR_POOL.includes(document.getElementById('msColor').value)
    ? document.getElementById('msColor').value
    : MS_COLOR_POOL[0];
  const status = document.getElementById('msStatus').value;
  const history = document.getElementById('msHistory').value.trim();
  const periodId = document.getElementById('msPeriod')?.value || null;
  if (!name)      { alert('Informe o nome da sprint.'); return; }
  if (!start)     { alert('Informe a data de início.'); return; }
  if (!end)       { alert('Informe a data de fim.'); return; }
  if (end<start)  { alert('A data de fim não pode ser anterior ao início.'); return; }
  const issueIids = [...selectedIssueIids];
  const savedMsId = editingMsId || `ms_${Date.now()}`;
  if (editingMsId) {
    const idx = internalMilestones.findIndex(m=>m.id===editingMsId);
    if (idx!==-1) {
      internalMilestones[idx] = mergeMilestoneIssueSnapshots({
        ...internalMilestones[idx], name, start, end, color, status, history, periodId
      }, issueIids);
    }
  } else {
    internalMilestones.push(mergeMilestoneIssueSnapshots({
      id: savedMsId, name, start, end, color, status, history, periodId, projectId: activeProjectId
    }, issueIids));
  }
  // Atualiza internalMilestoneId nas tasks vinculadas (Firestore)
  issueIids.forEach(iid => {
    const task = allIssues.find(t => Number(t.iid) === Number(iid));
    if (task) updateTask(task.id, { internalMilestoneId: savedMsId });
  });
  try {
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Salvando...';
    }
    saveMilestonesLocal(); await saveToCentralData();
    closeMsFormModal(); clearMsForm(); renderMsList();
    setDefaultMacroFilters();
    if (currentView==='fases' || currentView==='fase') refreshMacroArea();
    if (currentView==='drill' && drillMsId === savedMsId) enterDrill(savedMsId);
    showMsSaveFeedback('Sprint salva.');
  } catch(e) {
    console.error('Erro ao salvar milestone:', e);
    showMsSaveFeedback('Erro ao salvar.', 'err');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Salvar milestone';
    }
  }
};

/* Sobrescreve a data de fim de TODAS as tasks vinculadas a esta Sprint (via
   internalMilestoneId — fonte única da verdade, não o checklist legado) com
   a data de fim atual do formulário. Ação explícita e destrutiva (confirm),
   só disponível editando uma Sprint já salva. */
window.applyMsEndDateToTasks = async function() {
  if (!editingMsId) return;
  const end = document.getElementById('msEnd').value;
  if (!end) { alert('Informe a data de fim antes de aplicar.'); return; }
  const ms = internalMilestones.find(m => m.id === editingMsId);
  if (!ms) return;
  const tasks = getIssuesForMilestone(ms);
  if (!tasks.length) { alert('Nenhuma task vinculada a esta sprint ainda.'); return; }
  if (!confirm(`Isso vai sobrescrever a data de fim de ${tasks.length} task(s) vinculada(s) a esta sprint para ${fmtBR(end)}. Continuar?`)) return;
  const btn = document.getElementById('btnApplyMsEndDate');
  const original = btn ? btn.textContent : '';
  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Aplicando...'; }
    await Promise.all(tasks.map(t => updateTask(t.id, { end })));
    showMsSaveFeedback(`Data de fim aplicada a ${tasks.length} task(s).`);
  } catch(e) {
    console.error('Erro ao aplicar data de fim às tasks:', e);
    showMsSaveFeedback('Erro ao aplicar data de fim.', 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
};

/* ─── ISSUE PICKER ───────────────────────────────────────────────────────── */
function populateIssuePicker() {
  const picker=document.getElementById('issuePicker'); picker.innerHTML='';
  if (!allIssues.length) {
    picker.innerHTML='<p class="picker-empty">Nenhuma task cadastrada ainda — crie tasks no Kanban primeiro.</p>'; return;
  }
  const search=(document.getElementById('issuePickerSearch')?.value||'').toLowerCase();
  const shown=allIssues.filter(i=>!search||String(i.iid).includes(search)||i.title.toLowerCase().includes(search));
  shown.forEach(issue=>{
    const checked=selectedIssueIids.has(Number(issue.iid));
    const row=document.createElement('label'); row.className='picker-row'+(checked?' checked':'');
    row.innerHTML=`
      <input type="checkbox" value="${issue.iid}" ${checked?'checked':''} onchange="toggleIssue(${issue.iid},this)">
      <span class="picker-iid">#${issue.iid}</span>
      <span class="picker-title">${esc(issue.title)}</span>
      <span class="picker-dates">${fmtBR(issue.start)} → ${fmtBR(issue.end)}</span>`;
    picker.appendChild(row);
  });
  if (!shown.length) picker.innerHTML='<p class="picker-empty">Nenhuma task encontrada.</p>';
}
window.toggleIssue=function(iid,checkbox){
  if (checkbox.checked) selectedIssueIids.add(Number(iid)); else selectedIssueIids.delete(Number(iid));
  const row=checkbox.closest('.picker-row'); if(row) row.classList.toggle('checked',checkbox.checked);
  updatePickerCount();
};
function updatePickerCount() {
  const el=document.getElementById('issuePickerCount'); if(el) el.textContent=`${selectedIssueIids.size} selecionadas`;
}
window.filterIssuePicker=function(){ populateIssuePicker(); };

/* ─── PROJECT SELECTOR (UI) ──────────────────────────────────────────────── */
function renderProjectSelector() {
  const container = document.getElementById('projectSelectorWrap');
  if (!container) return;

  const visible = projects.filter(p => !p.archived);
  if (!visible.length) {
    container.innerHTML = `<span class="proj-selector-empty">Nenhum projeto cadastrado</span>`;
    return;
  }
  container.innerHTML = visible.map(p => `
    <button class="proj-tab ${p.id===activeProjectId?'active':''}"
            onclick="switchProject('${p.id}')" title="${esc(p.name||'')}">
      ${esc(p.name)}
    </button>`).join('');
}

/* ─── CONFIG MODAL ────────────────────────────────────────────────────────── */
window.openCfgModal = function() {
  if (!canAccessConfig(userProfile)) return;
  renderProjectList();
  renderMigrationButton();
  renderBacklogImportButton();
  renderEmmaImportButton();
  const archBtn = document.getElementById('btnArchivedProjects');
  if (archBtn) archBtn.style.display = userProfile?.role === 'admin' ? '' : 'none';
  document.getElementById('cfgModal').style.display='';
  document.getElementById('cfgModalBackdrop').style.display='';
};
window.closeCfgModal = function() {
  document.getElementById('cfgModal').style.display='none';
  document.getElementById('cfgModalBackdrop').style.display='none';
};

function renderProjectList() {
  const list = document.getElementById('cfgProjectList');
  if (!list) return;
  const visible = projects.filter(p => !p.archived);
  if (!visible.length) {
    list.innerHTML='<p class="modal-cfg-hint">Nenhum projeto cadastrado ainda.</p>'; return;
  }
  list.innerHTML = visible.map(p => `
    <div class="cfg-proj-item ${p.id===activeProjectId?'cfg-proj-active':''}">
      <div class="cfg-proj-info">
        <span class="cfg-proj-name">${esc(p.name)}</span>
        <span class="cfg-proj-ms">${(p.kanbanColumns||[]).length} coluna(s) no Kanban</span>
      </div>
      <div class="cfg-proj-actions">
        <button class="btn" onclick="editProject('${p.id}')">✎</button>
        <button class="btn" onclick="openKanbanColumnsModal('${p.id}')">⊟ Colunas</button>
        ${p.id===activeProjectId ? `<button class="btn" onclick="openTagsModal()">🏷 Tags</button>` : ''}
        ${p.id!==activeProjectId
          ? `<button class="btn" onclick="archiveProject('${p.id}')">🗄</button>
             <button class="btn btn-danger" onclick="deleteProject('${p.id}')">✕</button>`
          : '<span class="cfg-proj-badge">ativo</span>'}
      </div>
    </div>`).join('');
}

window.editProject = function(id) {
  const p = projects.find(x=>x.id===id); if(!p) return;
  document.getElementById('cfgProjEditId').value   = p.id;
  document.getElementById('cfgProjName').value      = p.name||'';
  document.getElementById('cfgProjDelivery').value  = p.estimatedDelivery||'';
  document.getElementById('cfgProjFormTitle').textContent = 'Editar Projeto';
  document.getElementById('cfgProjForm').style.display='';
};

window.deleteProject = function(id) {
  if (!confirm('Remover este projeto e todos os dados associados?')) return;
  projects = projects.filter(p=>p.id!==id);
  // Limpa dados locais do projeto removido
  localStorage.removeItem(`gantt_milestones_v1_${id}`);
  saveProjectsLocal();
  renderProjectList();
  renderProjectSelector();
};

window.openNewProjectForm = function() {
  document.getElementById('cfgProjEditId').value='';
  document.getElementById('cfgProjName').value='';
  document.getElementById('cfgProjDelivery').value='';
  document.getElementById('cfgProjFormTitle').textContent='Novo Projeto';
  document.getElementById('cfgProjForm').style.display='';
};

window.saveNewProject = function() {
  const name   = document.getElementById('cfgProjName').value.trim();
  const estimatedDelivery = document.getElementById('cfgProjDelivery')?.value || null;
  const editId = document.getElementById('cfgProjEditId')?.value?.trim();

  if (!name) { alert('Informe o nome do projeto.'); return; }

  // Pega firebase do projeto ativo atual (ou global) para reutilizar
  const existingFirebase = getActiveProject()?.firebaseConfig ||
    (window.__API_CONFIG__?.firebaseConfig?.apiKey !== 'SUA_API_KEY'
      ? window.__API_CONFIG__?.firebaseConfig : null);

  if (editId) {
    const idx=projects.findIndex(p=>p.id===editId);
    if (idx!==-1) projects[idx]={...projects[idx],name,estimatedDelivery};
  } else {
    const id='proj_'+Date.now();
    projects.push({
      id, name, estimatedDelivery, firebaseConfig: existingFirebase,
      kanbanColumns: DEFAULT_KANBAN_COLUMNS.map(c => ({...c})),
      tags: [], members: [], archived: false,
    });
    // Muda para o novo projeto automaticamente
    activeProjectId=id;
    loadMilestonesLocal(); allIssues=[];
    initFirebase(existingFirebase);
  }

  saveProjectsLocal();
  document.getElementById('cfgProjEditId').value='';
  document.getElementById('cfgProjForm').style.display='none';
  renderProjectList(); renderProjectSelector(); updateProjectBadge();
  closeCfgModal();
  subscribeTasks();
};

window.cancelProjForm = function() {
  document.getElementById('cfgProjForm').style.display='none';
  document.getElementById('cfgProjEditId').value='';
};

window.newProject = function() {
  openNewProjectForm();
};

/* ─── MODAL: COLUNAS DO KANBAN (configurável por projeto) ────────────────── */
let _kanbanColumnsTargetProjectId = null;
window.openKanbanColumnsModal = function(projectId) {
  _kanbanColumnsTargetProjectId = projectId || activeProjectId;
  renderKanbanColumnsList();
  document.getElementById('kanbanColumnsModal').style.display='';
  document.getElementById('kanbanColumnsModalBackdrop').style.display='';
};
window.closeKanbanColumnsModal = function() {
  document.getElementById('kanbanColumnsModal').style.display='none';
  document.getElementById('kanbanColumnsModalBackdrop').style.display='none';
};
function renderKanbanColumnsList() {
  const list = document.getElementById('kanbanColumnsList');
  const proj = projects.find(p => p.id === _kanbanColumnsTargetProjectId);
  if (!list || !proj) return;
  const cols = proj.kanbanColumns || [];
  list.innerHTML = cols.length ? cols.map((c,i) => `
    <div class="ms-list-item">
      <span class="ms-list-dot" style="background:${esc(c.color||'var(--blue)')}"></span>
      <div class="ms-list-info">
        <input type="text" value="${escAttr(c.name)}" style="width:100%;margin-bottom:4px"
          onchange="renameKanbanColumn(${i}, this.value)" />
        <span class="ms-list-meta">
          <label><input type="checkbox" ${c.isDoneColumn?'checked':''} onchange="toggleKanbanColumnDone(${i}, this.checked)" /> é a coluna de "concluído"</label>
        </span>
      </div>
      <div class="ms-list-actions">
        <button class="btn" onclick="moveKanbanColumn(${i},-1)">↑</button>
        <button class="btn" onclick="moveKanbanColumn(${i},1)">↓</button>
        <button class="btn btn-danger" onclick="deleteKanbanColumn(${i})">✕</button>
      </div>
    </div>`).join('') : '<p class="modal-empty">Nenhuma coluna — adicione a primeira abaixo.</p>';
}
function _saveKanbanColumns(cols) {
  const idx = projects.findIndex(p => p.id === _kanbanColumnsTargetProjectId);
  if (idx === -1) return;
  projects[idx] = { ...projects[idx], kanbanColumns: cols.map((c,i) => ({...c, order:i})) };
  saveProjectsLocal();
  renderKanbanColumnsList();
  if (currentView === 'kanban') renderKanban();
}
window.renameKanbanColumn = function(i, name) {
  const proj = projects.find(p => p.id === _kanbanColumnsTargetProjectId);
  const cols = [...(proj?.kanbanColumns||[])]; if (!cols[i]) return;
  cols[i] = { ...cols[i], name }; _saveKanbanColumns(cols);
};
window.toggleKanbanColumnDone = function(i, checked) {
  const proj = projects.find(p => p.id === _kanbanColumnsTargetProjectId);
  const cols = [...(proj?.kanbanColumns||[])]; if (!cols[i]) return;
  cols[i] = { ...cols[i], isDoneColumn: checked }; _saveKanbanColumns(cols);
};
window.moveKanbanColumn = function(i, dir) {
  const proj = projects.find(p => p.id === _kanbanColumnsTargetProjectId);
  const cols = [...(proj?.kanbanColumns||[])];
  const j = i + dir; if (j<0 || j>=cols.length) return;
  [cols[i], cols[j]] = [cols[j], cols[i]]; _saveKanbanColumns(cols);
};
window.deleteKanbanColumn = function(i) {
  const proj = projects.find(p => p.id === _kanbanColumnsTargetProjectId);
  const cols = [...(proj?.kanbanColumns||[])];
  if (cols.length <= 1) { alert('O board precisa de pelo menos 1 coluna.'); return; }
  if (!confirm('Remover esta coluna? Tasks nela ficam sem coluna até serem movidas.')) return;
  cols.splice(i,1); _saveKanbanColumns(cols);
};
window.addKanbanColumn = function() {
  const proj = projects.find(p => p.id === _kanbanColumnsTargetProjectId);
  const cols = [...(proj?.kanbanColumns||[])];
  cols.push({ id: 'col_'+Date.now(), name: 'Nova coluna', color: 'var(--blue)', order: cols.length, isDoneColumn:false });
  _saveKanbanColumns(cols);
};

/* ─── MODAL: TAGS (cadastro pelo admin, por projeto) ─────────────────────── */
const TAG_COLOR_POOL = MS_COLOR_POOL;
window.openTagsModal = function() {
  renderTagsList();
  document.getElementById('tagsModal').style.display='';
  document.getElementById('tagsModalBackdrop').style.display='';
};
window.closeTagsModal = function() {
  document.getElementById('tagsModal').style.display='none';
  document.getElementById('tagsModalBackdrop').style.display='none';
};
function renderTagsList() {
  const list = document.getElementById('tagsList');
  const proj = getActiveProject();
  if (!list || !proj) return;
  const tags = proj.tags || [];
  list.innerHTML = tags.length ? tags.map((t,i) => `
    <div class="ms-list-item">
      <span class="ms-list-dot" style="background:${esc(t.color||'var(--blue)')}"></span>
      <div class="ms-list-info">
        <input type="text" value="${escAttr(t.name)}" style="width:100%" onchange="renameTag(${i}, this.value)" />
      </div>
      <div class="ms-list-actions">
        <div class="color-palette">${TAG_COLOR_POOL.map(c => `<button type="button" class="color-swatch ${c===t.color?'selected':''}" style="background:${c}" onclick="recolorTag(${i},'${c}')"></button>`).join('')}</div>
        <button class="btn btn-danger" onclick="deleteTag(${i})">✕</button>
      </div>
    </div>`).join('') : '<p class="modal-empty">Nenhuma tag cadastrada — adicione a primeira abaixo.</p>';
}
function _saveTags(tags) {
  const idx = projects.findIndex(p => p.id === activeProjectId);
  if (idx === -1) return;
  projects[idx] = { ...projects[idx], tags };
  saveProjectsLocal();
  renderTagsList();
  render(); if (currentView==='kanban') renderKanban();
}
window.renameTag = function(i, name) {
  const tags = [...(getActiveProject()?.tags||[])]; if (!tags[i]) return;
  tags[i] = { ...tags[i], name }; _saveTags(tags);
};
window.recolorTag = function(i, color) {
  const tags = [...(getActiveProject()?.tags||[])]; if (!tags[i]) return;
  tags[i] = { ...tags[i], color }; _saveTags(tags);
};
window.deleteTag = function(i) {
  const tags = [...(getActiveProject()?.tags||[])];
  if (!confirm('Remover esta tag? Ela será desvinculada das tasks que a usavam.')) return;
  const removed = tags.splice(i,1)[0];
  _saveTags(tags);
  if (removed) allIssues.filter(t => (t.labels||[]).includes(removed.id))
    .forEach(t => updateTask(t.id, { labels: (t.labels||[]).filter(id => id !== removed.id) }));
};
window.addTag = function() {
  const tags = [...(getActiveProject()?.tags||[])];
  tags.push({ id: 'tag_'+Date.now(), name: 'Nova tag', color: TAG_COLOR_POOL[tags.length % TAG_COLOR_POOL.length] });
  _saveTags(tags);
};

/* ─── MODAL: FASES (nível acima do Milestone) ────────────────────────────── */
window.openPhasesModal = function() {
  renderPhasesList();
  document.getElementById('phasesModal').style.display='';
  document.getElementById('phasesModalBackdrop').style.display='';
};
window.closePhasesModal = function() {
  document.getElementById('phasesModal').style.display='none';
  document.getElementById('phasesModalBackdrop').style.display='none';
  closePhaseFormModal();
};
function renderPhasesList() {
  const list = document.getElementById('phasesList');
  if (!list) return;
  list.innerHTML = phases.length ? phases.map((p) => `
    <div class="ms-list-item">
      <span class="ms-list-dot" style="background:${esc(p.color||'var(--blue)')}"></span>
      <div class="ms-list-info">
        <span class="ms-list-name">${esc(p.name)}</span>
        <span class="ms-list-meta">${(periods.filter(pd=>pd.phaseId===p.id)).length} milestone(s)</span>
      </div>
      <div class="ms-list-actions">
        <button class="btn" onclick="openPhaseFormModal('${escAttr(p.id)}')">✎ Editar</button>
        <button class="btn btn-danger" onclick="deletePhase('${escAttr(p.id)}')">✕</button>
      </div>
    </div>`).join('') : '<p class="modal-empty">Nenhuma fase cadastrada ainda.</p>';
}
let editingPhaseId = null;
window.openPhaseFormModal = function(id) {
  if (id) {
    const p = phases.find(x=>x.id===id); if (!p) return;
    editingPhaseId = id;
    document.getElementById('phaseName').value = p.name;
    selectPhaseColor(p.color);
    document.getElementById('phaseFormTitle').textContent = 'Editar Fase';
  } else {
    editingPhaseId = null;
    document.getElementById('phaseName').value = '';
    selectPhaseColor();
    document.getElementById('phaseFormTitle').textContent = 'Nova Fase';
  }
  renderPhaseColorPalette();
  document.getElementById('phaseFormModal').style.display='';
  document.getElementById('phaseFormModalBackdrop').style.display='';
};
window.closePhaseFormModal = function() {
  document.getElementById('phaseFormModal').style.display='none';
  document.getElementById('phaseFormModalBackdrop').style.display='none';
  editingPhaseId = null;
};
function selectPhaseColor(color = MS_COLOR_POOL[0]) {
  document.getElementById('phaseColor').value = MS_COLOR_POOL.includes(color) ? color : MS_COLOR_POOL[0];
  renderPhaseColorPalette();
}
function renderPhaseColorPalette() {
  const palette = document.getElementById('phaseColorPalette');
  if (!palette) return;
  const selected = document.getElementById('phaseColor')?.value || MS_COLOR_POOL[0];
  palette.innerHTML = MS_COLOR_POOL.map(c =>
    `<button type="button" class="color-swatch ${c===selected?'selected':''}" style="background:${c}" onclick="selectPhaseColor('${c}')"></button>`
  ).join('');
}
window.savePhase = function() {
  const name = document.getElementById('phaseName').value.trim();
  const color = MS_COLOR_POOL.includes(document.getElementById('phaseColor').value) ? document.getElementById('phaseColor').value : MS_COLOR_POOL[0];
  if (!name) { alert('Informe o nome da fase.'); return; }
  if (editingPhaseId) {
    const idx = phases.findIndex(p=>p.id===editingPhaseId);
    if (idx!==-1) phases[idx] = { ...phases[idx], name, color };
  } else {
    phases.push({ id: 'phase_'+Date.now(), name, color, order: phases.length });
  }
  saveToCentralData();
  closePhaseFormModal();
  renderPhasesList();
  if (currentView==='fases' || currentView==='fase') refreshMacroArea();
};
window.deletePhase = function(id) {
  if (!confirm('Remover esta fase? Milestones vinculados a ela ficam sem fase.')) return;
  phases = phases.filter(p=>p.id!==id);
  periods.forEach(p => { if (p.phaseId === id) p.phaseId = null; });
  saveToCentralData();
  renderPhasesList();
  if (currentView==='fases' || currentView==='fase') refreshMacroArea();
};

/* ─── MODAL: MILESTONES (período — entre Fase e Sprint) ──────────────────── */
window.openPeriodsModal = function() {
  renderPeriodsList();
  document.getElementById('periodsModal').style.display='';
  document.getElementById('periodsModalBackdrop').style.display='';
};
window.closePeriodsModal = function() {
  document.getElementById('periodsModal').style.display='none';
  document.getElementById('periodsModalBackdrop').style.display='none';
  closePeriodFormModal();
};
function renderPeriodsList() {
  const list = document.getElementById('periodsList');
  if (!list) return;
  if (!periods.length) { list.innerHTML = '<p class="modal-empty">Nenhum milestone cadastrado ainda.</p>'; return; }
  const phaseGroups = phases.length ? phases : [{ id: null, name: '(sem fase)' }];
  list.innerHTML = phaseGroups.map(fase => {
    const periodsOfFase = periods.filter(p => p.phaseId === fase.id);
    if (!periodsOfFase.length) return '';
    const rows = periodsOfFase.map(p => `
      <div class="ms-list-item" style="margin-left:18px">
        <span class="ms-list-dot" style="background:${esc(p.color||'var(--blue)')}"></span>
        <div class="ms-list-info">
          <span class="ms-list-name">${esc(p.name)}</span>
          <span class="ms-list-meta">${fmtBR(p.start)} → ${fmtBR(p.end)}</span>
        </div>
        <div class="ms-list-actions">
          <button class="btn" onclick="openPeriodFormModal('${escAttr(p.id)}')">✎ Editar</button>
          <button class="btn btn-danger" onclick="deletePeriod('${escAttr(p.id)}')">✕</button>
        </div>
      </div>`).join('');
    return `<div class="modal-cfg-section-title" style="margin-top:10px">📂 ${esc(fase.name)}</div>${rows}`;
  }).join('') || '<p class="modal-empty">Nenhum milestone cadastrado ainda.</p>';
}
let editingPeriodId = null;
function populatePeriodPhaseSelect(selectedId) {
  document.getElementById('periodPhase').innerHTML = phases.map(ph =>
    `<option value="${escAttr(ph.id)}" ${ph.id===selectedId?'selected':''}>${esc(ph.name)}</option>`
  ).join('') || '<option value="">(cadastre uma fase primeiro)</option>';
}
window.openPeriodFormModal = function(id, defaultPhaseId) {
  if (id) {
    const p = periods.find(x=>x.id===id); if (!p) return;
    editingPeriodId = id;
    document.getElementById('periodName').value = p.name;
    document.getElementById('periodStart').value = p.start||'';
    document.getElementById('periodEnd').value = p.end||'';
    selectPeriodColor(p.color);
    populatePeriodPhaseSelect(p.phaseId);
    document.getElementById('periodFormTitle').textContent = 'Editar Milestone';
  } else {
    editingPeriodId = null;
    document.getElementById('periodName').value = '';
    document.getElementById('periodStart').value = '';
    document.getElementById('periodEnd').value = '';
    selectPeriodColor();
    populatePeriodPhaseSelect(defaultPhaseId || phases[0]?.id || '');
    document.getElementById('periodFormTitle').textContent = 'Novo Milestone';
  }
  renderPeriodColorPalette();
  document.getElementById('periodFormModal').style.display='';
  document.getElementById('periodFormModalBackdrop').style.display='';
};
window.closePeriodFormModal = function() {
  document.getElementById('periodFormModal').style.display='none';
  document.getElementById('periodFormModalBackdrop').style.display='none';
  editingPeriodId = null;
};
function selectPeriodColor(color = MS_COLOR_POOL[0]) {
  document.getElementById('periodColor').value = MS_COLOR_POOL.includes(color) ? color : MS_COLOR_POOL[0];
  renderPeriodColorPalette();
}
function renderPeriodColorPalette() {
  const palette = document.getElementById('periodColorPalette');
  if (!palette) return;
  const selected = document.getElementById('periodColor')?.value || MS_COLOR_POOL[0];
  palette.innerHTML = MS_COLOR_POOL.map(c =>
    `<button type="button" class="color-swatch ${c===selected?'selected':''}" style="background:${c}" onclick="selectPeriodColor('${c}')"></button>`
  ).join('');
}
window.savePeriod = function() {
  const name  = document.getElementById('periodName').value.trim();
  const start = document.getElementById('periodStart').value || null;
  const end   = document.getElementById('periodEnd').value || null;
  const phaseId = document.getElementById('periodPhase').value || null;
  const color = MS_COLOR_POOL.includes(document.getElementById('periodColor').value) ? document.getElementById('periodColor').value : MS_COLOR_POOL[0];
  if (!name)    { alert('Informe o nome do milestone.'); return; }
  if (!phaseId) { alert('Selecione a fase.'); return; }
  if (editingPeriodId) {
    const idx = periods.findIndex(p=>p.id===editingPeriodId);
    if (idx!==-1) periods[idx] = { ...periods[idx], name, start, end, phaseId, color };
  } else {
    periods.push({ id: 'period_'+Date.now(), name, start, end, phaseId, color });
  }
  saveToCentralData();
  closePeriodFormModal();
  renderPeriodsList();
  if (currentView==='fases' || currentView==='fase') refreshMacroArea();
};
window.deletePeriod = function(id) {
  if (!confirm('Remover este milestone? Sprints vinculados a ele ficam sem milestone.')) return;
  periods = periods.filter(p=>p.id!==id);
  internalMilestones.forEach(m => { if (m.periodId === id) m.periodId = null; });
  saveMilestonesLocal();
  saveToCentralData();
  renderPeriodsList();
  if (currentView==='fases' || currentView==='fase') refreshMacroArea();
};

/* ─── MODAL: PROJETOS ARQUIVADOS (admin) ─────────────────────────────────── */
window.openArchivedProjectsModal = function() {
  if (userProfile?.role !== 'admin') return;
  renderArchivedProjectsList();
  document.getElementById('archivedProjectsModal').style.display='';
  document.getElementById('archivedProjectsModalBackdrop').style.display='';
};
window.closeArchivedProjectsModal = function() {
  document.getElementById('archivedProjectsModal').style.display='none';
  document.getElementById('archivedProjectsModalBackdrop').style.display='none';
};
function renderArchivedProjectsList() {
  const list = document.getElementById('archivedProjectsList');
  if (!list) return;
  const archived = projects.filter(p => p.archived);
  list.innerHTML = archived.length ? archived.map(p => `
    <div class="cfg-proj-item">
      <div class="cfg-proj-info"><span class="cfg-proj-name">${esc(p.name)}</span></div>
      <div class="cfg-proj-actions">
        <button class="btn" onclick="unarchiveProject('${p.id}')">↩ Desarquivar</button>
        <button class="btn btn-danger" onclick="deleteProject('${p.id}'); renderArchivedProjectsList();">✕ Excluir definitivamente</button>
      </div>
    </div>`).join('') : '<p class="modal-cfg-hint">Nenhum projeto arquivado.</p>';
}
window.archiveProject = function(id) {
  if (!confirm('Arquivar este projeto? Ele sai da lista principal, mas nada é apagado — pode ser desarquivado depois.')) return;
  const idx = projects.findIndex(p=>p.id===id); if (idx===-1) return;
  projects[idx] = { ...projects[idx], archived: true };
  if (activeProjectId === id) {
    const next = projects.find(p => !p.archived && p.id !== id);
    activeProjectId = next ? next.id : null;
    if (next) switchProject(next.id);
  }
  saveProjectsLocal();
  renderProjectList(); renderProjectSelector(); updateProjectBadge();
};
window.unarchiveProject = function(id) {
  const idx = projects.findIndex(p=>p.id===id); if (idx===-1) return;
  projects[idx] = { ...projects[idx], archived: false };
  saveProjectsLocal();
  renderArchivedProjectsList(); renderProjectList(); renderProjectSelector();
};

/* ─── KANBAN (board) ──────────────────────────────────────────────────────── */
function getProjectColumns() {
  const proj = getActiveProject();
  return (proj?.kanbanColumns?.length ? proj.kanbanColumns : DEFAULT_KANBAN_COLUMNS)
    .slice().sort((a,b) => (a.order||0) - (b.order||0));
}

function memberInitials(email) {
  if (!email) return '';
  const m = getActiveProject()?.members?.find(x => x.email === email);
  const name = m?.displayName || email;
  return name.charAt(0).toUpperCase();
}

function renderKanban() {
  const board = document.getElementById('kanbanBoard');
  if (!board) return;
  const cols = getProjectColumns();
  board.innerHTML = cols.map(col => {
    const tasks = allIssues
      .filter(t => (t.columnId || cols[0]?.id) === col.id)
      .sort((a,b) => (a.order||0) - (b.order||0));
    const cardsHTML = tasks.map(t => `
      <div class="kanban-card${t.id===_justDroppedTaskId?' just-dropped':''}" draggable="true" data-task-id="${escAttr(t.id)}"
           ondragstart="handleCardDragStart(event,'${escAttr(t.id)}')"
           ondragend="handleCardDragEnd(event)"
           onclick="openTaskFormModal('${escAttr(t.id)}')">
        <div class="kanban-card-top">
          <div class="kanban-card-title">${esc(t.title)}</div>
          ${t.assigneeEmail ? `<span class="kanban-card-avatar" title="${escAttr(t.assigneeEmail)}">${memberInitials(t.assigneeEmail)}</span>` : ''}
        </div>
        ${buildIssueLabelsHTML(t) ? `<div class="issue-meta-tags">${buildIssueLabelsHTML(t)}</div>` : ''}
        <div class="kanban-card-meta">
          <span class="iid">#${t.iid}</span>
          <span class="kanban-badge" style="background:${PRIORITY_COLORS[t.priority]||'var(--gray)'}20;color:${PRIORITY_COLORS[t.priority]||'var(--gray)'}">${esc(t.priority||'Média')}</span>
          <span class="kanban-badge" style="background:${IMPACT_COLORS[t.impact]||'var(--gray)'}20;color:${IMPACT_COLORS[t.impact]||'var(--gray)'}">Impacto ${esc(t.impact||'Médio')}</span>
          ${t.points ? `<span class="kanban-card-pts">${t.points} pt</span>` : ''}
          ${t.end ? `<span class="kanban-card-date">${fmtBR(t.end)}</span>` : ''}
          ${t.comments ? `<span class="kanban-card-comment" title="${escAttr(t.comments)}">💬</span>` : ''}
        </div>
        <div class="prog-track kanban-card-prog">
          <div class="prog-fill" style="width:${t.pct||0}%;background:${STATUS_COLORS[t.status]||'var(--gray)'}"></div>
        </div>
      </div>`).join('');
    return `
      <div class="kanban-column" data-column-id="${escAttr(col.id)}"
           ondragover="handleColumnDragOver(event)"
           ondragenter="handleColumnDragEnter(event)" ondragleave="handleColumnDragLeave(event)"
           ondrop="handleColumnDrop(event,'${escAttr(col.id)}')">
        <div class="kanban-column-head" style="border-color:${col.color||'var(--blue)'}">
          <span>${esc(col.name)}</span><span class="kanban-column-count">${tasks.length}</span>
        </div>
        <div class="kanban-column-body">${cardsHTML || '<p class="kanban-empty">Sem tasks</p>'}</div>
        <button class="btn kanban-add-btn" onclick="openTaskFormModal(null,'${escAttr(col.id)}')">＋ Nova task</button>
      </div>`;
  }).join('');
}

let _draggedTaskId = null;
let _justDroppedTaskId = null;
window.handleCardDragStart = function(e, taskId) {
  _draggedTaskId = taskId;
  e.dataTransfer.setData('text/plain', taskId);
  e.dataTransfer.effectAllowed = 'move';
  e.currentTarget.classList.add('dragging');
};
window.handleCardDragEnd = function(e) {
  e.currentTarget.classList.remove('dragging');
  document.querySelectorAll('.kanban-column.drag-over').forEach(c => c.classList.remove('drag-over'));
};
window.handleColumnDragOver = function(e) { e.preventDefault(); };
window.handleColumnDragEnter = function(e) { e.currentTarget.classList.add('drag-over'); };
window.handleColumnDragLeave = function(e) {
  if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('drag-over');
};
window.handleColumnDrop = function(e, columnId) {
  e.preventDefault();
  e.currentTarget.classList.remove('drag-over');
  const taskId = e.dataTransfer.getData('text/plain') || _draggedTaskId;
  if (!taskId) return;
  const tasksInCol = allIssues.filter(t => t.columnId === columnId);
  const order = tasksInCol.length ? Math.max(...tasksInCol.map(t=>t.order||0)) + 1 : 0;
  moveTask(taskId, columnId, order);
  _draggedTaskId = null;
  _justDroppedTaskId = taskId;
  setTimeout(() => { _justDroppedTaskId = null; }, 500);
};

/* ─── MODAL: TASK (criar/editar) ─────────────────────────────────────────── */
let _editingTaskId = null;
let _selectedTaskTagIds = new Set();
function populateTaskSelects(cols) {
  document.getElementById('taskColumn').innerHTML = cols.map(c => `<option value="${escAttr(c.id)}">${esc(c.name)}</option>`).join('');
  document.getElementById('taskMilestone').innerHTML = '<option value="">(nenhuma)</option>' +
    internalMilestones.map(m => `<option value="${escAttr(m.id)}">${esc(m.name)}</option>`).join('');
  document.getElementById('taskPriority').innerHTML = PRIORITY_LEVELS.map(p => `<option value="${p}">${p}</option>`).join('');
  document.getElementById('taskImpact').innerHTML = IMPACT_LEVELS.map(i => `<option value="${i}">${i}</option>`).join('');
  document.getElementById('taskPoints').innerHTML = FIBONACCI_WEIGHTS.map(w => `<option value="${w}">${w}</option>`).join('');
  const members = getActiveProject()?.members || [];
  document.getElementById('taskAssignee').innerHTML = '<option value="">(ninguém)</option>' +
    members.map(m => `<option value="${escAttr(m.email)}">${esc(m.displayName||m.email)}</option>`).join('');
}
function renderTaskTagPicker() {
  const picker = document.getElementById('taskTagPicker');
  if (!picker) return;
  const tags = getActiveProject()?.tags || [];
  picker.innerHTML = tags.length ? tags.map(t => `
    <label class="tag-pick-chip ${_selectedTaskTagIds.has(t.id)?'checked':''}" style="--chip-color:${esc(t.color||'var(--blue)')}">
      <input type="checkbox" value="${escAttr(t.id)}" ${_selectedTaskTagIds.has(t.id)?'checked':''} onchange="toggleTaskTag('${escAttr(t.id)}',this)">
      ${esc(t.name)}
    </label>`).join('') : '<p class="picker-empty">Nenhuma tag cadastrada — veja "🏷 Tags" em Configurações.</p>';
  updateTaskTagDropdownLabel(tags);
}
function updateTaskTagDropdownLabel(tags) {
  const label = document.getElementById('taskTagDropdownLabel');
  if (!label) return;
  const selected = tags.filter(t => _selectedTaskTagIds.has(t.id));
  label.textContent = selected.length ? selected.map(t => t.name).join(', ') : 'Selecionar tags…';
}
window.toggleTaskTag = function(tagId, checkbox) {
  if (checkbox.checked) _selectedTaskTagIds.add(tagId); else _selectedTaskTagIds.delete(tagId);
  checkbox.closest('.tag-pick-chip')?.classList.toggle('checked', checkbox.checked);
  updateTaskTagDropdownLabel(getActiveProject()?.tags || []);
};
window.toggleTaskTagDropdown = function(e) {
  if (e) e.stopPropagation();
  document.getElementById('taskTagPicker')?.classList.toggle('open');
};
// Fecha o dropdown de tags ao clicar fora
document.addEventListener('click', (e) => {
  const wrap  = document.getElementById('taskTagDropdown');
  const panel = document.getElementById('taskTagPicker');
  if (panel && wrap && !wrap.contains(e.target)) panel.classList.remove('open');
});
window.openTaskFormModal = function(taskId, defaultColumnId) {
  _editingTaskId = taskId || null;
  const cols = getProjectColumns();
  populateTaskSelects(cols);

  if (taskId) {
    const t = allIssues.find(x => x.id === taskId); if (!t) return;
    document.getElementById('taskFormTitle').textContent = 'Editar Task';
    document.getElementById('taskTitle').value = t.title || '';
    document.getElementById('taskDescription').value = t.description || '';
    document.getElementById('taskComments').value = t.comments || '';
    document.getElementById('taskStart').value = t.start || '';
    document.getElementById('taskEnd').value = t.end || '';
    document.getElementById('taskPoints').value = t.points || FIBONACCI_WEIGHTS[0];
    document.getElementById('taskPriority').value = t.priority || 'Média';
    document.getElementById('taskImpact').value = t.impact || 'Médio';
    document.getElementById('taskAssignee').value = t.assigneeEmail || '';
    document.getElementById('taskColumn').value = t.columnId || cols[0]?.id || '';
    document.getElementById('taskMilestone').value = t.internalMilestoneId || '';
    _selectedTaskTagIds = new Set(Array.isArray(t.labels) ? t.labels : []);
    document.getElementById('btnDeleteTask').style.display = '';
  } else {
    document.getElementById('taskFormTitle').textContent = 'Nova Task';
    // Pré-preenche o título com o sequencial (#iid) já reservado pra essa
    // task, pra não precisar ir conferir qual é o próximo número.
    document.getElementById('taskTitle').value = `#${nextTaskSeq()} - `;
    document.getElementById('taskDescription').value = '';
    document.getElementById('taskComments').value = '';
    document.getElementById('taskStart').value = '';
    document.getElementById('taskEnd').value = '';
    document.getElementById('taskPoints').value = FIBONACCI_WEIGHTS[0];
    document.getElementById('taskPriority').value = 'Média';
    document.getElementById('taskImpact').value = 'Médio';
    document.getElementById('taskAssignee').value = '';
    document.getElementById('taskColumn').value = defaultColumnId || cols[0]?.id || '';
    document.getElementById('taskMilestone').value = '';
    _selectedTaskTagIds = new Set();
    document.getElementById('btnDeleteTask').style.display = 'none';
  }
  renderTaskTagPicker();
  document.getElementById('taskTagPicker')?.classList.remove('open');
  document.getElementById('taskFormModal').style.display = '';
  document.getElementById('taskFormModalBackdrop').style.display = '';
  if (!taskId) {
    const titleEl = document.getElementById('taskTitle');
    titleEl.focus();
    titleEl.setSelectionRange(titleEl.value.length, titleEl.value.length);
  }
};
window.closeTaskFormModal = function() {
  document.getElementById('taskFormModal').style.display = 'none';
  document.getElementById('taskFormModalBackdrop').style.display = 'none';
  document.getElementById('taskTagPicker')?.classList.remove('open');
  _editingTaskId = null;
};
window.saveTask = async function() {
  const title = document.getElementById('taskTitle').value.trim();
  if (!title) { alert('Informe o título da task.'); return; }
  const columnId = document.getElementById('taskColumn').value;
  const data = {
    title,
    description: document.getElementById('taskDescription').value.trim(),
    comments: document.getElementById('taskComments').value.trim(),
    start: document.getElementById('taskStart').value || null,
    end: document.getElementById('taskEnd').value || null,
    points: Number(document.getElementById('taskPoints').value) || FIBONACCI_WEIGHTS[0],
    priority: document.getElementById('taskPriority').value,
    impact: document.getElementById('taskImpact').value,
    assigneeEmail: document.getElementById('taskAssignee').value || null,
    labels: [..._selectedTaskTagIds],
    columnId,
    internalMilestoneId: document.getElementById('taskMilestone').value || null,
  };
  const col = getProjectColumns().find(c => c.id === columnId);
  if (_editingTaskId) {
    const patch = { ...data };
    if (col?.isDoneColumn) { patch.status = 'Concluída'; patch.pct = 100; patch.completedAt = firebase.firestore.FieldValue.serverTimestamp(); patch.state = 'closed'; }
    else {
      const existing = allIssues.find(t => t.id === _editingTaskId);
      if (existing?.status === 'Concluída') { patch.status = 'Andamento'; patch.pct = 90; }
      patch.completedAt = null; patch.state = 'opened';
    }
    await updateTask(_editingTaskId, patch);
  } else {
    await createTask({ ...data, status: col?.isDoneColumn ? 'Concluída' : 'Andamento', pct: col?.isDoneColumn ? 100 : 0 });
  }
  closeTaskFormModal();
};
window.deleteTaskFromForm = async function() {
  if (!_editingTaskId) return;
  if (!confirm('Remover esta task definitivamente?')) return;
  await deleteTask(_editingTaskId);
  closeTaskFormModal();
};

/* ─── BURN-UP ─────────────────────────────────────────────────────────────── */
let burnupChartInstance = null;

function tsToDate(ts) {
  if (!ts) return null;
  if (ts.toDate) return ts.toDate();
  if (typeof ts === 'string') return new Date(ts);
  return null;
}

function computeBurnupSeries(tasks, from, to) {
  const t0 = parseD(from), t1 = parseD(to);
  const span = Math.max(1, Math.round((t1-t0)/86400000));
  let dayStep = 1;
  if (span>365) dayStep=30; else if (span>120) dayStep=14; else if (span>45) dayStep=7; else if (span>20) dayStep=2;
  const points = [];
  for (let i=0; i<=span; i+=dayStep) {
    const d = new Date(t0); d.setDate(t0.getDate()+i);
    const dEnd = new Date(d); dEnd.setHours(23,59,59,999);
    let scope = 0, done = 0;
    tasks.forEach(t => {
      const created = tsToDate(t.createdAt);
      const completed = tsToDate(t.completedAt);
      const pts = Number(t.points)||0;
      if (created && created <= dEnd) scope += pts;
      if (completed && completed <= dEnd) done += pts;
    });
    points.push({ date: d, scope, done });
  }
  return points;
}

/* ─── Identificação de Milestones no burn-up (layer colorida + hover) ───── */
function hexToRgba(hex, alpha) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(46,111,204,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n>>16)&255},${(n>>8)&255},${n&255},${alpha})`;
}
function pixelForIdx(chartArea, idx, maxIdx) {
  if (!maxIdx || maxIdx <= 0) return chartArea.left;
  return chartArea.left + (idx / maxIdx) * (chartArea.right - chartArea.left);
}
const MS_BAND_RIBBON_H = 22; // altura (px) da faixa sólida no topo do chart — grande o bastante pro nome do Milestone caber como texto
/* Preto ou branco conforme o brilho da cor de fundo (luminância relativa),
   pra garantir contraste do nome do Milestone escrito dentro da faixa. */
function readableTextColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const r = (n>>16)&255, g = (n>>8)&255, b = n&255;
  const luminance = (0.299*r + 0.587*g + 0.114*b) / 255;
  return luminance > 0.6 ? '#1a1a1a' : '#ffffff';
}
const milestoneBandsPlugin = {
  id: 'milestoneBands',
  beforeDraw(chart) {
    const cfg = chart.options.plugins?.milestoneBands;
    if (!cfg?.bands?.length) return;
    const { chartArea, ctx } = chart;
    ctx.save();
    cfg.bands.forEach(b => {
      const x0 = pixelForIdx(chartArea, b.idxStart, cfg.maxIdx);
      const x1 = pixelForIdx(chartArea, b.idxEnd, cfg.maxIdx);
      ctx.fillStyle = hexToRgba(b.period.color, 0.16);
      ctx.fillRect(x0, chartArea.top, Math.max(1, x1 - x0), chartArea.bottom - chartArea.top);
    });
    ctx.restore();
  },
  afterDraw(chart) {
    const cfg = chart.options.plugins?.milestoneBands;
    if (!cfg?.bands?.length) return;
    const { chartArea, ctx } = chart;
    // A faixa fica no topo absoluto do canvas (y=0), não colada em
    // chartArea.top: o espaço reservado por layout.padding.top fica ACIMA
    // da legenda do Chart.js (que por sua vez fica colada em chartArea.top
    // sem nenhum respiro) — desenhar relativo a chartArea.top fazia a faixa
    // cair em cima do texto da legenda.
    const ribbonTop = 0;
    ctx.save();
    cfg.bands.forEach(b => {
      const x0 = pixelForIdx(chartArea, b.idxStart, cfg.maxIdx);
      const x1 = pixelForIdx(chartArea, b.idxEnd, cfg.maxIdx);
      const w = Math.max(1, x1 - x0);
      ctx.fillStyle = b.period.color || '#2e6fcc';
      ctx.fillRect(x0, ribbonTop, w, MS_BAND_RIBBON_H);
      // Nome da Fase escrito direto na faixa — precisa aparecer também
      // numa imagem estática exportada (PNG/relatório/OPR), onde não tem
      // hover pra mostrar o tooltip.
      const label = b.faseName || '';
      if (label && w > 24) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, ribbonTop, w, MS_BAND_RIBBON_H);
        ctx.clip();
        ctx.font = 'bold 12px Arial, sans-serif';
        ctx.fillStyle = readableTextColor(b.period.color);
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x0 + 6, ribbonTop + MS_BAND_RIBBON_H/2 + 1);
        ctx.restore();
      }
    });
    ctx.restore();
  },
};
function hideBurnupMsTooltip() {
  const el = document.getElementById('burnupMsTooltip');
  if (el) el.style.display = 'none';
}
function showBurnupMsTooltip(period, faseName, x, y) {
  const el = document.getElementById('burnupMsTooltip');
  const wrap = document.getElementById('burnupCanvas')?.parentElement;
  if (!el || !wrap) return;
  const tasks = getTasksForPeriod(period)
    .slice().sort((a,b) => (Number(b.points)||0) - (Number(a.points)||0))
    .slice(0, 5);
  const taskRows = tasks.length
    ? tasks.map(t => `<div class="burnup-ms-tooltip-task">
         <span class="burnup-ms-tooltip-task-title">#${t.iid} ${esc(t.title)}</span>
         <span class="burnup-ms-tooltip-task-pts">${t.points||0} pt</span>
       </div>`).join('')
    : '<p class="burnup-ms-tooltip-empty">Nenhuma task vinculada ainda.</p>';
  el.innerHTML = `
    <div class="burnup-ms-tooltip-title">
      <span class="burnup-ms-tooltip-dot" style="background:${esc(period.color||'var(--blue)')}"></span>
      ${esc(faseName || period.name)}
    </div>
    <div class="burnup-ms-tooltip-dates">${fmtBR(period.start)} → ${fmtBR(period.end)}</div>
    ${taskRows}`;
  const wrapRect = wrap.getBoundingClientRect();
  let left = x - wrapRect.left + 10;
  let top  = y - wrapRect.top + 10;
  el.style.display = '';
  // Evita vazar pra fora do container à direita/embaixo
  if (left + el.offsetWidth > wrapRect.width)  left = x - wrapRect.left - el.offsetWidth - 10;
  if (top + el.offsetHeight > wrapRect.height) top  = y - wrapRect.top - el.offsetHeight - 10;
  el.style.left = Math.max(0, left) + 'px';
  el.style.top  = Math.max(0, top) + 'px';
}

/* Navegação por arraste: arrastar o mouse sobre o canvas desloca a janela
   de datas visível em dias (sem depender de plugin externo de pan/zoom —
   o Chart.js sozinho já cobre o que precisamos). */
let _burnupPanState = null;
function setupBurnupPan() {
  const canvas = document.getElementById('burnupCanvas');
  if (!canvas || canvas.dataset.panBound) return;
  canvas.dataset.panBound = '1';
  canvas.style.cursor = 'grab';
  canvas.addEventListener('mousemove', e => {
    if (_burnupPanState || !burnupChartInstance) { hideBurnupMsTooltip(); return; }
    const cfg = burnupChartInstance.options.plugins?.milestoneBands;
    const { chartArea } = burnupChartInstance;
    if (!cfg?.bands?.length || !chartArea) { hideBurnupMsTooltip(); return; }
    const rect = canvas.getBoundingClientRect();
    // chartArea já está em unidades de pixel CSS (Chart.js escala o ctx
    // internamente pelo devicePixelRatio) — mesma unidade de getBoundingClientRect.
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    if (my < 0 || my > MS_BAND_RIBBON_H) { hideBurnupMsTooltip(); return; }
    const idx = cfg.maxIdx > 0 ? ((mx - chartArea.left) / (chartArea.right - chartArea.left)) * cfg.maxIdx : 0;
    const band = cfg.bands.find(b => idx >= b.idxStart - 0.001 && idx <= b.idxEnd + 0.001);
    if (!band) { hideBurnupMsTooltip(); return; }
    showBurnupMsTooltip(band.period, band.faseName, e.clientX, e.clientY);
  });
  canvas.addEventListener('mouseleave', hideBurnupMsTooltip);
  canvas.addEventListener('mousedown', e => {
    const fromEl = document.getElementById('burnupFrom'), toEl = document.getElementById('burnupTo');
    const from = parseD(fromEl.value), to = parseD(toEl.value);
    const spanDays = Math.max(1, Math.round((to - from) / 86400000));
    _burnupPanState = { startX: e.clientX, from, to, spanDays, width: canvas.getBoundingClientRect().width || 1 };
    canvas.style.cursor = 'grabbing';
  });
  window.addEventListener('mousemove', e => {
    if (!_burnupPanState) return;
    const dx = e.clientX - _burnupPanState.startX;
    const pxPerDay = _burnupPanState.width / _burnupPanState.spanDays;
    const shiftDays = -Math.round(dx / pxPerDay);
    const newFrom = new Date(_burnupPanState.from); newFrom.setDate(newFrom.getDate()+shiftDays);
    const newTo = new Date(_burnupPanState.to); newTo.setDate(newTo.getDate()+shiftDays);
    document.getElementById('burnupFrom').value = fmt(newFrom);
    document.getElementById('burnupTo').value = fmt(newTo);
    renderBurnup();
  });
  window.addEventListener('mouseup', () => {
    if (_burnupPanState) canvas.style.cursor = 'grab';
    _burnupPanState = null;
  });
}

/* ─── COMPARAÇÃO COM OUTRO PROJETO (2 linhas extras sobrepostas no burn-up) ─── */
let compareProjectId = null;
let compareIssues = [];
function renderBurnupCompareSelect() {
  const sel = document.getElementById('burnupCompareSelect');
  if (!sel) return;
  const others = projects.filter(p => p.id !== activeProjectId && !p.archived);
  sel.innerHTML = '<option value="">— Comparar com —</option>' +
    others.map(p => `<option value="${escAttr(p.id)}" ${p.id===compareProjectId?'selected':''}>${esc(p.name)}</option>`).join('');
  if (compareProjectId && !others.find(p => p.id === compareProjectId)) {
    compareProjectId = null; compareIssues = []; sel.value = '';
  }
}
async function fetchProjectIssues(projId) {
  if (!db || !projId) return [];
  try {
    const snap = await db.collection('gantt').doc(`project_${projId}`).collection('tasks').get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch(e) {
    console.error('Erro ao buscar tasks do projeto de comparação:', e);
    return [];
  }
}
window.onBurnupCompareChange = async function() {
  const sel = document.getElementById('burnupCompareSelect');
  compareProjectId = sel?.value || null;
  compareIssues = compareProjectId ? await fetchProjectIssues(compareProjectId) : [];
  renderBurnup();
};

function renderBurnup() {
  const canvas = document.getElementById('burnupCanvas');
  if (!canvas || typeof Chart === 'undefined') return;
  setupBurnupPan();
  const fromEl = document.getElementById('burnupFrom'), toEl = document.getElementById('burnupTo');
  // Padrão: últimos 3 meses (não o período da milestone atual, nem o histórico
  // inteiro) — pedido explícito do usuário.
  if (fromEl && !fromEl.value) {
    const from3m = new Date(TODAY); from3m.setMonth(from3m.getMonth() - 3);
    fromEl.value = fmt(from3m);
  }
  if (toEl && !toEl.value) toEl.value = fmt(TODAY);
  const from = fromEl?.value || fmt(TODAY);
  const to   = toEl?.value   || fmt(TODAY);
  const series = computeBurnupSeries(allIssues, from, to);
  const labels = series.map(p => p.date.toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit'}));
  const scopeData = series.map(p => p.scope);
  const doneData  = series.map(p => p.done);
  // Projeto de comparação (opcional) — mesmas datas, série calculada à
  // parte sobre as tasks do outro projeto, 2 linhas extras no mesmo chart.
  const compareName = compareProjectId ? (projects.find(p => p.id === compareProjectId)?.name || 'Outro projeto') : null;
  const compareSeries = compareProjectId ? computeBurnupSeries(compareIssues, from, to) : null;
  const compareScopeData = compareSeries ? compareSeries.map(p => p.scope) : null;
  const compareDoneData  = compareSeries ? compareSeries.map(p => p.done) : null;

  // Bandas de Milestone (layer colorida + ribbon de hover) — item pedido
  // explicitamente pelo usuário: identificar visualmente qual Milestone
  // cobre cada trecho do burn-up.
  const maxIdx = series.length - 1;
  const seriesT0 = series[0]?.date || parseD(from);
  const dayStepMs = (series.length > 1 ? (series[1].date - series[0].date) : 86400000) || 86400000;
  const rangeT1 = parseD(to);
  const milestoneBands = maxIdx > 0 ? periods
    .filter(p => p.start && p.end && parseD(p.end) >= seriesT0 && parseD(p.start) <= rangeT1)
    .map(p => {
      const clampStart = Math.max(parseD(p.start), seriesT0);
      const clampEnd   = Math.min(parseD(p.end), rangeT1);
      const idxStart = Math.max(0, (clampStart - seriesT0) / dayStepMs);
      const idxEnd   = Math.min(maxIdx, (clampEnd - seriesT0) / dayStepMs);
      // O nome exibido na faixa é o da Fase, não o do Milestone — o
      // Milestone é só um contêiner estrutural (ex.: "Execução") sem
      // significado nenhum pra quem olha o gráfico; a Fase é o que é real.
      const faseName = phases.find(ph => ph.id === p.phaseId)?.name || p.name;
      return { period: p, faseName, idxStart, idxEnd };
    })
    .filter(b => b.idxEnd >= b.idxStart) : [];

  const cs = getComputedStyle(document.documentElement);
  const blue = cs.getPropertyValue('--blue').trim() || '#2e6fcc';
  const green = cs.getPropertyValue('--green').trim() || '#3a7d1e';
  const amber = cs.getPropertyValue('--amber').trim() || '#d68a00';
  const red = cs.getPropertyValue('--red').trim() || '#cc3333';
  const textColor = cs.getPropertyValue('--text').trim() || '#1c1b18';

  const gridColor = cs.getPropertyValue('--border2').trim() || 'rgba(128,128,128,0.2)';
  const axisFont = { size: 13, weight: 'bold' };
  const projName = getActiveProject()?.name || 'Projeto';
  const datasets = [
    { label: `Escopo — ${projName} (pts)`, data: scopeData, borderColor: blue, backgroundColor: blue, borderWidth: 2.5, tension: 0.15, pointRadius: 2, pointHoverRadius: 6 },
    { label: `Concluído — ${projName} (pts)`, data: doneData, borderColor: green, backgroundColor: green, borderWidth: 2.5, tension: 0.15, pointRadius: 2, pointHoverRadius: 6 },
  ];
  if (compareSeries) {
    datasets.push(
      { label: `Escopo — ${compareName} (pts)`, data: compareScopeData, borderColor: amber, backgroundColor: amber, borderWidth: 2.5, borderDash: [6,4], tension: 0.15, pointRadius: 2, pointHoverRadius: 6 },
      { label: `Concluído — ${compareName} (pts)`, data: compareDoneData, borderColor: red, backgroundColor: red, borderWidth: 2.5, borderDash: [6,4], tension: 0.15, pointRadius: 2, pointHoverRadius: 6 },
    );
  }
  if (burnupChartInstance) burnupChartInstance.destroy();
  hideBurnupMsTooltip();
  burnupChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'line',
    plugins: [milestoneBandsPlugin],
    data: { labels, datasets },
    options: {
      responsive: true, maintainAspectRatio: false,
      layout: { padding: { top: MS_BAND_RIBBON_H } },
      color: textColor,
      scales: {
        x: { grid: { display: true, color: gridColor }, ticks: { color: textColor, font: axisFont } },
        y: { beginAtZero: true, grid: { display: true, color: gridColor }, ticks: { color: textColor, font: axisFont } },
      },
      plugins: {
        milestoneBands: { bands: milestoneBands, maxIdx },
        legend: { position: 'bottom', align: 'start', labels: { color: textColor, font: { size: 14, weight: 'bold' } } },
        tooltip: {
          titleFont: { size: 13, weight: 'bold' },
          bodyFont: { size: 13, weight: 'bold' },
          callbacks: {
            title: (items) => {
              const i = items[0]?.dataIndex; if (i==null) return '';
              return series[i].date.toLocaleDateString('pt-BR', { day:'2-digit', month:'long', year:'numeric' });
            },
            afterBody: (items) => {
              const i = items[0]?.dataIndex; if (i==null) return '';
              const remaining = series[i].scope - series[i].done;
              return `Restante: ${remaining} pt(s)`;
            },
          },
        },
      },
      onClick: (evt, _active, chart) => {
        const points = chart.getElementsAtEventForMode(evt, 'index', { intersect:false }, true);
        if (!points.length) return;
        showBurnupDayDetail(series[points[0].index].date);
      },
    },
  });
  const countEl = document.getElementById('burnupCount');
  if (countEl) {
    const totalScope = series.length ? series[series.length-1].scope : 0;
    const totalDone  = series.length ? series[series.length-1].done : 0;
    countEl.textContent = `${totalDone}/${totalScope} pts concluídos`;
  }
}
/* Todas as tasks de uma Fase — soma das tasks de todos os Milestones/Sprints
   vinculados a ela. Mesmo padrão de getTasksForPeriod, um nível acima. */
function getTasksForFase(fase) {
  const periodIds = new Set(periods.filter(p => p.phaseId === fase.id).map(p => p.id));
  const sprintIds = new Set(internalMilestones.filter(m => periodIds.has(m.periodId)).map(m => m.id));
  return allIssues.filter(t => sprintIds.has(t.internalMilestoneId));
}
function getFaseStats(fase) {
  const tasks = getTasksForFase(fase);
  const pct = tasks.length ? Math.round(tasks.reduce((s,t) => s+(t.pct||0), 0) / tasks.length) : 0;
  const done = tasks.filter(t => t.status === 'Concluída').length;
  return { pct, total: tasks.length, done };
}

/* ─── EXPORTAÇÃO (gráfico isolado em PNG, e relatório completo pra impressão/PDF) ─── */
/* O canvas do Chart.js não tem fundo próprio (fica transparente, seguindo o
   tema escuro da página) — desenha sobre um canvas novo com a cor de fundo
   do tema antes de exportar, senão a imagem some no fundo branco de quem
   for colar num doc/Slack. */
function burnupCanvasWithBg() {
  const canvas = document.getElementById('burnupCanvas');
  if (!canvas || !burnupChartInstance) return null;
  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue('--bg2').trim() || '#ffffff';
  const out = document.createElement('canvas');
  out.width = canvas.width; out.height = canvas.height;
  const ctx = out.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, 0, 0);
  return out;
}
function slugify(s) {
  return String(s||'projeto').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'')
    .replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'') || 'projeto';
}
window.exportBurnupChartImage = function() {
  const out = burnupCanvasWithBg();
  if (!out) { alert('Nenhum gráfico pra exportar ainda.'); return; }
  const link = document.createElement('a');
  link.download = `burnup-${slugify(getActiveProject()?.name)}-${fmt(TODAY)}.png`;
  link.href = out.toDataURL('image/png');
  link.click();
};
window.exportAcompanhamentoReport = function() {
  const out = burnupCanvasWithBg();
  if (!out) { alert('Nenhum gráfico pra exportar ainda.'); return; }
  const proj = getActiveProject();
  const fromEl = document.getElementById('burnupFrom'), toEl = document.getElementById('burnupTo');
  const from = fromEl?.value || '', to = toEl?.value || '';
  const completed = allIssues
    .filter(t => t.status === 'Concluída' && t.completedAt)
    .map(t => ({ task: t, date: tsToDate(t.completedAt) }))
    .filter(t => t.date && (!from || fmt(t.date) >= from) && (!to || fmt(t.date) <= to))
    .sort((a,b) => (Number(b.task.points)||0) - (Number(a.task.points)||0) || b.date - a.date)
    .slice(0, 30);
  const rows = completed.map(({task, date}) => {
    const sprint = internalMilestones.find(m => m.id === task.internalMilestoneId);
    return `<tr><td>#${task.iid}</td><td>${esc(task.title)}</td><td>${esc(sprint?.name || '—')}</td>` +
      `<td style="text-align:center">${task.points||0}</td><td>${date.toLocaleDateString('pt-BR')}</td></tr>`;
  }).join('') || '<tr><td colspan="5" style="text-align:center;color:#888">Nenhuma demanda concluída no período selecionado.</td></tr>';
  const periodLabel = from && to ? `${fmtBR(from)} — ${fmtBR(to)}` : '';
  const win = window.open('', '_blank');
  if (!win) { alert('O navegador bloqueou a janela do relatório — libere pop-ups pra esse site.'); return; }
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Relatório — ${esc(proj?.name||'')}</title>
<style>
  body{font-family:Arial,Helvetica,sans-serif;color:#222;margin:32px}
  h1{font-size:20px;margin-bottom:0}
  .sub{color:#666;font-size:13px;margin-top:4px}
  .summary{display:flex;gap:10px;margin:18px 0;flex-wrap:wrap}
  .sum-card{border:1px solid #ddd;border-radius:6px;padding:8px 14px;font-size:12px;background:#fafafa}
  .sum-card .val{font-size:16px;font-weight:700;display:block}
  img.chart{width:100%;max-width:960px;border:1px solid #ddd;border-radius:6px;margin:12px 0}
  table{width:100%;border-collapse:collapse;font-size:12px;margin-top:8px}
  th,td{border-bottom:1px solid #e3e3e3;padding:6px 8px;text-align:left}
  th{background:#f3f3f1}
  h2{font-size:15px;margin-top:28px}
  @media print { body{margin:12mm} }
</style></head><body>
<h1>${esc(proj?.name || 'Projeto')} — Relatório de Acompanhamento</h1>
<p class="sub">Gerado em ${new Date().toLocaleString('pt-BR')}${periodLabel ? ' · período do burn-up: '+esc(periodLabel) : ''}</p>
<div class="summary">${document.getElementById('summary')?.innerHTML || ''}</div>
<img class="chart" src="${out.toDataURL('image/png')}" />
<h2>Principais demandas concluídas no período</h2>
<table><thead><tr><th>#</th><th>Demanda</th><th>Sprint</th><th>Pts</th><th>Conclusão</th></tr></thead>
<tbody>${rows}</tbody></table>
</body></html>`);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 300);
};

/* Slide único (OPR — "One Page Report") em .pptx de verdade, gerado 100% no
   navegador via PptxGenJS (sem backend, mesmo padrão do Chart.js como
   dependência externa carregada por CDN) — abre/edita no PowerPoint ou
   Google Slides normalmente. */
window.exportOprSlide = async function() {
  if (typeof PptxGenJS === 'undefined') { alert('Biblioteca de exportação (PptxGenJS) não carregou — verifique sua conexão e tente de novo.'); return; }
  const chartCanvas = burnupCanvasWithBg();
  if (!chartCanvas) { alert('Nenhum gráfico pra exportar ainda.'); return; }
  const proj = getActiveProject();
  if (!proj) { alert('Nenhum projeto ativo.'); return; }

  const fromEl = document.getElementById('burnupFrom'), toEl = document.getElementById('burnupTo');
  const from = fromEl?.value || '', to = toEl?.value || '';

  const totalPct = allIssues.length ? Math.round(allIssues.reduce((s,t) => s+(t.pct||0), 0) / allIssues.length) : 0;
  const counts = {};
  allIssues.forEach(t => { counts[t.status] = (counts[t.status]||0)+1; });

  const completed = allIssues
    .filter(t => t.status === 'Concluída' && t.completedAt)
    .map(t => ({ task: t, date: tsToDate(t.completedAt) }))
    .filter(t => t.date && (!from || fmt(t.date) >= from) && (!to || fmt(t.date) <= to))
    .sort((a,b) => (Number(b.task.points)||0) - (Number(a.task.points)||0) || b.date - a.date)
    .slice(0, 6);

  const pptx = new PptxGenJS();
  const slide = pptx.addSlide();
  const NAVY = '1B2A4A', BLUE = '2E6FCC', GREEN = '2F9E44', GRAY = '6B7280', LIGHT = 'E5E7EB';
  // Slide 16:9 (10 x 5.63in) — orçamento de altura apertado de propósito:
  // cabeçalho/KPIs/Fases/gráfico ficam compactos pra sobrar espaço garantido
  // pra tabela de demandas, que é o elemento de altura mais imprevisível
  // (varia com o nº de linhas e se o texto quebra).
  const truncate = (s, n) => (s && s.length > n) ? s.slice(0, n-1) + '…' : (s || '');
  const sprintCode = (ms) => ms?.name ? ms.name.split(' · ')[0] : '—';

  slide.addText(proj.name, { x:0.35, y:0.15, w:6.3, h:0.32, fontSize:18, bold:true, color:NAVY });
  slide.addText(
    proj.estimatedDelivery ? `Entrega estimada: ${fmtBR(proj.estimatedDelivery)}` : 'Entrega estimada: a definir',
    { x:7.0, y:0.18, w:2.65, h:0.3, fontSize:11, bold:true, color:NAVY, align:'right' }
  );
  slide.addText(`One Page Report · Gerado em ${new Date().toLocaleString('pt-BR')}`, { x:0.35, y:0.5, w:6.3, h:0.18, fontSize:8, color:GRAY });

  const kpis = [
    { label:'% concluído (médio)', value:`${totalPct}%`, color:BLUE },
    { label:'Em andamento', value:String(counts['Andamento']||0), color:BLUE },
    { label:'Concluídas', value:String(counts['Concluída']||0), color:GREEN },
    { label:'Aguardando', value:String(counts['Aguardando']||0), color:GRAY },
  ];
  const kpiW=2.3, kpiGap=0.1, kpiX0=0.35, kpiY=0.76;
  kpis.forEach((k,i) => {
    const x = kpiX0 + i*(kpiW+kpiGap);
    slide.addShape(pptx.ShapeType.roundRect, { x, y:kpiY, w:kpiW, h:0.46, rectRadius:0.05, fill:{color:'F5F6F8'}, line:{color:LIGHT, width:0.75} });
    slide.addText(k.value, { x, y:kpiY+0.02, w:kpiW, h:0.26, fontSize:14, bold:true, color:k.color, align:'center' });
    slide.addText(k.label, { x, y:kpiY+0.28, w:kpiW, h:0.16, fontSize:7, color:GRAY, align:'center' });
  });

  const faseX=0.35, faseY=1.3, faseW=3.0;
  slide.addText('FASES', { x:faseX, y:faseY, w:faseW, h:0.18, fontSize:9, bold:true, color:GRAY });
  let fy = faseY + 0.24;
  [...phases].sort((a,b) => (a.order||0)-(b.order||0)).forEach(fase => {
    const stats = getFaseStats(fase);
    const barColor = (fase.color || '#'+BLUE).replace('#','');
    slide.addText(fase.name, { x:faseX, y:fy, w:faseW, h:0.2, fontSize:9, bold:true, color:NAVY, valign:'top', wrap:false, fit:'shrink' });
    slide.addShape(pptx.ShapeType.roundRect, { x:faseX, y:fy+0.22, w:faseW, h:0.1, rectRadius:0.02, fill:{color:LIGHT}, line:{type:'none'} });
    slide.addShape(pptx.ShapeType.roundRect, { x:faseX, y:fy+0.22, w:Math.max(0.05, faseW*Math.min(100,stats.pct)/100), h:0.1, rectRadius:0.02, fill:{color:barColor}, line:{type:'none'} });
    slide.addText(`${stats.pct}% · ${stats.done}/${stats.total} task(s)`, { x:faseX, y:fy+0.34, w:faseW, h:0.16, fontSize:7, color:GRAY });
    fy += 0.54;
  });

  slide.addImage({ data: chartCanvas.toDataURL('image/png'), x:3.6, y:faseY, w:6.05, h:1.7 });

  const tableY = 3.12;
  slide.addText('PRINCIPAIS DEMANDAS CONCLUÍDAS', { x:0.35, y:tableY, w:6, h:0.18, fontSize:9, bold:true, color:GRAY });
  const CELL_OPTS = { fontSize:8, margin:[0.02,0.04,0.02,0.04], valign:'middle' };
  const headRow = [
    { text:'Demanda', options:{ ...CELL_OPTS, bold:true, fill:{color:'F5F6F8'} } },
    { text:'Sprint', options:{ ...CELL_OPTS, bold:true, fill:{color:'F5F6F8'} } },
    { text:'Pts', options:{ ...CELL_OPTS, bold:true, fill:{color:'F5F6F8'}, align:'center' } },
  ];
  const bodyRows = completed.length
    ? completed.map(({task}) => {
        const sprint = internalMilestones.find(m => m.id === task.internalMilestoneId);
        return [
          { text: truncate(`#${task.iid} ${task.title}`, 62), options:CELL_OPTS },
          { text: sprintCode(sprint), options:CELL_OPTS },
          { text: String(task.points||0), options:{ ...CELL_OPTS, align:'center' } },
        ];
      })
    : [[{ text:'Nenhuma demanda concluída no período selecionado.', options:{ ...CELL_OPTS, colspan:3, color:GRAY, align:'center' } }]];
  slide.addTable([headRow, ...bodyRows], { x:0.35, y:tableY+0.2, w:9.4, colW:[7.4,1.2,0.8], border:{type:'solid', color:LIGHT, pt:0.5}, autoPage:false, rowH:0.26 });

  await pptx.writeFile({ fileName: `opr-${slugify(proj.name)}-${fmt(TODAY)}.pptx` });
};

/* "Detalhar os dados" (item 7): clicar num ponto do gráfico lista as tasks
   que entraram no escopo ou foram concluídas naquele dia exato. */
function sameDay(d1, d2) {
  return !!d1 && !!d2 && d1.getFullYear()===d2.getFullYear() && d1.getMonth()===d2.getMonth() && d1.getDate()===d2.getDate();
}
function showBurnupDayDetail(date) {
  const panel = document.getElementById('burnupDetailPanel');
  const list  = document.getElementById('burnupDetailList');
  const title = document.getElementById('burnupDetailTitle');
  if (!panel || !list) return;
  const created   = allIssues.filter(t => sameDay(tsToDate(t.createdAt), date));
  const completed = allIssues.filter(t => sameDay(tsToDate(t.completedAt), date));
  title.textContent = `Tasks em ${date.toLocaleDateString('pt-BR',{day:'2-digit',month:'long',year:'numeric'})}`;
  const rows = [
    ...created.map(t => ({ t, label: 'entrou no escopo' })),
    ...completed.map(t => ({ t, label: 'concluída' })),
  ];
  list.innerHTML = rows.length ? rows.map(r => `
    <div class="history-item">
      <span class="history-iid">#${r.t.iid}</span>
      <div class="history-main">
        <span>${esc(r.t.title)}</span>
        <span class="history-meta">${r.label} · ${r.t.points||0} pt</span>
      </div>
    </div>`).join('') : '<p class="history-empty">Nenhuma task nessa data.</p>';
  panel.style.display = '';
}
window.closeBurnupDayDetail = function() {
  const panel = document.getElementById('burnupDetailPanel');
  if (panel) panel.style.display = 'none';
};
window.resetBurnupFilters = function() {
  setBurnupRange(3);
};
/* Intervalos rápidos — 1/3/6/12 meses pra trás a partir de hoje. */
window.setBurnupRange = function(months) {
  const to = new Date(TODAY);
  const from = new Date(TODAY); from.setMonth(from.getMonth() - months);
  document.getElementById('burnupFrom').value = fmt(from);
  document.getElementById('burnupTo').value   = fmt(to);
  renderBurnup();
};

/* ─── MIGRAÇÃO (uma vez): issues antigas do GitLab → tasks do Kanban ─────── */
function renderMigrationButton() {
  const wrap = document.getElementById('migrationButtonWrap');
  if (!wrap) return;
  if (userProfile?.role !== 'admin') { wrap.innerHTML = ''; return; }
  const proj = getActiveProject();
  if (proj?.migratedAt) {
    wrap.innerHTML = `<p class="modal-cfg-hint">Migração já executada em ${new Date(proj.migratedAt).toLocaleString('pt-BR')}.</p>`;
    return;
  }
  wrap.innerHTML = `<button class="btn" onclick="runMigration()">⇪ Importar dados antigos do GitLab (uma vez)</button>`;
}
window.runMigration = async function() {
  if (!db) { alert('Firestore não configurado.'); return; }
  if (!confirm('Importar as issues/progresso já salvos neste projeto como tasks novas do Kanban? Os dados antigos não serão apagados.')) return;
  try {
    const doc = await db.collection('gantt').doc(projectDocId()).get();
    const data = doc.exists ? (doc.data()||{}) : {};
    const oldIssues = Array.isArray(data.issues) ? data.issues : [];
    const oldProgress = data.progress || {};
    const cols = getProjectColumns();
    const doneCol = cols.find(c => c.isDoneColumn) || cols[cols.length-1];
    const todoCol = cols[0];
    let imported = 0;
    for (const issue of oldIssues) {
      const ov = oldProgress[issue.iid] || {};
      const pct = ov.pct ?? issue.apiProgress ?? 0;
      const status = ov.status ?? issue.apiStatus ?? 'Andamento';
      const isDone = status === 'Concluída' || pct === 100;
      const taskId = await createTask({
        title: issue.title, description: '',
        start: issue.start, end: issue.end,
        points: 1, status, pct,
        columnId: (isDone ? doneCol : todoCol)?.id,
        internalMilestoneId: ov.internalMilestoneId || null,
      });
      // createdAt fidelidade: usa issue.start como melhor proxy disponível
      if (taskId && issue.start) {
        await tasksCollection().doc(taskId).update({ createdAt: firebase.firestore.Timestamp.fromDate(parseD(issue.start)) });
      }
      imported++;
    }
    const idx = projects.findIndex(p => p.id === activeProjectId);
    if (idx !== -1) { projects[idx] = { ...projects[idx], migratedAt: new Date().toISOString() }; saveProjectsLocal(); }
    alert(`Migração concluída: ${imported} task(s) importada(s).`);
    renderMigrationButton();
  } catch(e) {
    console.error('Erro na migração:', e);
    alert('Erro na migração — veja o console.');
  }
};

/* ─── IMPORT DO BACKLOG (planilha burnup_thermal_data_analysis.xlsx → Kanban, uma vez) ─── */
const BACKLOG_IMPORT_DATA = [{"id":"TDA-001","cat":"Fundação","item":"Readaptação do EMAT (energia → térmica); LEC/Databricks e SharePoint desativados via TDA_LOCAL_MODE=1","status":"Concluído","pts":3,"inc":"2026-10-01","conc":"2026-10-06","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-002","cat":"Autenticação e banco","item":"Autenticação própria: registro e-mail+senha, aprovação pelo admin, cookie assinado, AdminApprovals.tsx","status":"Concluído","pts":5,"inc":"2026-10-05","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-003","cat":"Autenticação e banco","item":"Banco da aplicação migrado para Databricks (eng_lab.emat_thermal) com fallback SQLite","status":"Concluído","pts":5,"inc":"2026-10-10","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-004","cat":"Autenticação e banco","item":"Isolamento de schema documentado (nunca escrever em emat_data_analysis)","status":"Concluído","pts":1,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-005","cat":"Autenticação e banco","item":"Tabelas renomeadas com prefixo tb_ e schema emat_thermal criado no Databricks","status":"Concluído","pts":2,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-006","cat":"Autenticação e banco","item":"AUTH_SECRET_KEY fixado localmente","status":"Concluído","pts":1,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-007","cat":"Upload, canais e performance","item":"Lazy loading de canais revertido + UX compensatória (canais com dado em negrito)","status":"Concluído","pts":3,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-008","cat":"Upload, canais e performance","item":"Upload manual via Channel Standardizer e SharePoint antes de criar a aquisição","status":"Concluído","pts":5,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-009","cat":"Upload, canais e performance","item":"Carregamento sob demanda de canais (CSV/MDF_GENERIC) para acelerar Generate Chart","status":"Concluído","pts":5,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-010","cat":"Upload, canais e performance","item":"Correção do caminho CSV sob demanda com pyarrow (16s → ~1-2s) + bug do any()","status":"Concluído","pts":3,"inc":"2026-10-14","conc":"2026-10-14","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-011","cat":"Cache e disponibilidade","item":"Cache de dados processados entre sessões via SharePoint (Processed/)","status":"Concluído","pts":5,"inc":"2026-10-15","conc":"2026-10-15","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-012","cat":"Cache e disponibilidade","item":"Keep-warm interno de SharePoint (MSAL + resolve_root) contra cold-start de ~4,5min","status":"Concluído","pts":2,"inc":"2026-10-15","conc":"2026-10-15","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-013","cat":"Editor de relatórios","item":"Primeira versão: salvar layout do gráfico por aquisição com snapshot de dados","status":"Concluído","pts":5,"inc":"2026-10-16","conc":"2026-10-16","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-014","cat":"Harmonização de canais","item":"Harmonização automática via catálogo Stellantis 5X (426 entradas) + export CSV harmonizado","status":"Concluído","pts":3,"inc":"2026-10-21","conc":"2026-10-21","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-015","cat":"Harmonização de canais","item":"Suplemento t-das (L0) para plataformas xF e xP (~60 mappings)","status":"Concluído","pts":2,"inc":"2026-10-21","conc":"2026-10-21","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-016","cat":"Confiabilidade / app","item":"deploy.sh corrigido para usar .venv","status":"Concluído","pts":1,"inc":"2026-10-21","conc":"2026-10-21","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-017","cat":"Confiabilidade / app","item":"keepalive_thermal_das.py passa a reiniciar o app (start()/deploy())","status":"Concluído","pts":2,"inc":"2026-10-21","conc":"2026-10-21","obs":"","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-018","cat":"Confiabilidade / app","item":"Backlog P3: comparação de string do estado do compute corrigida","status":"Concluído","pts":1,"inc":"2026-10-21","conc":"2026-10-21","obs":"Item P3 do RELIABILITY.md","fase":"Fase 1 · Fundação e base da aplicação","regiao":"SA"},{"id":"TDA-019","cat":"Confiabilidade / app","item":"Diagnóstico/correção do PPTX de 30MB que travava o deploy.sh; PDF/PPTX removidos do versionamento","status":"Concluído","pts":2,"inc":"2026-10-01","conc":"2026-12-01","obs":"2 commits locais ainda não enviados ao GitHub","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-020","cat":"Cadastro de Chassi (em andamento)","item":"Cadastro raiz de Chassi (Projeto>Modelo>Versão>Chassi): ChassisRegistry.tsx, tb_chassis, tb_chassis_protocols","status":"Concluído","pts":5,"inc":"2026-10-04","conc":"2026-11-20","obs":"Código escrito, não testado/commitado; bloqueado pelo token Databricks","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-021","cat":"Cadastro de Chassi (em andamento)","item":"tb_protocol_terms — vocabulário/autocomplete de protocolos de teste","status":"Pendente","pts":3,"inc":"2026-10-08","conc":null,"obs":"Código escrito, não testado/commitado; bloqueado pelo token Databricks","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-022","cat":"Cadastro de Chassi (em andamento)","item":"tb_channel_item_images — imagens em itens de lista de canal","status":"Concluído","pts":3,"inc":"2026-10-12","conc":"2026-11-16","obs":"Código escrito, não testado/commitado; bloqueado pelo token Databricks","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-023","cat":"Cadastro de Chassi (em andamento)","item":"Vínculo aquisição ↔ chassi e aquisição ↔ protocolo (app_db.py)","status":"Concluído","pts":3,"inc":"2026-10-15","conc":"2026-11-16","obs":"Código escrito, não testado/commitado; bloqueado pelo token Databricks","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-024","cat":"Cadastro de Chassi (em andamento)","item":"Ajustes em channel_catalog.py e thermal_calculation.py","status":"Pendente","pts":3,"inc":"2026-10-19","conc":null,"obs":"Código escrito, não testado/commitado; bloqueado pelo token Databricks","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-025","cat":"Cadastro de Chassi (em andamento)","item":"Frontend: ChannelListEditor, ChannelStandardizer, AcqReview, Sidebar, App.tsx, i18n","status":"Concluído","pts":8,"inc":"2026-10-23","conc":"2026-11-11","obs":"Código escrito, não testado/commitado; bloqueado pelo token Databricks","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-026","cat":"Descobertas do deploy (01/12)","item":"Resolver DATABRICKS_TOKEN inválido (.env e secret db-token)","status":"Pendente","pts":5,"inc":"2026-10-27","conc":null,"obs":"Bloqueia teste local e possivelmente o startup em produção","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-027","cat":"Descobertas do deploy (01/12)","item":"Cancelar run travada do thermal-das-keepalive e limpar fila (152 execuções)","status":"Concluído","pts":1,"inc":"2026-10-30","conc":"2026-12-15","obs":"Já aprovado pelo usuário; ainda não executado","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-028","cat":"Descobertas do deploy (01/12)","item":"Reinvestigar falha de deploy (timeout ao baixar código do GitHub Enterprise)","status":"Concluído","pts":5,"inc":"2026-11-03","conc":"2026-12-08","obs":"Depende de destravar a fila","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-029","cat":"Descobertas do deploy (01/12)","item":"Enviar commits 0efcc72 e 6d97a1e ao GitHub e remover PPTX do remoto (DELETE via Contents API)","status":"Pendente","pts":1,"inc":"2026-11-07","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-030","cat":"Backlog de confiabilidade","item":"P1 (Alto): criar secret thermal-das/auth-secret-key e descomentar valueFrom no app.yaml","status":"Concluído","pts":1,"inc":"2026-11-06","conc":"2026-11-06","obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-031","cat":"Backlog de confiabilidade","item":"P2 (Médio): timeout em dbsql.connect() no app_db.py","status":"Concluído","pts":3,"inc":"2026-11-14","conc":"2026-12-09","obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-032","cat":"Backlog de confiabilidade","item":"P4 (Médio): deploy.sh importar notebooks para o Workspace automaticamente","status":"Pendente","pts":3,"inc":"2026-11-18","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-033","cat":"Backlog de confiabilidade","item":"P5 (Baixo): deploy.sh sobe só arquivos commitados (git ls-files)","status":"Pendente","pts":1,"inc":"2026-11-22","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-034","cat":"Limpeza de herança EMAT","item":"Remover módulos de energia (wltc_*, nedc_*, bag_*, bsg_*, gofast_*, lec_*, snowflake_conn.py etc.)","status":"Pendente","pts":8,"inc":"2026-11-25","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-035","cat":"Adaptação ao domínio térmico","item":"analyzer.py — remover etapas bag/LEC e adicionar pipeline térmico","status":"Pendente","pts":8,"inc":"2026-11-29","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-036","cat":"Adaptação ao domínio térmico","item":"general_calculation.py — métricas térmicas","status":"Pendente","pts":8,"inc":"2026-12-03","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-037","cat":"Adaptação ao domínio térmico","item":"init_calculation.py — cálculos iniciais térmicos","status":"Pendente","pts":5,"inc":"2026-12-06","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-038","cat":"Adaptação ao domínio térmico","item":"project_db.py — parser de filename de testes térmicos","status":"Pendente","pts":3,"inc":"2026-12-10","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-039","cat":"Adaptação ao domínio térmico","item":"unidades_si.py — unidades térmicas","status":"Pendente","pts":2,"inc":"2026-12-14","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-040","cat":"Adaptação ao domínio térmico","item":"EDA_ADA/ada.py (copilot A.D.A.) + banco/ETL para KPIs térmicos","status":"Pendente","pts":8,"inc":"2026-12-18","conc":null,"obs":"","fase":"Fase 2 · Chassi, confiabilidade e adaptação térmica","regiao":"SA"},{"id":"TDA-041","cat":"RAG / Base de conhecimento (EMEA)","item":"Construir a RAG do thermal-reporting-app usando o Genie Space \"Thermal_Phys_Agent\" como referência de sources/instructions (módulo rag/: BM25 + text-to-SQL + Claude)","status":"Concluído","pts":8,"inc":"2026-11-11","conc":"2026-11-16","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"},{"id":"TDA-042","cat":"RAG / Base de conhecimento (EMEA)","item":"Desenhar a arquitetura de integração da RAG com o agente EMMA; investigação revelou que a EMMA é um repo/arquitetura separados, produzindo artefatos de handoff (emma_knowledge_items.md, emma_db_ther.py, README)","status":"Concluído","pts":5,"inc":"2026-11-16","conc":"2026-11-16","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"},{"id":"TDA-043","cat":"RAG / Base de conhecimento (EMEA)","item":"Criar tabela própria eng_lab.emat_lab.ther_knowledge_base + scripts sync_knowledge_table.py/query_knowledge_base.py, contornando a fricção de governança de conteúdo da EMMA","status":"Concluído","pts":5,"inc":"2026-11-16","conc":"2026-11-16","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"},{"id":"TDA-044","cat":"RAG / Base de conhecimento (EMEA)","item":"Ingestão/chunking de documentos reais do SharePoint (THER_DATA_MANAGEMENT) para a base de conhecimento","status":"Concluído","pts":3,"inc":"2026-11-17","conc":"2026-11-17","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"},{"id":"TDA-045","cat":"RAG / Base de conhecimento (EMEA)","item":"Documentar as Instructions reais do Genie Space \"Thermal_Phys_Agent\" e o schema Gold verificado (information_schema.columns) como itens da base de conhecimento","status":"Concluído","pts":3,"inc":"2026-11-17","conc":"2026-11-17","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"},{"id":"TDA-046","cat":"RAG / Base de conhecimento (EMEA)","item":"Preparar material explicativo sobre a RAG para apresentação ('como mostro pro meu chefe?')","status":"Concluído","pts":2,"inc":"2026-11-17","conc":"2026-11-17","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"},{"id":"TDA-047","cat":"RAG / Base de conhecimento (EMEA)","item":"Levantamento de status: onde está a RAG do projeto e a tabela que a guarda","status":"Concluído","pts":1,"inc":"2026-12-11","conc":"2026-12-11","obs":"","fase":"EMEA · RAG / Base de conhecimento","regiao":"EMEA"}];

function renderBacklogImportButton() {
  const wrap = document.getElementById('backlogImportButtonWrap');
  if (!wrap) return;
  if (userProfile?.role !== 'admin') { wrap.innerHTML = ''; return; }
  const proj = getActiveProject();
  if (proj?.backlogImportedAt) {
    wrap.innerHTML = `<p class="modal-cfg-hint">Backlog TDA importado em ${new Date(proj.backlogImportedAt).toLocaleString('pt-BR')}.</p>
      <button class="btn btn-danger" onclick="runBacklogFullReplace()">🗑 Substituir tudo (tasks + Fases/Milestones/Sprints)</button>`;
    return;
  }
  wrap.innerHTML = `<button class="btn" onclick="runBacklogImport()">⇪ Importar backlog TDA (planilha burn-up, uma vez)</button>`;
}
/* Núcleo do import — cria Fase "Fase 1"/"Fase 2" (do jeito que vêm na
   planilha), 1 Milestone "Período inicial" + 1 Sprint "Backlog importado"
   por Fase, 1 tag por categoria, e as tasks. Reaproveitado tanto pelo
   primeiro import (runBacklogImport) quanto pela substituição completa
   (runBacklogFullReplace, que apaga tudo antes de chamar isso de novo). */
/* Calcula start/end de cada Sprint (Categoria) de uma Fase, ordenadas pela
   data real calculada de cada uma — mesmo algoritmo do EMMA Orchestrator
   (computeEmmaSprintDates), só trocando "frente"/"inicio"/"conclusao" por
   "cat"/"inc"/"conc". */
function computeTdaSprintDates(faseName) {
  const catsNaFase = [...new Set(BACKLOG_IMPORT_DATA.filter(r => r.fase === faseName).map(r => r.cat))];
  const withDates = catsNaFase.map(catName => {
    const rows = BACKLOG_IMPORT_DATA.filter(r => r.fase === faseName && r.cat === catName);
    const dates = rows.flatMap(r => [r.inc, r.conc]).filter(Boolean).sort();
    return { catName, start: dates[0] || fmt(TODAY), end: dates[dates.length - 1] || (dates[0] || fmt(TODAY)) };
  }).sort((a, b) => a.start.localeCompare(b.start));

  const result = {};
  let prevStart = null;
  withDates.forEach(({ catName, start, end }) => {
    if (prevStart && start <= prevStart) start = addDaysStr(prevStart, 1);
    if (end < start) end = start;
    prevStart = start;
    result[catName] = { start, end };
  });
  return result;
}

async function backlogImportCore() {
  // 1) Garante 1 Fase por valor distinto de "fase" nos dados
  const faseNames = [...new Set(BACKLOG_IMPORT_DATA.map(r => r.fase))];
  faseNames.forEach(name => {
    if (!phases.find(p => p.name === name)) {
      phases.push({ id: 'phase_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name, color: MS_COLOR_POOL[phases.length % MS_COLOR_POOL.length], order: phases.length });
    }
  });

  // 2) Garante 1 Milestone "Execução" por Fase e 1 Sprint por Categoria
  //    dentro dela — mesmo padrão do EMMA Orchestrator (lá a Categoria se
  //    chama "Frente"), em vez de um único Sprint genérico "Backlog
  //    importado" por Fase que não correspondia a nada real no projeto.
  const PERIOD_IMPORT_NAME = 'Execução';
  const sprintIdByFaseCat = {};
  faseNames.forEach(faseName => {
    const phase = phases.find(p => p.name === faseName);
    let period = periods.find(p => p.phaseId === phase.id && p.name === PERIOD_IMPORT_NAME);
    if (!period) {
      period = { id: 'period_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name: PERIOD_IMPORT_NAME, color: phase.color, start: null, end: null, phaseId: phase.id };
      periods.push(period);
    }
    const sprintDates = computeTdaSprintDates(faseName);
    const allDates = Object.values(sprintDates);
    period.start = allDates.map(d => d.start).sort()[0] || period.start || fmt(TODAY);
    period.end = allDates.map(d => d.end).sort().slice(-1)[0] || period.end || fmt(TODAY);
    Object.keys(sprintDates).forEach(catName => {
      let sprint = internalMilestones.find(m => m.periodId === period.id && m.name === catName);
      if (!sprint) {
        const rows = BACKLOG_IMPORT_DATA.filter(r => r.fase === faseName && r.cat === catName);
        const allDone = rows.every(r => r.status === 'Concluído');
        sprint = {
          id: `ms_${Date.now()}_${Math.random().toString(36).slice(2,7)}`,
          name: catName, color: phase.color, periodId: period.id,
          start: sprintDates[catName].start, end: sprintDates[catName].end,
          status: allDone ? 'Concluída' : 'Andamento', history: '', issueIids: [],
        };
        internalMilestones.push(sprint);
      }
      sprintIdByFaseCat[faseName+'|'+catName] = sprint.id;
    });
  });
  saveMilestonesLocal();
  await saveToCentralData();

  // 3) Garante 1 tag por região distinta (hoje: "SA" e "EMEA") — demarcador
  //    pedido explicitamente pra identificar/filtrar demandas por região,
  //    além da Fase (que já aparece como faixa própria no burn-up).
  const regiaoNames = [...new Set(BACKLOG_IMPORT_DATA.map(r => r.regiao).filter(Boolean))];
  const idxProj = projects.findIndex(p => p.id === activeProjectId);
  const proj = getActiveProject();
  const tags = [...(proj.tags || [])];
  regiaoNames.forEach(name => {
    if (!tags.find(t => t.name === name)) {
      tags.push({ id: 'tag_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name, color: TAG_COLOR_POOL[tags.length % TAG_COLOR_POOL.length] });
    }
  });
  projects[idxProj] = { ...projects[idxProj], tags };
  saveProjectsLocal();

  // 4) Cria as tasks
  const cols = getProjectColumns();
  const doneCol  = cols.find(c => c.isDoneColumn) || cols[cols.length-1];
  const others   = cols.filter(c => c !== doneCol);
  const todoCol  = others[0] || doneCol;
  const doingCol = others[1] || todoCol;
  const STATUS_TO_COLUMN = { 'Concluído': doneCol, 'Em andamento': doingCol, 'Pendente': todoCol };
  // O createTask sem "status" cai no default 'Andamento' pra qualquer task
  // (independente da coluna) — sem esse mapeamento, nenhuma task concluída
  // aparecia como "Concluída" de verdade, só visualmente na coluna certa do
  // Kanban. Isso é o que fazia a exportação (que filtra por status, não por
  // coluna) nunca achar nenhuma task concluída no período.
  const STATUS_TO_FIELD = { 'Concluído': 'Concluída', 'Em andamento': 'Andamento', 'Pendente': 'Não iniciada' };

  let imported = 0;
  for (const row of BACKLOG_IMPORT_DATA) {
    const col = STATUS_TO_COLUMN[row.status] || todoCol;
    const tagId = tags.find(t => t.name === row.regiao)?.id;
    const taskId = await createTask({
      title: `${row.id} — ${row.item}`,
      description: row.obs || '',
      start: row.inc, end: row.conc,
      points: row.pts || 1, priority: 'Média', impact: 'Médio',
      status: STATUS_TO_FIELD[row.status] || 'Não iniciada',
      pct: row.status === 'Concluído' ? 100 : 0,
      columnId: col.id,
      internalMilestoneId: sprintIdByFaseCat[row.fase+'|'+row.cat],
      labels: tagId ? [tagId] : [],
    });
    if (!taskId) continue;
    // Corrige createdAt/completedAt pras datas reais da planilha — sem
    // isso todas as 40 tasks apareceriam criadas/concluídas "hoje" no
    // burn-up, perdendo o histórico real.
    const patch = {};
    if (row.inc) patch.createdAt = firebase.firestore.Timestamp.fromDate(parseD(row.inc));
    if (row.status === 'Concluído' && row.conc) patch.completedAt = firebase.firestore.Timestamp.fromDate(parseD(row.conc));
    if (Object.keys(patch).length) await tasksCollection().doc(taskId).update(patch);
    imported++;
  }

  projects[idxProj] = { ...projects[idxProj], backlogImportedAt: new Date().toISOString() };
  saveProjectsLocal();
  return { imported, faseCount: faseNames.length };
}

window.runBacklogImport = async function() {
  if (!db) { alert('Firestore não configurado.'); return; }
  const idxProjCheck = projects.findIndex(p => p.id === activeProjectId);
  if (idxProjCheck === -1) { alert('Nenhum projeto ativo.'); return; }
  if (!confirm(`Importar as ${BACKLOG_IMPORT_DATA.length} tasks do backlog TDA pro projeto ativo ("${getActiveProject()?.name}")? Confirme que esse é o projeto certo antes de continuar.`)) return;
  try {
    const { imported, faseCount } = await backlogImportCore();
    alert(`Import concluído: ${imported} task(s), ${faseCount} fase(s).`);
    renderBacklogImportButton();
  } catch(e) {
    console.error('Erro no import do backlog:', e);
    alert('Erro no import — veja o console.');
  }
};

/* Substituição completa: apaga as tasks e a hierarquia (Fases/Milestones/
   Sprints) atuais do projeto ativo e reimporta do zero com o conteúdo mais
   recente de BACKLOG_IMPORT_DATA — mesmo padrão do runEmmaReplace do EMMA
   Orchestrator. Usado quando o projeto já tinha uma hierarquia com nomes
   diferentes dos que esse import usa (ex.: "Fase - MVP01" em vez de "Fase
   1"/"Fase 2") — nesse caso não dá pra só "reaproveitar", tem que recriar
   do zero mesmo. Ação destrutiva e irreversível no Firestore. */
window.runBacklogFullReplace = async function() {
  if (!db) { alert('Firestore não configurado.'); return; }
  const idxProjCheck = projects.findIndex(p => p.id === activeProjectId);
  if (idxProjCheck === -1) { alert('Nenhum projeto ativo.'); return; }
  if (!confirm(`Isso vai APAGAR as tasks E as Fases/Milestones/Sprints atuais do projeto ativo ("${getActiveProject()?.name}") e recriar tudo com a planilha nova (${BACKLOG_IMPORT_DATA.length} tasks). Essa ação não pode ser desfeita. Confirma?`)) return;
  try {
    const snap = await tasksCollection().get();
    for (const doc of snap.docs) await doc.ref.delete();
    phases = []; periods = []; internalMilestones = [];
    saveMilestonesLocal();
    await saveToCentralData();

    const { imported, faseCount } = await backlogImportCore();
    alert(`Substituição concluída: ${imported} task(s) recriada(s), ${faseCount} fase(s).`);
    renderBacklogImportButton();
  } catch(e) {
    console.error('Erro ao substituir backlog TDA:', e);
    alert('Erro ao substituir — veja o console.');
  }
};

/* ─── IMPORT DAS DEMANDAS EMMA ORCHESTRATOR (planilha EMMA_Orchestrator_demandas.xlsx → Kanban, uma vez) ─── */
const EMMA_IMPORT_DATA = [{"id":"0.1","fase":"Fase 0 - Levantamento de requisitos e planejamento","frente":"S0 - Ideação e planejamento","item":"Análise de dores","detalhe":"","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":6,"medida":"","inicio":"2026-08-01","conclusao":"2026-08-01","obs":""},{"id":"0.2","fase":"Fase 0 - Levantamento de requisitos e planejamento","frente":"S0 - Ideação e planejamento","item":"Análise de soluções (brainstorming)","detalhe":"","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":8,"medida":"","inicio":"2026-08-02","conclusao":"2026-08-03","obs":""},{"id":"0.3","fase":"Fase 0 - Levantamento de requisitos e planejamento","frente":"S0.1  - Planejamento técnico e estruturação","item":"Desenho de Arquitetura","detalhe":"","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":26,"medida":"","inicio":"2026-08-01","conclusao":"2026-08-05","obs":""},{"id":"0.4","fase":"Fase 0 - Levantamento de requisitos e planejamento","frente":"S0.1  - Planejamento técnico e estruturação","item":"Refino de Arquitetura","detalhe":"","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":14,"medida":"","inicio":"2026-08-05","conclusao":"2026-08-07","obs":""},{"id":"0.5","fase":"Fase 0 - Levantamento de requisitos e planejamento","frente":"S0.1  - Planejamento técnico e estruturação","item":"Desenvolvimento da aplicação","detalhe":"","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":8,"medida":"","inicio":"2026-08-08","conclusao":"2026-08-09","obs":""},{"id":"1.1","fase":"Fase 1 · Plataforma base","frente":"S1 · Interface e fundação","item":"Base de trabalho e painel de progresso","detalhe":"Proteção da E.M.M.A. em produção, ramo de trabalho, ambiente de ensaio e painel que calcula o avanço do plano.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":4,"medida":"","inicio":"2026-08-10","conclusao":"2026-08-11","obs":""},{"id":"1.2","fase":"Fase 1 · Plataforma base","frente":"S1 · Interface e fundação","item":"Casca da central","detalhe":"Login «Quem sou eu», papéis, contrato da API e modo demonstração da central de gestão.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":6,"medida":"","inicio":"2026-08-12","conclusao":"2026-08-13","obs":""},{"id":"1.3","fase":"Fase 1 · Plataforma base","frente":"S1 · Interface e fundação","item":"Tela de aplicativos","detalhe":"Cards dos aplicativos e agentes, status e pedido de acesso.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":4,"medida":"","inicio":"2026-08-15","conclusao":"2026-08-16","obs":""},{"id":"1.4","fase":"Fase 1 · Plataforma base","frente":"S1 · Interface e fundação","item":"Editor do agente","detalhe":"Tela de configuração do agente gerada a partir do esquema de configuração.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":6,"medida":"","inicio":"2026-08-17","conclusao":"2026-08-18","obs":""},{"id":"1.5","fase":"Fase 1 · Plataforma base","frente":"S1 · Interface e fundação","item":"Telas de criação, acessos e Master","detalhe":"Criar agente, acessos e pedidos, e área do Master.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":6,"medida":"","inicio":"2026-08-19","conclusao":"2026-08-20","obs":""},{"id":"2.1","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Cofre de configuração","detalhe":"Cofre no Delta com versões, caderno de operação e migrations do banco da central.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":17,"medida":"","inicio":"2026-08-19","conclusao":"2026-08-22","obs":""},{"id":"2.2","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Orquestradora na central","detalhe":"O mestre (planejador) roda dentro da central como cópia fiel do da E.M.M.A., com conferência de paridade.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":4,"medida":"","inicio":"2026-08-23","conclusao":"2026-08-24","obs":""},{"id":"2.3","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Configuração da orquestradora","detalhe":"Configuração, textos e catálogo de modelos da orquestradora, editáveis pela central.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":5,"medida":"","inicio":"2026-08-25","conclusao":"2026-08-26","obs":""},{"id":"2.4","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Modelo de linguagem da orquestradora","detalhe":"Modelo da orquestradora ligado, com rotas e prazos.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":6,"medida":"","inicio":"2026-08-27","conclusao":"2026-08-28","obs":""},{"id":"2.5","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Entrada do agente no grafo","detalhe":"Cada agente entra no grafo da orquestradora e passa a ser chamado por ela.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":3,"medida":"","inicio":"2026-08-29","conclusao":"2026-08-30","obs":""},{"id":"2.6","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Grafo robusto","detalhe":"As 10 garantias do grafo (prazo, falha, recusa, repetição etc.), cada uma com teste de falha.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":10,"medida":"","inicio":"2026-08-30","conclusao":"2026-09-01","obs":""},{"id":"2.7","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Empacotamento e stage","detalhe":"Empacotamento da central e primeira publicação em stage.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":4,"medida":"","inicio":"2026-09-02","conclusao":"2026-09-03","obs":""},{"id":"2.8","fase":"Fase 1 · Plataforma base","frente":"S2 · Cofre, orquestradora e grafo","item":"Chamada entre aplicativos","detalhe":"Prova de chamada app→app com aplicativo de eco em stage.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":3,"medida":"","inicio":"2026-09-04","conclusao":"2026-09-05","obs":""},{"id":"3.1","fase":"Fase 1 · Plataforma base","frente":"S3 · Dados, agente e provisão","item":"Tabelas padrão do agente","detalhe":"Gerador das tabelas padrão de cada agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":9,"medida":"","inicio":"2026-09-05","conclusao":"2026-09-07","obs":""},{"id":"3.2","fase":"Fase 1 · Plataforma base","frente":"S3 · Dados, agente e provisão","item":"Migração dos agentes existentes","detalhe":"Agentes que já existiam passam para o padrão novo.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":3,"medida":"","inicio":"2026-09-08","conclusao":"2026-09-09","obs":""},{"id":"3.3","fase":"Fase 1 · Plataforma base","frente":"S3 · Dados, agente e provisão","item":"Criar agente pelo Master","detalhe":"O Master cria o agente (espaço de dados e aplicativo) pela central.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":21,"medida":"","inicio":"2026-09-09","conclusao":"2026-09-12","obs":""},{"id":"3.4","fase":"Fase 1 · Plataforma base","frente":"S3 · Dados, agente e provisão","item":"L.I.A. em stage","detalhe":"L.I.A. criada em stage pelo fluxo do Master.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":2,"medida":"","inicio":"2026-09-13","conclusao":"2026-09-14","obs":""},{"id":"3.5","fase":"Fase 1 · Plataforma base","frente":"S3 · Dados, agente e provisão","item":"Conhecimento comum da orquestradora","detalhe":"Base de conhecimento comum (RAG) da orquestradora ligada.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":5,"medida":"","inicio":"2026-09-15","conclusao":"2026-09-16","obs":""},{"id":"4.1","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Configuração do agente no Databricks","detalhe":"Configuração do agente publicada e lida no Databricks.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":12,"medida":"","inicio":"2026-09-16","conclusao":"2026-09-18","obs":""},{"id":"4.2","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Tools e skills no Databricks","detalhe":"Cadastro de tools e skills dos agentes no Databricks.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":9,"medida":"","inicio":"2026-09-18","conclusao":"2026-09-20","obs":""},{"id":"4.3","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Escopo e aprovação por agente","detalhe":"Escopo por agente, aprovação pelo próprio agente e fila de aprovação.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":6,"medida":"","inicio":"2026-09-21","conclusao":"2026-09-22","obs":""},{"id":"4.4","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Pedido de acesso","detalhe":"Pedido de acesso e aprovação pelo gestor do agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":5,"medida":"","inicio":"2026-09-23","conclusao":"2026-09-24","obs":""},{"id":"4.5","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Cards com status real","detalhe":"Cards da página inicial com o status real de cada agente e aplicativo.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":4,"medida":"","inicio":"2026-09-25","conclusao":"2026-09-26","obs":""},{"id":"4.6","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Aprovações pendentes","detalhe":"Lista e contador das aprovações pendentes dos agentes.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":4,"medida":"","inicio":"2026-09-27","conclusao":"2026-09-28","obs":""},{"id":"4.7","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Avisos","detalhe":"Fila de avisos e contador.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":3,"medida":"","inicio":"2026-09-29","conclusao":"2026-09-30","obs":""},{"id":"4.8","fase":"Fase 1 · Plataforma base","frente":"S4 · Configuração, acesso e aprovação","item":"Cotas de tokens","detalhe":"Cotas de tokens por agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":3,"medida":"","inicio":"2026-10-01","conclusao":"2026-10-02","obs":""},{"id":"5.1","fase":"Fase 1 · Plataforma base","frente":"S5 · Stage, ensaio e produção","item":"Versão final em stage","detalhe":"Publicação final em stage e congelamento da versão.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":2,"medida":"","inicio":"2026-10-03","conclusao":"2026-10-04","obs":""},{"id":"5.2","fase":"Fase 1 · Plataforma base","frente":"S5 · Stage, ensaio e produção","item":"Ensaio de ponta a ponta em stage","detalhe":"Corredor de 14 passos em stage: criar, configurar, aprovar, publicar e conversar pela orquestradora.","status":"Em andamento","feitas":10,"previstas":14,"pct":71,"horas":9,"medida":"10 de 14 passos aprovados na última rodada","inicio":"2026-12-13","conclusao":"2026-12-17","obs":"Faltam os passos 1, 4, 5 e 12."},{"id":"5.3","fase":"Fase 1 · Plataforma base","frente":"S5 · Stage, ensaio e produção","item":"Publicação em produção","detalhe":"Central publicada em produção, aplicativo da L.I.A. e guia curto de uso.","status":"Em andamento","feitas":1,"previstas":3,"pct":33,"horas":5,"medida":"1 de 3 entregas (central no ar em produção desde 05/11)","inicio":"2026-11-05","conclusao":"2026-12-18","obs":"Faltam o aplicativo da L.I.A. e o guia curto."},{"id":"6.1","fase":"Fase 1 · Plataforma base","frente":"S6 · E.M.M.A. em modo plataforma","item":"Token do agente na E.M.M.A.","detalhe":"A orquestradora chama a E.M.M.A. com token próprio do agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":2,"medida":"","inicio":"2026-10-05","conclusao":"2026-10-06","obs":""},{"id":"6.2","fase":"Fase 1 · Plataforma base","frente":"S6 · E.M.M.A. em modo plataforma","item":"Leitor do cofre na E.M.M.A.","detalhe":"A E.M.M.A. lê a configuração publicada no cofre da orquestradora.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":5,"medida":"","inicio":"2026-10-08","conclusao":"2026-10-09","obs":""},{"id":"6.3","fase":"Fase 1 · Plataforma base","frente":"S6 · E.M.M.A. em modo plataforma","item":"Gêmea da E.M.M.A. em stage","detalhe":"Cópia da E.M.M.A. em stage para ensaiar a virada sem tocar na produção.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":3,"medida":"","inicio":"2026-10-10","conclusao":"2026-10-11","obs":""},{"id":"6.4","fase":"Fase 1 · Plataforma base","frente":"S6 · E.M.M.A. em modo plataforma","item":"Virada da E.M.M.A. real","detalhe":"A E.M.M.A. de produção passa a ler a configuração do cofre da orquestradora e entra no grafo.","status":"Em andamento","feitas":5,"previstas":8,"pct":62,"horas":3,"medida":"5 de 8 passos do roteiro registrados (09/11)","inicio":"2026-11-09","conclusao":"2026-12-18","obs":"Passos 3, 4, 5, 6 e 8 registrados; 1, 2 e 7 sem registro."},{"id":"C1.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Contrato de configuração do agente","detalhe":"Todos os campos configuráveis declarados num contrato único; leitor das 6 tabelas opcionais; rotas de estado, interface e versão do contrato.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-12","conclusao":"2026-10-13","obs":""},{"id":"C1.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Leitura a quente","detalhe":"O agente lê do cofre, sem novo deploy, o que o gestor publica; limites do turno por campo.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-14","conclusao":"2026-10-15","obs":""},{"id":"C1.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Modelo por campo","detalhe":"Temperatura, raciocínio e teto por resposta configuráveis por agente, valendo na hora.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-16","conclusao":"2026-10-17","obs":""},{"id":"C1.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Ferramentas ligadas pela configuração","detalhe":"Cada ferramenta liga e desliga pela configuração; pausa de fonte de dados e do agente a partir do passo seguinte.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-18","conclusao":"2026-10-19","obs":""},{"id":"C1.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Saídas ligadas e desligadas","detalhe":"Saídas (deck, documento, painel) ativadas pela lista de ferramentas, refletidas no prompt e nas capacidades.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-20","conclusao":"2026-10-21","obs":""},{"id":"C1.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"One Page, arquivos, web e revisão final","detalhe":"Limites da busca na web, ativação por palavra-chave e revisão final lidos a quente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-22","conclusao":"2026-10-23","obs":""},{"id":"C1.7","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Plug-ins e modo sem tela","detalhe":"Limites, ferramentas, artefatos e histórico dos plug-ins e do modo sem tela, com tetos dos dois lados.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-24","conclusao":"2026-10-25","obs":""},{"id":"C1.8","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Token de agente e prévia de stage","detalhe":"Rotas do contrato aceitam o token do agente; prévia da versão de stage dentro do próprio agente.","status":"Em andamento","feitas":6,"previstas":9,"pct":67,"horas":null,"medida":"6 de 9 entregas","inicio":"2026-12-13","conclusao":"2026-12-17","obs":"Faltam a conversa da prévia (envio e streaming) e a rota do prompt montado."},{"id":"C1.P","fase":"Fase 2 · Tudo configurável pela central","frente":"C1 · Chassi do agente: contrato e leitura a quente","item":"Prova do pacote C1","detalhe":"Integração dos lotes do C1 e conferência final do pacote inteiro.","status":"Em andamento","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-15","conclusao":"2026-12-18","obs":"Conferência final em curso."},{"id":"C10.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C10 · Modelo, custo, cotas e orquestradora","item":"Modelo padrão e permitidos","detalhe":"Modelo padrão, modelos permitidos, esforço e pausa por modelo.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-07","conclusao":"2027-01-11","obs":""},{"id":"C10.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C10 · Modelo, custo, cotas e orquestradora","item":"Catálogo e rotas de modelo","detalhe":"Catálogo, rotas STLA e AI Gateway, circuito, prazos e textos da orquestradora.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-07","conclusao":"2027-01-11","obs":""},{"id":"C10.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C10 · Modelo, custo, cotas e orquestradora","item":"Cotas","detalhe":"Cotas por agente, pessoa e papel, com mensagens.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-07","conclusao":"2027-01-11","obs":""},{"id":"C10.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C10 · Modelo, custo, cotas e orquestradora","item":"Custo de embedding","detalhe":"Custo de embedding e orçamento compartilhado.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-08","conclusao":"2027-01-12","obs":""},{"id":"C10.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C10 · Modelo, custo, cotas e orquestradora","item":"Modelos auxiliares","detalhe":"Modelos auxiliares, aquecimento, vagas, rastreio e voz.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-08","conclusao":"2027-01-12","obs":""},{"id":"C2.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Banco da central e migration 0002","detalhe":"Implantação intermediária da central e migration só de criação com as tabelas novas do contrato.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-26","conclusao":"2026-10-27","obs":""},{"id":"C2.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Conteúdo do agente","detalhe":"Serviço e rotas genéricas para qualquer item do agente, marca de stage, ratificação e módulos de rota opcionais.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-28","conclusao":"2026-10-29","obs":""},{"id":"C2.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Formulário do contrato inteiro","detalhe":"Formulário gerado do esquema com todos os campos; aviso quando o agente no ar está desatualizado; catálogo de ajustes.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-10-30","conclusao":"2026-10-31","obs":""},{"id":"C2.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Identidade, card e cores","detalhe":"Nome, card e cores do agente editáveis, com ratificação do Master.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-01","conclusao":"2026-11-02","obs":""},{"id":"C2.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Roteamento pela orquestradora","detalhe":"«Quando me chamar», perguntas-exemplo e chave de roteável por agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-03","conclusao":"2026-11-04","obs":""},{"id":"C2.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Encaminhamento, decisões e avisos","detalhe":"Encaminhar ao agente, decidir pedidos de conteúdo pela central e avisos no canal do Teams.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-06","conclusao":"2026-11-07","obs":""},{"id":"C2.7","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Estado efetivo e aplicar","detalhe":"Estado em uso de cada agente, aplicar (reinício do aplicativo) e operações.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-08","conclusao":"2026-11-09","obs":""},{"id":"C2.8","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Ligar e pausar pela tela","detalhe":"Ligar e pausar ferramenta, fonte de dados, plug-in e literatura pela tela da central.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-17","conclusao":"2026-12-21","obs":""},{"id":"C2.9","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Casos-teste, prévia e portão de produção","detalhe":"Casos-teste reprovados bloqueiam a publicação em produção; prévia da versão pela central.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-17","conclusao":"2026-12-21","obs":""},{"id":"C2.P","fase":"Fase 2 · Tudo configurável pela central","frente":"C2 · Central: ciclo de qualquer item","item":"Revisão do pacote C2","detalhe":"Revisão do pacote inteiro: ciclo editar → aprovar → stage → produção, sem regressão.","status":"Em andamento","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-15","conclusao":"2026-12-18","obs":"Achados da revisão em correção."},{"id":"C3.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Acesso a dados sem token pessoal","detalhe":"O aplicativo acessa os dados com a própria identidade (service principal) no lugar do token pessoal.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-10","conclusao":"2026-11-11","obs":""},{"id":"C3.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Tabelas, índice e literatura do agente","detalhe":"Tabelas do agente novo com histórico de mudanças, índice de busca sincronizado e literatura.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-12","conclusao":"2026-11-13","obs":""},{"id":"C3.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Banco próprio de conversas","detalhe":"Conversas e contas num banco Postgres (Lakebase) próprio de cada agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-14","conclusao":"2026-11-15","obs":""},{"id":"C3.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Ambiente gerado","detalhe":"Credencial por referência, telemetria, centro de custo e consulta periódica ao cofre.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-16","conclusao":"2026-11-17","obs":""},{"id":"C3.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Semente do agente","detalhe":"Ferramentas, saídas, papéis e aprovador definidos na criação.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-18","conclusao":"2026-11-19","obs":""},{"id":"C3.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Modelo de agente e «copiar de»","detalhe":"Criar agente a partir de um modelo ou copiando outro agente.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-20","conclusao":"2026-11-21","obs":""},{"id":"C3.P","fase":"Fase 2 · Tudo configurável pela central","frente":"C3 · Nascimento completo do agente","item":"Prova do pacote C3","detalhe":"Testes dos módulos que dependem do C3 e fechamento do pacote.","status":"Em andamento","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-15","conclusao":"2026-12-21","obs":"Últimas conferências em curso."},{"id":"C4.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Papéis e capacidades publicados","detalhe":"Papéis e capacidades editáveis por agente, com o arquivo de papéis como piso.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-18","conclusao":"2026-12-22","obs":""},{"id":"C4.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Gestores, Masters e administradores","detalhe":"Quem gere, administra e propõe em cada agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-18","conclusao":"2026-12-22","obs":""},{"id":"C4.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Apelidos e acesso concedido","detalhe":"Conta externa com apelido aprovado entra como a pessoa; acesso concedido na central vale no agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-21","conclusao":"2026-12-23","obs":""},{"id":"C4.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Cadastro, áreas e sessão","detalhe":"Cadastro, áreas, sessão e regras do login próprio.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-21","conclusao":"2026-12-23","obs":""},{"id":"C4.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Suspender e revogar","detalhe":"Pedido de acesso, suspensão e revogação em massa com registro.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-21","conclusao":"2026-12-23","obs":""},{"id":"C4.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Marca d'água e formatos por papel","detalhe":"Formatos de exportação e marca d'água conforme o papel da pessoa.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-21","conclusao":"2026-12-23","obs":""},{"id":"C4.7","fase":"Fase 2 · Tudo configurável pela central","frente":"C4 · Acesso, identidade e política","item":"Retenção e compartilhamento","detalhe":"Prazo de retenção e regras de compartilhamento por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-22","conclusao":"2026-12-24","obs":""},{"id":"C5.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C5 · Prompt genérico e memória","item":"Domínio fora do núcleo","detalhe":"O vocabulário de energia sai do núcleo e vira camada própria da E.M.M.A.; agente novo nasce neutro.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-22","conclusao":"2026-12-24","obs":""},{"id":"C5.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C5 · Prompt genérico e memória","item":"Seções da camada e idiomas","detalhe":"Textos por ferramenta e por fonte, e camada por idioma.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-22","conclusao":"2026-12-24","obs":""},{"id":"C5.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C5 · Prompt genérico e memória","item":"Resumidor e janela de contexto","detalhe":"Resumo da conversa e tamanho da janela de contexto por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-23","conclusao":"2026-12-28","obs":""},{"id":"C5.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C5 · Prompt genérico e memória","item":"Pontos-chave e sessões","detalhe":"Pontos-chave e sessões configuráveis por campo.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-23","conclusao":"2026-12-28","obs":""},{"id":"C5.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C5 · Prompt genérico e memória","item":"Perfil, briefing e «Minha memória»","detalhe":"Memória da pessoa, com tela para listar e apagar o que é dela.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-23","conclusao":"2026-12-28","obs":""},{"id":"C6.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Busca de fatos por campo","detalhe":"Parâmetros da busca de fatos configuráveis por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-23","conclusao":"2026-12-28","obs":""},{"id":"C6.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Bases, títulos e limites","detalhe":"Bases, títulos, texto da ferramenta e limites do fato.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-24","conclusao":"2026-12-29","obs":""},{"id":"C6.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Modo, índice e sincronização","detalhe":"Modo, índice, endpoint e sincronização trocados sem reinício.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-24","conclusao":"2026-12-29","obs":""},{"id":"C6.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Trava de aprovação","detalhe":"Trava de aprovação e aprovadores por capacidade.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-24","conclusao":"2026-12-29","obs":""},{"id":"C6.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Ciclo do fato pela central","detalhe":"Propor, aprovar, publicar e apagar fatos pela central.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-28","conclusao":"2026-12-30","obs":""},{"id":"C6.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Semente em arquivo","detalhe":"Carga inicial de fatos em arquivo pela central.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-28","conclusao":"2026-12-30","obs":""},{"id":"C6.7","fase":"Fase 2 · Tudo configurável pela central","frente":"C6 · Conhecimento (RAG) por agente","item":"Troca de embedding e camada corporativa","detalhe":"Troca do modelo de embedding com índice sombra e camada de conhecimento corporativa.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-28","conclusao":"2026-12-30","obs":""},{"id":"C7.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C7 · Literatura (acervo) por agente","item":"Busca, catálogo e licenças","detalhe":"Busca, catálogo e licenças do acervo configuráveis por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-29","conclusao":"2026-12-31","obs":""},{"id":"C7.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C7 · Literatura (acervo) por agente","item":"Preparação dos documentos","detalhe":"Corte, títulos, limpeza, OCR e lotes definidos pela configuração do agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-29","conclusao":"2026-12-31","obs":""},{"id":"C7.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C7 · Literatura (acervo) por agente","item":"Ingestão por agente","detalhe":"Rotina de ingestão que atende todos os agentes, com embedding e fontes automáticas.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-29","conclusao":"2026-12-31","obs":""},{"id":"C7.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C7 · Literatura (acervo) por agente","item":"Índice e acervo compartilhado","detalhe":"Índice do acervo e acesso de leitura a acervos de outros agentes.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-29","conclusao":"2026-12-31","obs":""},{"id":"C7.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C7 · Literatura (acervo) por agente","item":"Obra pela central","detalhe":"Enviar, preencher ficha e licença, editar, remover e reprocessar obras pela central.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-30","conclusao":"2027-01-04","obs":""},{"id":"C8.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Skill no cofre","detalhe":"Criar, editar, aprovar, publicar e reverter skills.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-30","conclusao":"2027-01-04","obs":""},{"id":"C8.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Skills do agente novo","detalhe":"Skills do agente novo e capacidade de propor skill.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-30","conclusao":"2027-01-04","obs":""},{"id":"C8.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Plug-ins","detalhe":"Ligar plug-in, catálogo, funções, capacidade e configuração.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-31","conclusao":"2027-01-05","obs":""},{"id":"C8.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Biblioteca de plug-ins","detalhe":"Biblioteca de plug-ins, código próprio e pacotes.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-31","conclusao":"2027-01-05","obs":""},{"id":"C8.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Ferramentas do Databricks sem código","detalhe":"Funções do Unity Catalog, Genie, Vector Search e MCP chamadas por qualquer agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-31","conclusao":"2027-01-05","obs":""},{"id":"C8.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Destinos MCP e permissões","detalhe":"Destinos MCP e permissões do service principal.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-04","conclusao":"2027-01-06","obs":""},{"id":"C8.7","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Fontes de dados SQL por agente","detalhe":"Tabela, colunas, colunas sensíveis e limites por fonte.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-04","conclusao":"2027-01-06","obs":""},{"id":"C8.8","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Dicionário de dados e constantes","detalhe":"Quarta fonte, dicionário de dados e constantes da calculadora por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-04","conclusao":"2027-01-06","obs":""},{"id":"C8.9","fase":"Fase 2 · Tudo configurável pela central","frente":"C8 · Skills, ferramentas, plug-ins e fontes","item":"Anexos","detalhe":"Formatos, limites e local de armazenamento dos anexos.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-04","conclusao":"2027-01-06","obs":""},{"id":"C9.1","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Logo e favicon aprovados","detalhe":"Logo e favicon com assinatura e página estática.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-05","conclusao":"2027-01-07","obs":""},{"id":"C9.2","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Tela do agente","detalhe":"Boas-vindas, sugestões, textos, tema e botões da tela do agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-05","conclusao":"2027-01-07","obs":""},{"id":"C9.3","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Nome e rodapé nas saídas","detalhe":"Nome, rodapé e formato em todas as saídas.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-05","conclusao":"2027-01-07","obs":""},{"id":"C9.4","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Modelo oficial por agente","detalhe":"Template oficial de documentos e apresentações por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-06","conclusao":"2027-01-08","obs":""},{"id":"C9.5","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Marcas, fontes e importação","detalhe":"Marcas, fontes, importação e modelo anexado.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-06","conclusao":"2027-01-08","obs":""},{"id":"C9.6","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Motor de apresentações","detalhe":"Motor de slides, crítica visual e padrões por agente.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-06","conclusao":"2027-01-08","obs":""},{"id":"C9.7","fase":"Fase 2 · Tudo configurável pela central","frente":"C9 · Saídas, marca e interface","item":"Documentos e relatórios","detalhe":"Documentos, relatório, tetos, guarda de arquivos e prévias.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-06","conclusao":"2027-01-08","obs":""},{"id":"I.1","fase":"Fase 2 · Tudo configurável pela central","frente":"Integração e produção","item":"Integração da onda 1","detalhe":"Juntar os pacotes C1, C2, C3 e PI numa base única, que é o ponto de partida da onda 2.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2026-12-18","conclusao":"2026-12-22","obs":""},{"id":"I.2","fase":"Fase 2 · Tudo configurável pela central","frente":"Integração e produção","item":"Três revisões seguidas sem erro da migration 0002","detalhe":"Regra do plano: a migration só sobe após 3 rodadas seguidas de revisão sem erro, com o arquivo inalterado.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-08","conclusao":"2027-01-12","obs":""},{"id":"I.3","fase":"Fase 2 · Tudo configurável pela central","frente":"Integração e produção","item":"Publicação do fechamento em produção","detalhe":"Subir central, agentes e cofre de uma vez para produção.","status":"Bloqueado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-12","conclusao":"2027-01-14","obs":"Acesso ao Databricks suspenso desde 11/12; aguarda o acesso próprio dos aplicativos e o fluxo de CI/CD com o ICT."},{"id":"P0.1","fase":"Fase 2 · Tudo configurável pela central","frente":"Planejamento e base (onda 0)","item":"Inventário do que é configurável","detalhe":"Levantamento de 394 itens configuráveis: 9 prontos, 270 parciais, 113 faltando e 2 exclusivos da E.M.M.A.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-22","conclusao":"2026-11-23","obs":""},{"id":"P0.2","fase":"Fase 2 · Tudo configurável pela central","frente":"Planejamento e base (onda 0)","item":"Contrato único e plano em ondas","detalhe":"Contrato único de campos, rotas e tabelas; 68 lotes em 10 pacotes, distribuídos em 5 ondas.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-24","conclusao":"2026-11-25","obs":""},{"id":"P0.3","fase":"Fase 2 · Tudo configurável pela central","frente":"Planejamento e base (onda 0)","item":"Robustez da base (onda 0)","detalhe":"Cofre, caderno, armazém, orquestradora, gestão, provisão, telas e ferramentas reforçados antes das ondas.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-26","conclusao":"2026-11-27","obs":""},{"id":"PA.1","fase":"Fase 2 · Tudo configurável pela central","frente":"Aceite de ponta a ponta (onda 5)","item":"Régua de conformidade","detalhe":"Os 503 campos, as 189 rotas e as tabelas do contrato conferidos contra o código.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-11","conclusao":"2027-01-13","obs":""},{"id":"PA.2","fase":"Fase 2 · Tudo configurável pela central","frente":"Aceite de ponta a ponta (onda 5)","item":"Agente novo de ponta a ponta","detalhe":"Agente novo criado, configurado, aprovado e publicado com o chassi real.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-11","conclusao":"2027-01-13","obs":""},{"id":"PA.3","fase":"Fase 2 · Tudo configurável pela central","frente":"Aceite de ponta a ponta (onda 5)","item":"Ensaio dos 14 passos","detalhe":"Ensaio de ponta a ponta atualizado, sem passo ausente que possa ser coberto fora do Databricks.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-11","conclusao":"2027-01-13","obs":""},{"id":"PA.4","fase":"Fase 2 · Tudo configurável pela central","frente":"Aceite de ponta a ponta (onda 5)","item":"Guias do Master e do gestor","detalhe":"Guias de uso em português simples.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-11","conclusao":"2027-01-13","obs":""},{"id":"PA.5","fase":"Fase 2 · Tudo configurável pela central","frente":"Aceite de ponta a ponta (onda 5)","item":"Fechamento e evidências","detalhe":"Evidências finais e conferência da cópia da orquestradora.","status":"Não iniciado","feitas":null,"previstas":null,"pct":0,"horas":null,"medida":"","inicio":"2027-01-12","conclusao":"2027-01-14","obs":""},{"id":"PI.1","fase":"Fase 2 · Tudo configurável pela central","frente":"PI · Implantação do código pela central","item":"Pacote congelado do código","detalhe":"Gerador do pacote de código a partir de uma versão aprovada do repositório.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-28","conclusao":"2026-11-29","obs":""},{"id":"PI.2","fase":"Fase 2 · Tudo configurável pela central","frente":"PI · Implantação do código pela central","item":"Leitura do pacote no Volume","detalhe":"A central lê o pacote do Volume e confere a assinatura (sha256) antes de montar.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-11-30","conclusao":"2026-12-01","obs":""},{"id":"PI.3","fase":"Fase 2 · Tudo configurável pela central","frente":"PI · Implantação do código pela central","item":"Implantar e reverter","detalhe":"Gestor ou Master implanta, reverte e vê a versão no ar; pasta de código gravável só pela central.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-03","conclusao":"2026-12-04","obs":""},{"id":"PI.4","fase":"Fase 2 · Tudo configurável pela central","frente":"PI · Implantação do código pela central","item":"Tela do código no ar","detalhe":"Tela do Master com a versão no ar, Atualizar e Reverter; chave pública em runtime; roteiro.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-05","conclusao":"2026-12-06","obs":""},{"id":"PI.5","fase":"Fase 2 · Tudo configurável pela central","frente":"PI · Implantação do código pela central","item":"Prova final do pacote","detalhe":"Destino real, ligação no boot, seção do Master e roteiro; 6 achados da revisão corrigidos.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-07","conclusao":"2026-12-08","obs":""},{"id":"UI.1","fase":"Fase 2 · Tudo configurável pela central","frente":"Interface da central (EMMA Orchestrator)","item":"Organização por papel","detalhe":"Nome EMMA Orchestrator na tela; abas Início, Gestão, Monitor e Configurações; cards com logo e nome; monitor a cada 10 min.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-09","conclusao":"2026-12-10","obs":""},{"id":"UI.2","fase":"Fase 2 · Tudo configurável pela central","frente":"Interface da central (EMMA Orchestrator)","item":"Janela do agente","detalhe":"Janela de configuração que cabe na tela: cabeçalho e rodapé fixos, menu lateral e conteúdo com rolagem própria.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-11","conclusao":"2026-12-12","obs":""},{"id":"UI.3","fase":"Fase 2 · Tudo configurável pela central","frente":"Interface da central (EMMA Orchestrator)","item":"Hierarquia das páginas","detalhe":"Menu principal, abas internas e ações com estilos distintos; menu lateral nas Configurações; ações alinhadas.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-13","conclusao":"2026-12-14","obs":""},{"id":"UI.4","fase":"Fase 2 · Tudo configurável pela central","frente":"Interface da central (EMMA Orchestrator)","item":"Ambiente de ensaio local completo","detalhe":"Central, E.M.M.A. e orquestradora rodando na máquina, com cofre em memória e modelo de teste, sem depender de terceiros.","status":"Concluído","feitas":null,"previstas":null,"pct":100,"horas":null,"medida":"","inicio":"2026-12-15","conclusao":"2026-12-16","obs":""}];

function renderEmmaImportButton() {
  const wrap = document.getElementById('emmaImportButtonWrap');
  if (!wrap) return;
  if (userProfile?.role !== 'admin') { wrap.innerHTML = ''; return; }
  const proj = getActiveProject();
  if (proj?.emmaImportedAt) {
    wrap.innerHTML = `<p class="modal-cfg-hint">Demandas EMMA Orchestrator importadas em ${new Date(proj.emmaImportedAt).toLocaleString('pt-BR')}.</p>
      <button class="btn" onclick="rebuildEmmaSprints()">🔧 Reconstruir Fases/Milestones/Sprints e relinkar tasks</button>
      <button class="btn btn-danger" onclick="runEmmaReplace()">🗑 Substituir demandas (planilha nova)</button>`;
    return;
  }
  wrap.innerHTML = `<button class="btn" onclick="runEmmaImport()">⇪ Importar demandas EMMA Orchestrator (planilha, uma vez)</button>`;
}
/* Repara um import já feito: a versão original do import só gravava
   Fases/Milestones/Sprints em localStorage (saveMilestonesLocal), sem
   empurrar pra nuvem (saveToCentralData) — então um reload numa sessão sem
   esse cache local perde essa árvore inteira (as tasks ficam intactas, numa
   subcoleção à parte). Esta função recria o que estiver faltando (reaproveita
   o que já existir, pelo nome) com as datas corrigidas — a Fase 1 só tem
   "Conclusão" na planilha, sem "Início", então várias Frentes "terminam" no
   mesmo dia e, sem o ajuste de computeEmmaSprintDates, a ordenação por data
   (usada na tela de Fases/Macro) embaralha a sequência natural das Sprints —
   e relinka cada task já existente (casando pelo título, que começa com o
   ID da planilha) pro Sprint certo, sem criar nenhuma task nova. */
window.rebuildEmmaSprints = async function() {
  if (!db) { alert('Firestore não configurado.'); return; }
  if (!confirm('Reconstruir Fases/Milestones/Sprints do EMMA Orchestrator e relinkar as tasks já importadas com o Sprint certo? (não cria nenhuma task nova)')) return;
  try {
    const faseNames = [...new Set(EMMA_IMPORT_DATA.map(r => r.fase))];
    faseNames.forEach(name => {
      if (!phases.find(p => p.name === name)) {
        phases.push({ id: 'phase_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name, color: MS_COLOR_POOL[phases.length % MS_COLOR_POOL.length], order: phases.length });
      }
    });

    const PERIOD_IMPORT_NAME = 'Execução';
    const sprintIdByFaseFrente = {};
    faseNames.forEach(faseName => {
      const phase = phases.find(p => p.name === faseName);
      let period = periods.find(p => p.phaseId === phase.id && p.name === PERIOD_IMPORT_NAME);
      if (!period) {
        period = { id: 'period_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name: PERIOD_IMPORT_NAME, color: phase.color, start: null, end: null, phaseId: phase.id };
        periods.push(period);
      }
      const sprintDates = computeEmmaSprintDates(faseName);
      // Mesmo reparo do emmaImportCore: o Milestone também precisa do
      // próprio start/end (pra aparecer no burn-up e no Acompanhamento).
      const allDates = Object.values(sprintDates);
      period.start = allDates.map(d => d.start).sort()[0] || null;
      period.end = allDates.map(d => d.end).sort().slice(-1)[0] || null;
      Object.keys(sprintDates).forEach(frenteName => {
        let sprint = internalMilestones.find(m => m.periodId === period.id && m.name === frenteName);
        const rows = EMMA_IMPORT_DATA.filter(r => r.fase === faseName && r.frente === frenteName);
        const allDone = rows.every(r => r.status === 'Concluído');
        if (!sprint) {
          sprint = {
            id: `ms_${Date.now()}_${Math.random().toString(36).slice(2,7)}`,
            name: frenteName, color: phase.color, periodId: period.id,
            start: sprintDates[frenteName].start, end: sprintDates[frenteName].end,
            status: allDone ? 'Concluída' : 'Andamento', history: '', issueIids: [],
          };
          internalMilestones.push(sprint);
        } else {
          sprint.start = sprintDates[frenteName].start;
          sprint.end = sprintDates[frenteName].end;
        }
        sprintIdByFaseFrente[faseName+'|'+frenteName] = sprint.id;
      });
    });
    saveMilestonesLocal();
    await saveToCentralData();

    // Relinka as tasks já existentes (título = "<id> — <item>") pro Sprint certo
    const rowById = {};
    EMMA_IMPORT_DATA.forEach(r => { rowById[r.id] = r; });
    const snap = await tasksCollection().get();
    let relinked = 0;
    for (const doc of snap.docs) {
      const title = doc.data().title || '';
      const rowId = title.split(' — ')[0].trim();
      const row = rowById[rowId];
      if (!row) continue;
      const sprintId = sprintIdByFaseFrente[row.fase+'|'+row.frente];
      if (sprintId && doc.data().internalMilestoneId !== sprintId) {
        await doc.ref.update({ internalMilestoneId: sprintId });
        relinked++;
      }
    }

    alert(`Hierarquia reconstruída e ${relinked} task(s) relinkada(s) ao Sprint certo.`);
    render();
  } catch(e) {
    console.error('Erro ao reconstruir hierarquia EMMA:', e);
    alert('Erro ao reconstruir — veja o console.');
  }
};
function nearestFibonacci(n) {
  if (!n) return 2;
  return FIBONACCI_WEIGHTS.reduce((best, w) => Math.abs(w - n) < Math.abs(best - n) ? w : best, FIBONACCI_WEIGHTS[0]);
}
function addDaysStr(dateStr, days) {
  const d = parseD(dateStr);
  d.setDate(d.getDate() + days);
  return fmt(d);
}
/* Calcula start/end de cada Sprint (Frente), ordenadas pela data real
   calculada de cada uma (não pela ordem das linhas na planilha — a versão
   mais recente veio com as Frentes da Fase 2 em ordem alfabética de código,
   tipo C1,C10,C2,C3..., então depender da ordem de aparição dava sequência
   errada). Dentro dessa ordenação por data, ainda empurra o start 1 dia pra
   frente quando duas Frentes empatariam na mesma data, só pra manter uma
   sequência estritamente crescente (a tela de Fases/Macro ordena Sprint por
   start). */
function computeEmmaSprintDates(faseName) {
  const frentesNaFase = [...new Set(EMMA_IMPORT_DATA.filter(r => r.fase === faseName).map(r => r.frente))];
  const withDates = frentesNaFase.map(frenteName => {
    const rows = EMMA_IMPORT_DATA.filter(r => r.fase === faseName && r.frente === frenteName);
    const dates = rows.map(r => r.inicio || r.conclusao).filter(Boolean).sort();
    return { frenteName, start: dates[0] || fmt(TODAY), end: dates[dates.length - 1] || (dates[0] || fmt(TODAY)) };
  }).sort((a, b) => a.start.localeCompare(b.start));

  const result = {};
  let prevStart = null;
  withDates.forEach(({ frenteName, start, end }) => {
    if (prevStart && start <= prevStart) start = addDaysStr(prevStart, 1);
    if (end < start) end = start;
    prevStart = start;
    result[frenteName] = { start, end };
  });
  return result;
}
/* Núcleo do import — cria Fases/Milestones/Sprints que estiverem faltando e
   todas as tasks da planilha. Reaproveitado tanto pelo primeiro import
   (runEmmaImport) quanto pela substituição completa (runEmmaReplace, que
   apaga tudo antes de chamar isso de novo). */
async function emmaImportCore() {
  // 1) Garante 1 Fase por valor distinto de "fase"
  const faseNames = [...new Set(EMMA_IMPORT_DATA.map(r => r.fase))];
  faseNames.forEach(name => {
    if (!phases.find(p => p.name === name)) {
      phases.push({ id: 'phase_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name, color: MS_COLOR_POOL[phases.length % MS_COLOR_POOL.length], order: phases.length });
    }
  });

  // 2) Garante 1 Milestone (period) por Fase e 1 Sprint por "Frente" dentro
  //    dela — a Frente da planilha já é o recorte natural de Sprint, não
  //    precisa achatar tudo num Sprint só (diferente do import do TDA).
  const PERIOD_IMPORT_NAME = 'Execução';
  const sprintIdByFaseFrente = {};
  faseNames.forEach(faseName => {
    const phase = phases.find(p => p.name === faseName);
    let period = periods.find(p => p.phaseId === phase.id && p.name === PERIOD_IMPORT_NAME);
    if (!period) {
      period = { id: 'period_'+Date.now()+'_'+Math.random().toString(36).slice(2,7), name: PERIOD_IMPORT_NAME, color: phase.color, start: null, end: null, phaseId: phase.id };
      periods.push(period);
    }
    const sprintDates = computeEmmaSprintDates(faseName);
    // O Milestone (period) precisa do próprio start/end pra aparecer como
    // faixa colorida no burn-up e pra entrar na busca do Milestone "atual"
    // do Acompanhamento — sem isso ele cobre as Sprints mas fica sem
    // intervalo de datas dele mesmo.
    const allDates = Object.values(sprintDates);
    period.start = allDates.map(d => d.start).sort()[0] || null;
    period.end = allDates.map(d => d.end).sort().slice(-1)[0] || null;
    Object.keys(sprintDates).forEach(frenteName => {
      let sprint = internalMilestones.find(m => m.periodId === period.id && m.name === frenteName);
      if (!sprint) {
        const rows = EMMA_IMPORT_DATA.filter(r => r.fase === faseName && r.frente === frenteName);
        const allDone = rows.every(r => r.status === 'Concluído');
        sprint = {
          id: `ms_${Date.now()}_${Math.random().toString(36).slice(2,7)}`,
          name: frenteName, color: phase.color, periodId: period.id,
          start: sprintDates[frenteName].start, end: sprintDates[frenteName].end,
          status: allDone ? 'Concluída' : 'Andamento', history: '', issueIids: [],
        };
        internalMilestones.push(sprint);
      }
      sprintIdByFaseFrente[faseName+'|'+frenteName] = sprint.id;
    });
  });
  saveMilestonesLocal();
  await saveToCentralData();

  // 3) Cria as tasks
  const cols = getProjectColumns();
  const doneCol  = cols.find(c => c.isDoneColumn) || cols[cols.length-1];
  const others   = cols.filter(c => c !== doneCol);
  const todoCol  = others[0] || doneCol;
  const doingCol = others[1] || todoCol;
  const STATUS_TO_COLUMN = { 'Concluído': doneCol, 'Em andamento': doingCol, 'Não iniciado': todoCol, 'Bloqueado': todoCol };
  const STATUS_TO_FIELD  = { 'Concluído': 'Concluída', 'Em andamento': 'Andamento', 'Não iniciado': 'Não iniciada', 'Bloqueado': 'Aguardando' };

  let imported = 0;
  for (const row of EMMA_IMPORT_DATA) {
    const col = STATUS_TO_COLUMN[row.status] || todoCol;
    // "% conclusão" já vem calculado e preciso na planilha nova.
    const pct = row.status === 'Concluído' ? 100 : (row.pct ?? 0);
    const comments = [row.medida, row.obs].filter(Boolean).join(' — ');
    const taskId = await createTask({
      title: `${row.id} — ${row.item}`,
      description: row.detalhe || '',
      comments,
      start: row.inicio || row.conclusao || null,
      end: row.conclusao || null,
      points: nearestFibonacci(row.horas),
      status: STATUS_TO_FIELD[row.status] || 'Não iniciada',
      pct,
      priority: 'Média', impact: 'Médio',
      columnId: col.id,
      internalMilestoneId: sprintIdByFaseFrente[row.fase+'|'+row.frente],
    });
    if (!taskId) continue;
    // Corrige createdAt/completedAt pras datas reais da planilha — sem
    // isso as tasks apareceriam criadas/concluídas "hoje" no burn-up.
    const patch = {};
    const createdSrc = row.inicio || row.conclusao;
    if (createdSrc) patch.createdAt = firebase.firestore.Timestamp.fromDate(parseD(createdSrc));
    if (row.status === 'Concluído' && row.conclusao) patch.completedAt = firebase.firestore.Timestamp.fromDate(parseD(row.conclusao));
    if (Object.keys(patch).length) await tasksCollection().doc(taskId).update(patch);
    imported++;
  }

  const idxProj = projects.findIndex(p => p.id === activeProjectId);
  projects[idxProj] = { ...projects[idxProj], emmaImportedAt: new Date().toISOString() };
  saveProjectsLocal();
  return { imported, faseCount: faseNames.length };
}

window.runEmmaImport = async function() {
  if (!db) { alert('Firestore não configurado.'); return; }
  const idxProjCheck = projects.findIndex(p => p.id === activeProjectId);
  if (idxProjCheck === -1) { alert('Nenhum projeto ativo.'); return; }
  if (!confirm(`Importar as ${EMMA_IMPORT_DATA.length} demandas da planilha EMMA Orchestrator pro projeto ativo ("${getActiveProject()?.name}")? Confirme que esse é o projeto certo antes de continuar.`)) return;
  try {
    const { imported, faseCount } = await emmaImportCore();
    alert(`Import concluído: ${imported} task(s), ${faseCount} fase(s).`);
    renderEmmaImportButton();
  } catch(e) {
    console.error('Erro no import das demandas EMMA:', e);
    alert('Erro no import — veja o console.');
  }
};

/* Substituição completa: apaga as tasks e a hierarquia (Fases/Milestones/
   Sprints) atuais do projeto ativo e reimporta do zero com o conteúdo mais
   recente de EMMA_IMPORT_DATA — usado quando a planilha vem com uma nova
   versão (replanejamento geral, não só itens novos). Ação destrutiva e
   irreversível no Firestore, por isso o confirm() explica o que vai sumir. */
window.runEmmaReplace = async function() {
  if (!db) { alert('Firestore não configurado.'); return; }
  const idxProjCheck = projects.findIndex(p => p.id === activeProjectId);
  if (idxProjCheck === -1) { alert('Nenhum projeto ativo.'); return; }
  if (!confirm(`Isso vai APAGAR as tasks e a hierarquia (Fases/Milestones/Sprints) atuais do projeto ativo ("${getActiveProject()?.name}") e recriar tudo com a planilha nova (${EMMA_IMPORT_DATA.length} demandas). Essa ação não pode ser desfeita. Confirma?`)) return;
  try {
    const snap = await tasksCollection().get();
    for (const doc of snap.docs) await doc.ref.delete();
    phases = []; periods = []; internalMilestones = [];
    saveMilestonesLocal();
    await saveToCentralData();

    const { imported, faseCount } = await emmaImportCore();
    alert(`Substituição concluída: ${imported} task(s) recriada(s), ${faseCount} fase(s).`);
    renderEmmaImportButton();
  } catch(e) {
    console.error('Erro ao substituir demandas EMMA:', e);
    alert('Erro ao substituir — veja o console.');
  }
};

/* ─── INIT ──────────────────────────────────────────────────────────────── */

async function loadGlobalFirebaseConfig() {
  const apiCfg = window.__API_CONFIG__ || {};
  let fileCfg = null;
  try {
    const resp = await fetch(`config.json?t=${Date.now()}`);
    if (resp.ok) fileCfg = await resp.json();
  } catch(e) {}
  return (fileCfg?.firebaseConfig?.apiKey && fileCfg.firebaseConfig.apiKey !== 'SUA_API_KEY')
    ? fileCfg.firebaseConfig
    : (apiCfg?.firebaseConfig?.apiKey && apiCfg.firebaseConfig.apiKey !== 'SUA_API_KEY')
      ? apiCfg.firebaseConfig : null;
}

async function inicializarModoExterno() {
  const fCfg = await loadGlobalFirebaseConfig();
  initFirebase(fCfg);

  showAuthCheckingUI();

  if (!firebase.apps.length) {
    showPendingUI({
      icon: '!',
      title: 'Configuração indisponível',
      message: 'Não foi possível validar seu acesso ao módulo externo.\n\nConfira a configuração do Firebase antes de liberar essa visão.'
    });
    return;
  }

  firebase.auth().onAuthStateChanged(async (user) => {
    if (!user) {
      showLoginUI();
      document.getElementById('userWidget').style.display = 'none';
      return;
    }

    currentUser = user;
    userProfile = await loadUserProfile(user);
    updateUserWidget(user, userProfile);

    if (!userProfile || userProfile.role === 'pending') {
      showPendingUI();
      return;
    }

    if (!hasExternalAccess(userProfile)) {
      showPendingUI({
        icon: '🔒',
        title: 'Módulo não liberado',
        message: 'Seu usuário já está aprovado, mas a Visão externa ainda não foi liberada para você.\n\nPeça para um administrador marcar o módulo nas suas permissões.'
      });
      return;
    }

    showExternalUI();
    loadProjectsLocal();
    loadMilestonesLocal();

    const gotFromCloud = await loadProjectsFromCloud();
    if (!gotFromCloud && projects.length) await saveProjectsToCloud();

    applyUserPermissions(userProfile);

    if (!activeProjectId && projects.length) activeProjectId = projects[0].id;

    if (!projects.length) {
      allIssues = [];
      internalMilestones = [];
      setExternalStatus('Nenhum projeto liberado');
      renderExternalView();
      return;
    }

    await loadCentralData();
    updateProjectBadge();
    setExternalStatus('Atualizado em tempo real');
    subscribeTasks();
  });
}

/* Registra event listeners dos filtros — chamado uma vez após o auth */
function setupFilterListeners() {
  ['filterSearch','filterStatus','filterFrom','filterTo'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.addEventListener('input',render);
  });
  ['filterState','filterPriority','filterMine'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.addEventListener('change',render);
  });
  ['macroFrom','macroTo'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.addEventListener('input',refreshMacroArea);
  });
}

/* Inicializa o Firebase (Auth + Firestore) e registra o listener de sessão */
async function inicializarApp() {

  // 1) Descobre a config global do Firebase e inicializa SDK
  let apiCfg = window.__API_CONFIG__ || null;
  let fileCfg = null;
  try {
    const resp = await fetch(`config.json?t=${Date.now()}`);
    if (resp.ok) fileCfg = await resp.json();
  } catch(e) {}
  const globalFirebaseCfg =
    (fileCfg?.firebaseConfig?.apiKey && fileCfg.firebaseConfig.apiKey !== 'SUA_API_KEY')
      ? fileCfg.firebaseConfig
      : (apiCfg?.firebaseConfig?.apiKey && apiCfg.firebaseConfig.apiKey !== 'SUA_API_KEY')
        ? apiCfg.firebaseConfig : null;

  initFirebase(globalFirebaseCfg);

  // 2) Aguarda o Firebase restaurar a sessão antes de decidir qual tela exibir
  showAuthCheckingUI();

  // 3) Observa mudanças de autenticação — Firebase mantém a sessão automaticamente
  firebase.auth().onAuthStateChanged(async (user) => {
    if (!user) {
      // Sem sessão ativa — mostra tela de login e limpa estado
      showLoginUI();
      document.getElementById('userWidget').style.display = 'none';
      return;
    }

    // Sessão ativa — carrega perfil do usuário
    currentUser = user;
    userProfile = await loadUserProfile(user);

    if (!userProfile || userProfile.role === 'pending') {
      // Usuário ainda não aprovado
      updateUserWidget(user, userProfile);
      showPendingUI();
      return;
    }

    // Usuário aprovado (role == 'user' ou 'admin') — inicia o app
    showAppUI();
    updateUserWidget(user, userProfile);

    // 4) Carrega projetos (local → nuvem) e aplica permissões
    loadProjectsLocal();
    loadMilestonesLocal();

    const gotFromCloud = await loadProjectsFromCloud();

    // Primeiro uso: nenhum projeto ainda — cria um Kanban padrão
    if (!projects.length) {
      const id = 'proj_' + Date.now();
      projects = [{ id, name: 'Principal', firebaseConfig: globalFirebaseCfg, kanbanColumns: DEFAULT_KANBAN_COLUMNS.map(c=>({...c})) }];
      activeProjectId = id;
    } else if (!activeProjectId) {
      activeProjectId = projects[0].id;
    }

    const projFirebase = getActiveProject()?.firebaseConfig || globalFirebaseCfg;
    if (projFirebase !== globalFirebaseCfg) initFirebase(projFirebase);

    if (!gotFromCloud) await saveProjectsToCloud();
    else saveProjectsLocalRaw();

    // 5) Aplica filtro de projetos por permissão do usuário
    applyUserPermissions(userProfile);

    await loadCentralData();

    renderProjectSelector();
    updateProjectBadge();
    subscribeTasks();

    switchView('acompanhamento');
    setupFilterListeners();
  });
}

// Suporte a Enter nos campos de login
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const loginVisible    = document.getElementById('formLogin')?.style.display !== 'none'
                          && document.getElementById('loginScreen')?.style.display !== 'none';
  const registerVisible = document.getElementById('formRegister')?.style.display !== 'none'
                          && document.getElementById('loginScreen')?.style.display !== 'none';
  if (loginVisible)    window.doLogin();
  if (registerVisible) window.doRegister();
});

applyTheme(getPreferredTheme());
if (IS_EXTERNAL_MODE) {
  inicializarModoExterno();
} else {
  inicializarApp();
}

