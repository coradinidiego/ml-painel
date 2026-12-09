/**
 * Estoque compartilhado entre as contas do Bling (CNPJs diferentes).
 * O Bling não junta estoque de empresas diferentes; aqui o painel espelha o saldo de um item
 * entre duas contas: a cada rodada lê o saldo físico do depósito de cada lado, soma as variações
 * (vendas, entradas) desde a última rodada e grava o mesmo número nos dois lados (balanço).
 * Assim uma venda na Zagodini desconta também na Com Amor de Mãe e vice-versa.
 *
 * Config em DATA_DIR/estoque_espelho.json:
 *   { itens: [{ sku, mestre: 0, lados: [{ idx, deposito, produtoId? }, ...], ultimo: null | number, em }] }
 * "mestre" = índice do lado que dá o número inicial (na 1ª rodada o outro lado é igualado a ele).
 */
const fs = require('fs'), path = require('path');
const ARQ = path.join(require('./dados'), 'estoque_espelho.json');
const delay = ms => new Promise(r => setTimeout(r, ms));
const ler = () => { try { return JSON.parse(fs.readFileSync(ARQ)); } catch (e) { return { itens: [] }; } };
const gravar = C => { fs.mkdirSync(path.dirname(ARQ), { recursive: true }); fs.writeFileSync(ARQ, JSON.stringify(C, null, 1)); };
const log = [];   // últimas ações (para conferir pela rota)
const anota = m => { log.unshift({ em: new Date().toISOString(), m }); log.length = Math.min(log.length, 200); console.log('[espelho]', m); };

async function req(c, metodo, url, arg) {
  for (let t = 0; ; t++) {
    try { return metodo === 'get' ? await c.get(url, arg) : await c.post(url, arg); }
    catch (er) { if (er.response?.status === 429 && t < 8) { await delay(1500 * (t + 1)); continue; } throw er; }
  }
}
async function produtoId(L, sku) {
  if (L.produtoId) return L.produtoId;
  const c = require('./bling').client(L.idx);
  const p = (await req(c, 'get', '/produtos', { params: { codigo: sku } })).data?.data?.[0];
  if (!p) throw new Error('SKU ' + sku + ' não achado no Bling ' + L.idx);
  return (L.produtoId = p.id);
}
async function saldo(L, sku) {
  const c = require('./bling').client(L.idx), id = await produtoId(L, sku);
  const S = (await req(c, 'get', '/estoques/saldos', { params: { idsProdutos: [id] } })).data?.data?.[0];
  const d = (S?.depositos || []).find(x => String(x.id) === String(L.deposito));
  return +(d?.saldoFisico ?? 0);
}
async function balanco(L, sku, qtd, obs) {
  const c = require('./bling').client(L.idx), id = await produtoId(L, sku);
  await req(c, 'post', '/estoques', { produto: { id }, deposito: { id: +L.deposito }, operacao: 'B', quantidade: qtd, observacoes: obs });
}

let rodando = false;
async function rodada() {
  if (rodando) return; rodando = true;
  try {
    const C = ler(); let mudou = false;
    for (const it of C.itens || []) {
      if (it.pausado) continue;
      try {
        const atual = [];
        for (const L of it.lados) { atual.push(await saldo(L, it.sku)); await delay(400); }
        let alvo;
        if (it.ultimo == null) alvo = atual[it.mestre || 0];   // 1ª rodada: iguala ao lado mestre
        else alvo = it.ultimo + atual.reduce((s, v) => s + (v - it.ultimo), 0);   // soma as variações de cada lado
        if (alvo < 0) alvo = 0;
        for (let i = 0; i < it.lados.length; i++) {
          if (atual[i] === alvo) continue;
          await balanco(it.lados[i], it.sku, alvo, 'Estoque compartilhado ' + it.sku + ' (painel): ' + atual.map((v, k) => 'conta ' + it.lados[k].idx + '=' + v).join(', ') + ' -> ' + alvo);
          anota(it.sku + ': conta ' + it.lados[i].idx + ' ' + atual[i] + ' -> ' + alvo);
          await delay(400);
        }
        if (it.ultimo !== alvo) { it.ultimo = alvo; mudou = true; }
        it.em = new Date().toISOString(); it.erro = null; mudou = true;
      } catch (e) { it.erro = e.message; mudou = true; anota(it.sku + ': erro ' + e.message); }
    }
    if (mudou) gravar(C);
  } finally { rodando = false; }
}

function rotas(app) {
  const admin = (req, res) => { if (require('./auth').ativo() && !req.usuario?.admin) { res.status(403).json({ erro: 'só admin' }); return false; } return true; };
  app.get('/estoque-espelho', (req, res) => { if (!admin(req, res)) return; res.json({ ...ler(), log: log.slice(0, 50) }); });
  // inclui/atualiza um item: { sku, mestre, lados: [{idx, deposito}, ...] }
  app.post('/estoque-espelho', require('express').json(), (req, res) => {
    if (!admin(req, res)) return;
    const b = req.body || {}; if (!b.sku || !Array.isArray(b.lados) || b.lados.length < 2) return res.status(400).json({ erro: 'informe sku e pelo menos 2 lados {idx, deposito}' });
    const C = ler(); C.itens = (C.itens || []).filter(x => x.sku !== String(b.sku));
    C.itens.push({ sku: String(b.sku), mestre: +b.mestre || 0, lados: b.lados.map(l => ({ idx: +l.idx, deposito: String(l.deposito) })), ultimo: null, em: null });
    gravar(C); res.json({ ok: true, itens: C.itens });
  });
  app.post('/estoque-espelho/remover', require('express').json(), (req, res) => {
    if (!admin(req, res)) return; const C = ler(); C.itens = (C.itens || []).filter(x => x.sku !== String(req.body?.sku)); gravar(C); res.json({ ok: true, itens: C.itens });
  });
  app.post('/estoque-espelho/rodar', async (req, res) => { if (!admin(req, res)) return; try { await rodada(); res.json({ ok: true, ...ler(), log: log.slice(0, 20) }); } catch (e) { res.status(500).json({ erro: e.message }); } });
}
function iniciar() { const r = () => rodada().catch(e => anota('rodada: ' + e.message)); setTimeout(() => { r(); setInterval(r, 5 * 60e3).unref?.(); }, 3 * 60e3).unref?.(); }
module.exports = { rotas, iniciar, rodada };
