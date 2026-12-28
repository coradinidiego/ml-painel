/**
 * Login do painel (usuário + senha) — sem dependências externas.
 *
 *  - Usuários ficam em DATA_DIR/usuarios.json (senhas com scrypt + salt).
 *  - Primeiro acesso na nuvem: defina ADMIN_EMAIL e ADMIN_SENHA nas variáveis de ambiente.
 *  - Sem usuários e sem ADMIN_EMAIL (ex.: no Mac) o login fica desligado, como antes.
 *  - Sessão: cookie assinado (HMAC) com validade de 30 dias.
 *
 *  Rotas: /login  /logout  /conta (usuários, senha, envio de planilhas/arquivos de dados)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const DATA = require('./dados');

const ARQ_USU = path.join(DATA, 'usuarios.json');
const INTERNO = crypto.randomBytes(24).toString('hex');   // segredo das chamadas internas (não sai do processo)
const DIAS_SESSAO = 30;

// ─── Usuários ──────────────────────────────────────────────────────────────
function lerUsuarios() { try { return JSON.parse(fs.readFileSync(ARQ_USU)); } catch (e) { return []; } }
function salvarUsuarios(u) { fs.writeFileSync(ARQ_USU, JSON.stringify(u, null, 2)); }
function hash(senha, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(senha), salt, 64).toString('hex') };
}
function confere(u, senha) {
  const h = crypto.scryptSync(String(senha), u.salt, 64);
  return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'));
}
const normEmail = e => String(e || '').trim().toLowerCase();

function bootstrap() {
  const adminEmail = normEmail(process.env.ADMIN_EMAIL);
  let u = lerUsuarios();
  if (adminEmail && !u.find(x => x.email === adminEmail)) {
    if (!process.env.ADMIN_SENHA) { console.warn('[auth] ADMIN_EMAIL definido sem ADMIN_SENHA — admin não criado'); }
    else {
      u.push({ email: adminEmail, nome: 'Administrador', admin: true, criadoEm: new Date().toISOString(), ...hash(process.env.ADMIN_SENHA) });
      salvarUsuarios(u);
      console.log('[auth] administrador criado:', adminEmail);
    }
  }
  return u;
}
const ativo = () => lerUsuarios().length > 0;

// ─── Perfis de acesso ──────────────────────────────────────────────────────
// admin: tudo · completo: todas as abas, menos a Apuração (apuração, DRE, lançamentos, relatório diário)
const perfil = u => !u ? 'admin' : u.admin ? 'admin' : (u.perfil || 'completo');
const NOME_PERFIL = { admin: 'Administrador', completo: 'Completo (sem Apuração)' };
const BLOQ_COMPLETO = /^\/(apuracao-bling|apuracao-progress|apuracao-tiny|apuracao-mkt|despesas|relatorio\/diario)(\/|\.|$)/;
const podeAcessar = (u, caminho) => perfil(u) === 'admin' || !BLOQ_COMPLETO.test(caminho);

// ─── Log de acessos ────────────────────────────────────────────────────────
// logins.json: entradas e tentativas (últimas 2000) · acessos.json: último uso do painel por usuário
const ARQ_LOG = path.join(DATA, 'logins.json'), ARQ_ACESSO = path.join(DATA, 'acessos.json');
const lerJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
function registrarLogin(req, email, ok, motivo) {
  try {
    const L = lerJ(ARQ_LOG, []);
    L.push({ quando: new Date().toISOString(), email, ok, motivo: motivo || undefined, ip: req.ip, navegador: String(req.headers['user-agent'] || '').slice(0, 160) });
    fs.writeFileSync(ARQ_LOG, JSON.stringify(L.slice(-2000)));
  } catch (e) { console.warn('[auth] log de login:', e.message); }
}
const ultimoAcesso = lerJ(ARQ_ACESSO, {});
let _gravarAcesso = null;
function marcarAcesso(req, u) {
  const agora = Date.now(), a = ultimoAcesso[u.email];
  if (a && agora - Date.parse(a.quando) < 5 * 60e3) return;   // atualiza no máximo a cada 5 min
  ultimoAcesso[u.email] = { quando: new Date(agora).toISOString(), ip: req.ip };
  clearTimeout(_gravarAcesso); _gravarAcesso = setTimeout(() => { try { fs.writeFileSync(ARQ_ACESSO, JSON.stringify(ultimoAcesso)); } catch (e) {} }, 2000);
}
const dataBR = iso => iso ? new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const navCurto = ua => { ua = String(ua || ''); const so = /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Mac OS/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : ''; const nv = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : ''; return [nv, so].filter(Boolean).join(' · ') || ua.slice(0, 40); };

// ─── Chave da TV (acesso só à tela /tv, sem login) ─────────────────────────
const ARQ_TV = path.join(DATA, 'tv_chave.txt');
function chaveTv(nova = false) {
  if (!nova) { try { const k = fs.readFileSync(ARQ_TV, 'utf8').trim(); if (k) return k; } catch (e) {} }
  const k = crypto.randomBytes(18).toString('base64url'); fs.writeFileSync(ARQ_TV, k, { mode: 0o600 }); return k;
}
function acessoTv(req, res) {
  if (!(req.path === '/tv' || req.path === '/tv/' || req.path === '/tv/dados' || req.path.startsWith('/tv/fontes/') || req.path.startsWith('/tv/marca/') || req.path.startsWith('/logo/'))) return false;
  const k = chaveTv(), q = String(req.query.chave || '');
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)painel_tv=([^;]+)/);
  const igual = v => v && v.length === k.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(k));
  if (igual(q)) { res.setHeader('Set-Cookie', `painel_tv=${k}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${400 * 86400}${req.secure ? '; Secure' : ''}`); return true; }
  return igual(m && m[1]);
}

// ─── Sessão (cookie assinado) ──────────────────────────────────────────────
function segredo() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(DATA, '.session_secret');
  try { return fs.readFileSync(f, 'utf8'); } catch (e) {}
  const s = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, s, { mode: 0o600 }); return s;
}
const assinar = v => crypto.createHmac('sha256', segredo()).update(v).digest('base64url');
function criarCookie(email) {
  const v = Buffer.from(JSON.stringify({ e: email, x: Date.now() + DIAS_SESSAO * 864e5 })).toString('base64url');
  return v + '.' + assinar(v);
}
function lerCookie(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)painel_sess=([^;]+)/);
  if (!m) return null;
  const [v, sig] = m[1].split('.');
  if (!v || !sig) return null;
  const esperado = assinar(v);
  if (sig.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  try {
    const d = JSON.parse(Buffer.from(v, 'base64url').toString());
    if (d.x < Date.now()) return null;
    return lerUsuarios().find(u => u.email === d.e) || null; // usuário removido perde acesso na hora
  } catch (e) { return null; }
}
function setCookie(req, res, valor, maxAgeSeg) {
  const seguro = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `painel_sess=${valor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeg}${seguro}`);
}

// ─── Proteção contra tentativas repetidas ──────────────────────────────────
const tentativas = new Map(); // ip -> {n, ate}
function bloqueado(ip) { const t = tentativas.get(ip); return t && t.n >= 10 && t.ate > Date.now(); }
function falhou(ip) { const t = tentativas.get(ip) || { n: 0, ate: 0 }; if (t.ate < Date.now()) t.n = 0; t.n++; t.ate = Date.now() + 15 * 60e3; tentativas.set(ip, t); falhouFaixa(ip); }
// Robôs trocam de IP dentro da mesma faixa (ex.: 152.233.x.x): 8 erros da mesma faixa em 1 hora bloqueiam a faixa por 24 horas
// (só a tela de login; quem já está logado continua usando normalmente) e avisa no Telegram uma vez.
const faixas = new Map(); // a.b -> {n, desde, ate, avisado}
const faixaDe = ip => { const m = String(ip || '').replace(/^::ffff:/, '').match(/^(\d+)\.(\d+)\./); return m ? m[1] + '.' + m[2] : null; };
function faixaBloqueada(ip) { const f = faixas.get(faixaDe(ip)); return !!(f && f.ate > Date.now()); }
function falhouFaixa(ip) {
  const k = faixaDe(ip); if (!k) return;
  const f = faixas.get(k) || { n: 0, desde: Date.now(), ate: 0, avisado: false };
  if (Date.now() - f.desde > 3600e3 && !(f.ate > Date.now())) { f.n = 0; f.desde = Date.now(); }
  f.n++;
  if (f.n >= 8 && !(f.ate > Date.now())) {
    f.ate = Date.now() + 24 * 3600e3;
    console.warn(`[auth] faixa ${k}.x.x bloqueada por 24 h (${f.n} tentativas de login erradas)`);
    if (!f.avisado) { f.avisado = true; try { require('./telegram').sendTelegram(`🔒 Painel: ${f.n} tentativas de login erradas vindas da faixa ${k}.x.x em menos de 1 hora (provável robô). Faixa bloqueada por 24 horas; ninguém entrou.`); } catch (e) {} }
  }
  faixas.set(k, f);
}

// ─── Páginas ───────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = `*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f0f2f5;color:#1a1a2e}
.top{background:#0d1b2a;color:white;padding:14px 24px;display:flex;align-items:center;gap:12px}.top a{color:#ffd60a;text-decoration:none;font-size:13px}
.box{background:white;border:1px solid #e6e6e6;border-radius:12px;padding:22px 24px;margin:0 auto 16px;max-width:760px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:0 0 12px}p.s{color:#777;font-size:13px;margin:0 0 16px}
label{font-size:12px;color:#666;display:block;margin:10px 0 4px}input,select{width:100%;padding:10px 12px;border:1px solid #ddd;border-radius:8px;font-size:14px}
button{padding:10px 18px;border:none;border-radius:8px;background:#0d1b2a;color:white;font-weight:600;font-size:14px;cursor:pointer;margin-top:14px}
button.del{background:#c62828;padding:6px 12px;font-size:12px;margin:0}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:8px;border-bottom:1px solid #f0f0f0;text-align:left}
.msg{padding:10px 14px;border-radius:8px;margin-bottom:14px;font-size:13px}.ok{background:#e8f5e9;color:#2e7d32}.err{background:#ffebee;color:#c62828}
.row{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px}@media(max-width:640px){.row{grid-template-columns:1fr}}`;

function paginaLogin(erro, next) {
  const empresas = [['zagodini', 'Zagodini'], ['mae', 'Com Amor de Mãe'], ['lufe', 'Lufe Casa & Decoração']];
  const mkts = [['ml', 'Mercado Livre'], ['amazon', 'Amazon'], ['shopee', 'Shopee'], ['shein', 'Shein'], ['tiktok', 'TikTok Shop']];
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Painel — Entrar</title><meta name="theme-color" content="#171a20">
<style>
@font-face{font-family:"Barlow Condensed";font-weight:700;font-display:swap;src:url(/tv/fontes/barlow-condensed-latin-700-normal.woff2) format("woff2")}
@font-face{font-family:"Barlow Condensed";font-weight:800;font-display:swap;src:url(/tv/fontes/barlow-condensed-latin-800-normal.woff2) format("woff2")}
@font-face{font-family:"Barlow";font-weight:500;font-display:swap;src:url(/tv/fontes/barlow-latin-500-normal.woff2) format("woff2")}
@font-face{font-family:"Barlow";font-weight:600;font-display:swap;src:url(/tv/fontes/barlow-latin-600-normal.woff2) format("woff2")}
@font-face{font-family:"Barlow";font-weight:700;font-display:swap;src:url(/tv/fontes/barlow-latin-700-normal.woff2) format("woff2")}
:root{--fundo:#171a20;--placa:#20242c;--placa2:#272c36;--linha:#363d4b;--texto:#f1f3f6;--apagado:#8d96a6;--ok:#4fd6a4;--erro:#ff5d6e}
*{box-sizing:border-box;margin:0;padding:0}
body{min-height:100vh;display:grid;place-items:center;padding:24px 16px;font-family:Barlow,system-ui,-apple-system,sans-serif;color:var(--texto);
  background:radial-gradient(90vw 60vw at 15% -10%,#252b35 0%,transparent 60%),radial-gradient(70vw 50vw at 110% 120%,#1d2a27 0%,transparent 55%),var(--fundo)}
.caixa{width:100%;max-width:900px;display:grid;grid-template-columns:1.1fr 1fr;background:var(--placa);border-radius:20px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.45)}
.lado{position:relative;padding:44px 40px;display:flex;flex-direction:column;gap:30px;background:linear-gradient(160deg,#232833,#1b1f27)}
.lado::after{content:"";position:absolute;left:0;right:0;bottom:0;height:5px;background:linear-gradient(90deg,#ffe600 0 20%,#ff9900 20% 40%,#ee4d2d 40% 60%,#d9d9d9 60% 80%,#25f4ee 80%)}
h1{font-family:"Barlow Condensed","Arial Narrow",sans-serif;font-weight:800;font-size:44px;line-height:.95;letter-spacing:.005em}
.lado p{color:var(--apagado);font-size:15px;line-height:1.45;max-width:30ch}
.emps{display:flex;flex-direction:column;gap:12px}
.emp{display:flex;align-items:center;gap:14px;font-weight:600;font-size:15px}
.emp img{width:46px;height:46px;border-radius:12px;background:#fff;object-fit:contain;padding:3px;flex:none}
.mkts{margin-top:auto;display:flex;gap:10px;align-items:center}
.mkts img{width:30px;height:30px;border-radius:8px;background:#fff;object-fit:contain;padding:2px;opacity:.9}
.mkts span{color:var(--apagado);font-size:13px;margin-left:4px}
form{padding:44px 40px;display:flex;flex-direction:column;justify-content:center;gap:6px}
form h2{font-family:"Barlow Condensed","Arial Narrow",sans-serif;font-weight:700;font-size:30px;margin-bottom:4px}
form .s{color:var(--apagado);font-size:14px;margin-bottom:18px}
label{font-size:13px;font-weight:600;color:#c3cad6;margin-top:10px}
.campo{position:relative}
input{width:100%;padding:13px 14px;border:1px solid var(--linha);border-radius:10px;background:var(--fundo);color:var(--texto);font:inherit;font-size:15px;transition:border-color .15s,box-shadow .15s}
input::placeholder{color:#5f6878}
input:focus{outline:none;border-color:var(--ok);box-shadow:0 0 0 3px rgba(79,214,164,.18)}
.ver{position:absolute;right:8px;top:50%;transform:translateY(-50%);background:none;border:0;color:var(--apagado);font:inherit;font-size:13px;font-weight:600;padding:6px 8px;cursor:pointer;border-radius:6px}
.ver:hover,.ver:focus-visible{color:var(--texto);outline:none;background:var(--placa2)}
button.entrar{margin-top:22px;padding:14px;border:0;border-radius:10px;background:var(--ok);color:#0f1a16;font:inherit;font-size:16px;font-weight:700;cursor:pointer;transition:filter .15s}
button.entrar:hover{filter:brightness(1.08)}
button.entrar:focus-visible{outline:3px solid #fff;outline-offset:2px}
.msg{display:flex;gap:8px;align-items:flex-start;padding:11px 13px;border-radius:10px;background:rgba(255,93,110,.12);border:1px solid rgba(255,93,110,.35);color:#ffb3bc;font-size:14px;margin-bottom:6px}
.rodape{margin-top:18px;color:#5f6878;font-size:12px}
@media (max-width:760px){
  .caixa{grid-template-columns:1fr;max-width:440px}
  .lado{padding:28px 26px 30px;gap:18px}
  h1{font-size:34px}
  .lado p,.mkts{display:none}
  .emps{flex-direction:row;gap:10px}
  .emp span{display:none}
  form{padding:28px 26px 32px}
}
</style></head>
<body><main class="caixa">
  <section class="lado">
    <h1>Painel de<br>marketplaces</h1>
    <p>Vendas, promoções, estoque e expedição das três lojas num lugar só.</p>
    <div class="emps">${empresas.map(([k, n]) => `<div class="emp"><img src="/logo/${k}" alt="" onerror="this.style.visibility='hidden'"><span>${esc(n)}</span></div>`).join('')}</div>
    <div class="mkts">${mkts.map(([k, n]) => `<img src="/tv/marca/${k}" alt="${esc(n)}" title="${esc(n)}" onerror="this.remove()">`).join('')}</div>
  </section>
  <form method="post" action="/login" autocomplete="on">
    <h2>Entrar</h2>
    <p class="s">Use o e-mail e a senha que o administrador cadastrou.</p>
    ${erro ? `<div class="msg" role="alert">⚠ ${esc(erro)}</div>` : ''}
    <input type="hidden" name="next" value="${esc(next || '/')}">
    <label for="email">E-mail</label>
    <input id="email" name="email" type="email" inputmode="email" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="voce@empresa.com.br" required autofocus>
    <label for="senha">Senha</label>
    <div class="campo"><input id="senha" name="senha" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" required style="padding-right:70px">
      <button type="button" class="ver" aria-controls="senha" onclick="const s=document.getElementById('senha');const v=s.type==='password';s.type=v?'text':'password';this.textContent=v?'Ocultar':'Mostrar'">Mostrar</button></div>
    <button class="entrar">Entrar</button>
    <p class="rodape">Esqueceu a senha? Peça para o administrador cadastrar uma nova.</p>
  </form>
</main></body></html>`;
}

const ARQUIVOS_DADOS = {
  'Precificacao Nova.xlsx': 'Planilha de custos — Magazine Lufe',
  'Precificacao Comercial Zagodini.xlsx': 'Planilha de custos — Zagodini (apuração Bling)',
  'Precificacao Atelie Com S2 de Mãe.xlsx': 'Planilha de custos — Com Amor de Mãe (apuração Bling)',
  'precificacao_zagodini.xlsx': 'Planilha Zagodini (apuração Amazon por upload)',
  'precificacao_camae.xlsx': 'Planilha Com Amor de Mãe (apuração Amazon por upload)',
  'tokens.json': 'Tokens Mercado Livre (migração)',
  'bling_tokens.json': 'Tokens Bling (migração)',
  'shopee_tokens.json': 'Tokens Shopee (migração)',
  'notificadas.json': 'Perguntas já notificadas no Telegram (migração)',
  'impostos.json': 'Alíquotas Bling (migração)',
  'custo_por_sku.json': 'Custos por SKU Bling (migração)',
  'fixo_por_sku.json': 'Custo fixo por SKU Bling (migração)',
  'tiny_lufe_config.json': 'Config apuração LUFE (migração)',
  'apuracao_cache/tiny_lufe_pedidos.json': 'Pedidos já baixados do Tiny (migração)',
};

function paginaConta(u, msg, hostBase = '') {
  const usuarios = lerUsuarios();
  const quando = f => { try { return new Date(fs.statSync(path.join(DATA, f)).mtimeMs).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }); } catch (e) { return '—'; } };
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Painel — Conta</title><style>${css}</style></head><body>
  <div class="top"><b>⚙️ Conta e configurações</b><span style="flex:1"></span><span style="font-size:13px;opacity:.8">${esc(u.email)}</span><a href="/painel.html">← Voltar ao painel</a><a href="/logout">Sair</a></div>
  <div style="padding:20px 16px">
  ${msg ? `<div class="box" style="padding:0;border:none;background:none"><div class="msg ${msg.tipo}">${esc(msg.texto)}</div></div>` : ''}

  <div class="box"><h2>📤 Enviar planilha ou arquivo de dados</h2>
  <p class="s">Atualize aqui as planilhas de custo. Depois de enviar as planilhas do Bling, clique em <b>Atualizar</b> na aba Apuração para recarregar os custos.</p>
  <form method="post" action="/conta/upload" enctype="multipart/form-data">
    <label>Qual arquivo</label><select name="destino">${Object.entries(ARQUIVOS_DADOS).map(([k, v]) => `<option value="${esc(k)}">${esc(v)} — ${esc(k)} (atual: ${quando(k)})</option>`).join('')}</select>
    <label>Arquivo</label><input type="file" name="arquivo" id="up-arq" required>
    <div id="up-aviso" style="font-size:12px;margin-top:6px;color:#2e7d32"></div>
    <button>Enviar</button></form>
  <script>
  // Seleciona sozinho o destino certo pelo nome do arquivo escolhido
  document.getElementById('up-arq').addEventListener('change', e => {
    const f = e.target.files[0]; if (!f) return;
    const sel = document.querySelector('select[name=destino]'), aviso = document.getElementById('up-aviso');
    const nome = f.name.normalize('NFC').toLowerCase();
    const op = [...sel.options].find(o => o.value.split('/').pop().normalize('NFC').toLowerCase() === nome);
    if (op) { sel.value = op.value; aviso.style.color = '#2e7d32'; aviso.textContent = '✔ Destino ajustado automaticamente: ' + op.value; }
    else { aviso.style.color = '#c62828'; aviso.textContent = 'Nome de arquivo não reconhecido — confira o destino no menu acima.'; }
  });
  </script></div>

  ${u.admin ? `<div class="box"><h2>👥 Usuários</h2><p class="s"><b>Administrador</b>: tudo. <b>Completo</b>: todas as abas, menos a Apuração (apuração, DRE, lançamentos e relatório diário).</p>
  <table><tr><th>Nome</th><th>E-mail</th><th>Perfil</th><th>Último acesso</th><th></th></tr>${usuarios.map(x => `<tr><td>${esc(x.nome)}</td><td>${esc(x.email)}</td><td>${esc(NOME_PERFIL[perfil(x)] || perfil(x))}</td><td style="white-space:nowrap">${esc(dataBR(ultimoAcesso[x.email]?.quando))}</td><td style="text-align:right;white-space:nowrap">${x.email === u.email ? '' : `<form method="post" action="/conta/admin" style="margin:0 6px 0 0;display:inline" onsubmit="return confirm('${x.admin ? 'Tirar o acesso de administrador de' : 'Tornar administrador:'} ${esc(x.email)}?')"><input type="hidden" name="email" value="${esc(x.email)}"><input type="hidden" name="admin" value="${x.admin ? '0' : '1'}"><button type="submit" style="width:auto;padding:4px 10px;font-size:12px">${x.admin ? 'Tirar admin' : 'Tornar admin'}</button></form><form method="post" action="/conta/remover" style="margin:0;display:inline" onsubmit="return confirm('Remover ${esc(x.email)}?')"><input type="hidden" name="email" value="${esc(x.email)}"><button class="del">Remover</button></form>`}</td></tr>`).join('')}</table>
  <form method="post" action="/conta/usuarios" style="margin-top:12px"><div class="row">
    <div><label>Nome</label><input name="nome" required></div><div><label>E-mail</label><input name="email" type="email" required></div><div><label>Senha inicial</label><input name="senha" type="text" minlength="8" required></div></div>
    <button>Adicionar usuário</button></form></div>` : ''}

  ${u.admin ? (() => { const L = lerJ(ARQ_LOG, []).slice(-150).reverse(); const nomes = Object.fromEntries(usuarios.map(x => [x.email, x.nome]));
    return `<div class="box"><h2>🕑 Log de logins</h2><p class="s">Últimas ${L.length} entradas no painel (com senha certa e tentativas erradas). O login vale por ${DIAS_SESSAO} dias no mesmo navegador; o uso do dia a dia aparece em "Último acesso" acima.</p>
    ${L.length ? `<div style="max-height:420px;overflow:auto"><table><tr><th>Quando</th><th>Usuário</th><th>Resultado</th><th>Aparelho</th><th>IP</th></tr>${L.map(x => `<tr><td style="white-space:nowrap">${esc(dataBR(x.quando))}</td><td>${esc(nomes[x.email] || x.email)}</td><td style="color:${x.ok ? '#2e7d32' : '#c62828'}">${x.ok ? 'entrou' : esc(x.motivo || 'senha errada')}</td><td>${esc(navCurto(x.navegador))}</td><td style="color:#999">${esc(x.ip || '')}</td></tr>`).join('')}</table></div>` : '<p class="s">Nenhum login registrado ainda (o registro começou agora).</p>'}</div>`; })() : ''}

  ${u.admin ? `<div class="box"><h2>📺 Painel da TV</h2><p class="s">Abra este link uma vez no navegador da TV — ela fica com acesso só à tela de expedição, sem precisar de senha. Não compartilhe fora da empresa.</p>
  <input readonly value="${esc(hostBase)}/tv?chave=${esc(chaveTv())}" onclick="this.select()" style="font-family:monospace;font-size:13px">
  <div style="display:flex;gap:10px;flex-wrap:wrap"><a href="/tv/config"><button type="button">Configurar situações</button></a>
  <form method="post" action="/conta/tv-nova-chave" style="margin:0" onsubmit="return confirm('Gerar nova chave? A TV atual vai perder o acesso até abrir o link novo.')"><button style="background:#c62828">Gerar nova chave</button></form></div></div>` : ''}

  <div class="box"><h2>🧾 Impostos e insumos</h2><p class="s">Usados no lucro do "preço para ganhar" do catálogo e nas apurações. Insumos são o custo por pedido (embalagem, etiqueta, fita) e valem para a empresa toda, como o imposto.</p>
  <form method="post" action="/conta/empresas"><table><tr><th>Empresa</th><th>Imposto (%)</th><th>Insumos por pedido (R$)<br><small style="font-weight:400;color:#999">embalagem, etiqueta, fita</small></th></tr>
  ${require('./config_empresas').get().map(e => `<tr><td>${esc(e.nome)}</td>
    <td><input name="imp_${e.id}" type="number" step="0.01" min="0" max="99" value="${+(e.imposto * 100).toFixed(2)}" ${u.admin ? '' : 'disabled'} style="max-width:110px"></td>
    <td><input name="emb_${e.id}" type="number" step="0.01" min="0" value="${(+e.embalagem).toFixed(2)}" ${u.admin ? '' : 'disabled'} style="max-width:130px"></td></tr>`).join('')}
  </table>${u.admin ? '<button>Salvar impostos e insumos</button>' : '<p class="s">Só o administrador altera.</p>'}</form></div>

  <div class="box"><h2>🔑 Trocar minha senha</h2><form method="post" action="/conta/senha"><div class="row">
    <div><label>Senha atual</label><input name="atual" type="password" required></div><div><label>Nova senha</label><input name="nova" type="password" minlength="8" required></div><div><label>Repita a nova</label><input name="nova2" type="password" minlength="8" required></div></div>
    <button>Trocar senha</button></form></div>
  </div></body></html>`;
}

// ─── Montagem ──────────────────────────────────────────────────────────────
function montar(app) {
  bootstrap();
  app.set('trust proxy', 1); // Railway fica atrás de proxy HTTPS
  const form = express.urlencoded({ extended: false });

  app.get('/login', (req, res) => { if (!ativo()) return res.redirect('/'); res.send(paginaLogin(null, req.query.next)); });
  app.post('/login', form, (req, res) => {
    const ip = req.ip;
    if (bloqueado(ip) || faixaBloqueada(ip)) { registrarLogin(req, normEmail(req.body.email), false, 'bloqueado (muitas tentativas)'); return res.status(429).send(paginaLogin('Muitas tentativas. Aguarde e tente mais tarde.')); }
    const u = lerUsuarios().find(x => x.email === normEmail(req.body.email));
    if (!u || !confere(u, req.body.senha || '')) { falhou(ip); registrarLogin(req, normEmail(req.body.email), false, u ? 'senha errada' : 'e-mail não cadastrado'); return res.status(401).send(paginaLogin('E-mail ou senha incorretos.', req.body.next)); }
    tentativas.delete(ip); registrarLogin(req, u.email, true);
    setCookie(req, res, criarCookie(u.email), DIAS_SESSAO * 86400);
    const next = String(req.body.next || '/');
    res.redirect(next.startsWith('/') && !next.startsWith('//') ? next : '/');
  });
  app.get('/logout', (req, res) => { setCookie(req, res, '', 0); res.redirect('/login'); });

  // Tudo abaixo exige login (se o login estiver ativo)
  app.use((req, res, next) => {
    if (!ativo()) { req.usuario = null; return next(); }
    // chamada do próprio servidor (Assistente pelo Telegram): segredo gerado a cada subida + só de dentro da máquina
    if (req.headers['x-painel-interno'] === INTERNO && /^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '') && !req.headers['x-forwarded-for']) { req.usuario = { email: 'assistente@interno', nome: 'Assistente', admin: true }; return next(); }
    const u = lerCookie(req);
    if (u) {
      req.usuario = u; marcarAcesso(req, u);
      if (!podeAcessar(u, req.path)) {
        const querHtml = req.method === 'GET' && (req.headers.accept || '').includes('text/html');
        return querHtml ? res.status(403).send('Seu usuário não tem acesso a esta área do painel.') : res.status(403).json({ ok: false, erro: 'Seu usuário não tem acesso a esta área do painel (Apuração).' });
      }
      return next();
    }
    // imagens e fontes usadas na tela de login (não têm dado sensível)
    if (req.method === 'GET' && /^\/(logo\/[\w-]+|tv\/fontes\/[\w.-]+|tv\/marca\/[\w-]+|fotos\/[\w.-]+\.(jpg|png))$/.test(req.path)) { req.usuario = null; return next(); }
    if (acessoTv(req, res)) { req.usuario = null; return next(); }
    const querHtml = req.method === 'GET' && (req.headers.accept || '').includes('text/html');
    if (querHtml) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    res.status(401).json({ ok: false, erro: 'Sessão expirada — faça login novamente', login: '/login' });
  });

  app.get('/conta/eu', (req, res) => res.json(req.usuario ? { ativo: true, email: req.usuario.email, nome: req.usuario.nome, admin: !!req.usuario.admin, perfil: perfil(req.usuario) } : { ativo: false }));
  const exigeLogin = (req, res, next) => req.usuario ? next() : res.redirect('/');
  app.get('/conta', exigeLogin, (req, res) => res.send(paginaConta(req.usuario, req.query.ok ? { tipo: 'ok', texto: req.query.ok } : req.query.erro ? { tipo: 'err', texto: req.query.erro } : null, `${req.protocol}://${req.get('host')}`)));
  const volta = (res, tipo, texto) => res.redirect('/conta?' + tipo + '=' + encodeURIComponent(texto));

  app.post('/conta/usuarios', exigeLogin, form, (req, res) => {
    if (!req.usuario.admin) return volta(res, 'erro', 'Só o administrador pode adicionar usuários.');
    const email = normEmail(req.body.email), senha = req.body.senha || '';
    if (!email || senha.length < 8) return volta(res, 'erro', 'Informe e-mail e senha com pelo menos 8 caracteres.');
    const u = lerUsuarios();
    if (u.find(x => x.email === email)) return volta(res, 'erro', 'Esse e-mail já está cadastrado.');
    u.push({ email, nome: String(req.body.nome || email).slice(0, 80), admin: false, criadoEm: new Date().toISOString(), ...hash(senha) });
    salvarUsuarios(u); volta(res, 'ok', `Usuário ${email} adicionado. Passe a senha inicial para ele trocar no primeiro acesso.`);
  });
  app.post('/conta/admin', exigeLogin, form, (req, res) => {   // admin promove ou rebaixa outro usuário
    if (!req.usuario.admin) return volta(res, 'erro', 'Só o administrador pode alterar permissões.');
    const email = normEmail(req.body.email), virar = String(req.body.admin) === '1';
    if (email === req.usuario.email) return volta(res, 'erro', 'Você não pode alterar a sua própria permissão.');
    const u = lerUsuarios(), x = u.find(y => y.email === email);
    if (!x) return volta(res, 'erro', 'Usuário não encontrado.');
    x.admin = virar; salvarUsuarios(u); volta(res, 'ok', virar ? `${x.nome || email} agora é administrador.` : `${x.nome || email} não é mais administrador.`);
  });
  app.post('/conta/remover', exigeLogin, form, (req, res) => {
    if (!req.usuario.admin) return volta(res, 'erro', 'Só o administrador pode remover usuários.');
    const email = normEmail(req.body.email);
    if (email === req.usuario.email) return volta(res, 'erro', 'Você não pode remover a si mesmo.');
    salvarUsuarios(lerUsuarios().filter(x => x.email !== email)); volta(res, 'ok', `Usuário ${email} removido.`);
  });
  app.post('/conta/empresas', exigeLogin, form, (req, res) => {
    if (!req.usuario.admin) return volta(res, 'erro', 'Só o administrador altera impostos e embalagem.');
    const n = v => { const x = parseFloat(String(v ?? '').replace(',', '.')); return isNaN(x) ? null : x; };
    const novo = {};
    for (const e of require('./config_empresas').EMPRESAS) {
      const imp = n(req.body['imp_' + e.id]), emb = n(req.body['emb_' + e.id]);
      novo[e.id] = { imposto: imp == null ? null : imp / 100, embalagem: emb };
    }
    require('./config_empresas').set(novo);
    volta(res, 'ok', 'Impostos e embalagem salvos. O lucro do catálogo usa os novos valores na próxima atualização das contas.');
  });
  app.post('/conta/tv-nova-chave', exigeLogin, (req, res) => {
    if (!req.usuario.admin) return volta(res, 'erro', 'Só o administrador.');
    chaveTv(true); volta(res, 'ok', 'Nova chave da TV gerada. Abra o link novo na TV.');
  });
  app.post('/conta/senha', exigeLogin, form, (req, res) => {
    const { atual, nova, nova2 } = req.body;
    if (!confere(req.usuario, atual || '')) return volta(res, 'erro', 'Senha atual incorreta.');
    if (!nova || nova.length < 8 || nova !== nova2) return volta(res, 'erro', 'A nova senha precisa ter 8+ caracteres e ser igual nos dois campos.');
    const u = lerUsuarios(); const me = u.find(x => x.email === req.usuario.email); Object.assign(me, hash(nova)); salvarUsuarios(u);
    volta(res, 'ok', 'Senha alterada.');
  });

  const multer = require('multer');
  const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024 } });
  app.post('/conta/upload', exigeLogin, up.single('arquivo'), (req, res) => {
    let destino = req.body.destino;
    if (!ARQUIVOS_DADOS[destino]) return volta(res, 'erro', 'Destino inválido.');
    if (!req.file) return volta(res, 'erro', 'Escolha um arquivo.');
    // nome do arquivo enviado (multer entrega em latin1) — se bater com um destino conhecido, usa ele
    const nomeEnviado = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8').normalize('NFC').toLowerCase();
    const peloNome = Object.keys(ARQUIVOS_DADOS).find(k => k.split('/').pop().normalize('NFC').toLowerCase() === nomeEnviado);
    if (peloNome && peloNome !== destino) destino = peloNome;
    const ehXlsx = destino.endsWith('.xlsx'), buf = req.file.buffer;
    if (ehXlsx && !(buf[0] === 0x50 && buf[1] === 0x4b)) return volta(res, 'erro', 'O arquivo não parece ser um .xlsx.');
    if (!ehXlsx) { try { JSON.parse(buf.toString('utf8')); } catch (e) { return volta(res, 'erro', 'O arquivo não é um JSON válido.'); } }
    const alvo = path.join(DATA, destino);
    fs.mkdirSync(path.dirname(alvo), { recursive: true });
    try { if (fs.existsSync(alvo)) fs.copyFileSync(alvo, alvo + '.anterior'); } catch (e) {}
    fs.writeFileSync(alvo, buf);
    console.log(`[conta/upload] ${req.usuario.email} enviou ${destino} (${buf.length} bytes)`);
    volta(res, 'ok', `${destino} atualizado.` + (destino.includes('Zagodini') || destino.includes('Atelie') ? ' Agora clique em "Atualizar" na aba Apuração para recarregar os custos do Bling.' : ''));
  });
}

module.exports = { montar, ativo, perfil, INTERNO };
