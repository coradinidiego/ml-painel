/**
 * Tarefas no Trello criadas pelo painel (pedido do Diego em 16/12/2026):
 *
 *  1) Nota de ENTRADA de fornecedor lançada no Bling (Zagodini, Com Amor de Mãe) ou no Tiny (Lufe)
 *     → cartão na lista "Precificacao", com a Rafaela, para ela analisar os custos.
 *       Bling: NF tipo entrada emitida pelo próprio fornecedor (CNPJ da chave = CNPJ do contato).
 *              Fica de fora devolução de cliente (CPF / nota emitida pela empresa) e notas do ML (Ebazar).
 *       Tiny:  nota de entrada "Registrada" (situação 8), que é a nota de terceiro lançada.
 *
 *  3) Produto que ZEROU o estoque (depósito Geral no Bling da Zagodini/Com Amor de Mãe, saldo no Tiny da Lufe)
 *     → cartão na lista "Luann" (conferência de estoque) para contagem/análise. Roda de hora em hora.
 *
 *  2) Anúncio NOVO no Mercado Livre (as três contas, um por produto — user_product)
 *     → cartão na lista "Videos", com a Natasha, para ela fazer o vídeo.
 *
 * Na primeira rodada só marca o que já existe (não cria cartão do passado). Depois roda a cada 30 min.
 *   GET  /trello-tarefas            situação
 *   POST /trello-tarefas/rodar      roda agora
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const DATA = require('./dados');
const tiny = require('./tiny');

const LISTA_PREC = () => process.env.TRELLO_LISTA_PRECIFICACAO || '6b2288eff193d5f4d84721af';
const LISTA_VID = () => process.env.TRELLO_LISTA_VIDEOS || '69e8e3565598d810d650ddc9';
const RAFAELA = '69e931078c84db34c843a722';
const NATASHA = '6b1c5787832bb2353fc5d40a';
const LISTA_LUANN = () => process.env.TRELLO_LISTA_LUANN || '69e8e3565598d810d650ddc7';
const ARQ_EST = path.join(DATA, 'apuracao_cache', 'trello_zerados.json');
const EMP = [
  { idx: 0, nome: 'Zagodini', uid: 1321998351 },
  { idx: 1, nome: 'Com Amor de Mae', uid: 744235103 },
  { idx: 2, nome: 'Lufe', uid: 2365786242 },
];
const FORA = /EBAZAR|MERCADO ?LIVRE|MERCADOLIVRE|AMAZON|SHEIN|SHOPEE|TIKTOK/i;
const ARQ = path.join(DATA, 'apuracao_cache', 'trello_tarefas.json');
const ler = () => { try { return JSON.parse(fs.readFileSync(ARQ)); } catch (e) { return {}; } };
const gravar = o => { try { fs.mkdirSync(path.dirname(ARQ), { recursive: true }); fs.writeFileSync(ARQ, JSON.stringify(o)); } catch (e) {} };
const delay = ms => new Promise(r => setTimeout(r, ms));
const brl = v => 'R$ ' + (+v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const trOk = () => !!(process.env.TRELLO_KEY && process.env.TRELLO_TOKEN);
const trello = async (metodo, caminho, params = {}) => (await axios({ method: metodo, url: 'https://api.trello.com/1' + caminho,
  params: { key: process.env.TRELLO_KEY.trim(), token: process.env.TRELLO_TOKEN.trim(), ...params }, timeout: 20000 })).data;

let rodando = false, ultima = null, erro = null, fase = '';

async function blingGet(c, url, tent = 6) {
  for (let t = 0; t < tent; t++) {
    try { return (await c.get(url, { timeout: 30000 })).data; }
    catch (e) { if (e.response?.status === 429 && t < tent - 1) { await delay(2500 * (t + 1)); continue; } throw e; }
  }
}

// ── 1) notas de entrada ─────────────────────────────────────────────────────
async function notasBling(idx) {
  const c = require('./bling').client(idx);
  const desde = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  const out = [];
  for (let pg = 1; pg <= 10; pg++) {
    const d = await blingGet(c, `/nfe?tipo=0&limite=100&pagina=${pg}&dataEmissaoInicial=${desde}%2000:00:00`); await delay(400);
    const L = d?.data || [];
    for (const n of L) {
      const doc = String(n.contato?.numeroDocumento || '').replace(/\D/g, '');
      const emit = String(n.chaveAcesso || '').slice(6, 20);
      if (doc.length !== 14 || emit !== doc || FORA.test(n.contato?.nome || '')) continue;   // só nota emitida pelo fornecedor
      if (idx === 1 && /JOTAVEL/i.test(n.contato?.nome || '')) continue;   // Jotavel é da Zagodini: nota dela no Bling da Com Amor de Mãe não gera cartão (pedido do Diego)
      if (![5, 6, 7].includes(+n.situacao)) continue;
      out.push({ chave: `b${idx}:${n.id}`, id: n.id, numero: n.numero, data: String(n.dataEmissao || '').slice(0, 10), fornecedor: n.contato?.nome || '', erp: 'bling', idx });
    }
    if (L.length < 100) break;
  }
  return out;
}
async function itensBling(n) {
  const c = require('./bling').client(n.idx);
  const d = (await blingGet(c, '/nfe/' + n.id))?.data || {}; await delay(400);
  return { valor: +d.valorNota || 0, itens: (d.itens || []).map(i => ({ codigo: i.codigo, nome: i.descricao, qtd: +i.quantidade, unit: +i.valor })),
    link: 'https://www.bling.com.br/notas.fiscais.php#edit/' + n.id };
}
async function notasTiny() {
  const d0 = new Date(Date.now() - 20 * 864e5), dt = `${String(d0.getDate()).padStart(2, '0')}/${String(d0.getMonth() + 1).padStart(2, '0')}/${d0.getFullYear()}`;
  const out = [];
  for (let pg = 1; pg <= 10; pg++) {
    const r = await tiny.chamar('notas.fiscais.pesquisa.php', { tipoNota: 'E', situacao: '8', dataInicial: dt, pagina: pg }); await delay(1100);
    if (r.vazio) break;
    for (const x of r.notas_fiscais || []) {
      const n = x.nota_fiscal; if (FORA.test(n.nome || '')) continue;
      out.push({ chave: 't:' + n.id, id: n.id, numero: n.numero, data: n.data_emissao, fornecedor: n.nome || '', erp: 'tiny', idx: 2, valor: +n.valor || 0 });
    }
    if (pg >= +(r.numero_paginas || 1)) break;
  }
  return out;
}
async function itensTiny(n) {
  const d = (await tiny.chamar('nota.fiscal.obter.php', { id: n.id }))?.nota_fiscal || {}; await delay(1100);
  return { valor: +d.valor_nota || n.valor || 0, itens: (d.itens || []).map(x => { const i = x.item || x; return { codigo: i.codigo, nome: i.descricao, qtd: +i.quantidade, unit: +i.valor_unitario }; }),
    link: 'https://erp.olist.com/notas_fiscais_entrada#edit/' + n.id };
}
async function cartaoNota(n) {
  const emp = EMP.find(e => e.idx === n.idx).nome;
  const det = n.erp === 'bling' ? await itensBling(n) : await itensTiny(n);
  const linhas = det.itens.slice(0, 60).map(i => `- ${i.codigo || '?'} · ${i.nome} · ${i.qtd} x ${brl(i.unit)}`).join('\n');
  const desc = `Nota de entrada lançada no ${n.erp === 'bling' ? 'Bling' : 'Tiny'} (${emp}).\nFornecedor: ${n.fornecedor}\nNF ${n.numero} de ${n.data} · ${brl(det.valor)} · ${det.itens.length} itens\n\nAnalisar os custos na Precificação do painel (aba Custos) e ajustar os preços dos canais se a margem mudou.\n\nItens:\n${linhas}${det.itens.length > 60 ? `\n… e mais ${det.itens.length - 60} itens` : ''}\n\n${det.link}`;
  const c = await trello('post', '/cards', { idList: LISTA_PREC(), idMembers: RAFAELA, pos: 'top', name: `${emp} - NF ${n.numero} ${n.fornecedor} (${brl(det.valor)})`, desc });
  return c.id;
}

// ── 2) anúncios novos no ML → vídeo ─────────────────────────────────────────
async function anunciosML(ml, e, vistos) {
  const ids = [];
  for (let off = 0; off < 3000; off += 100) {
    const r = await ml(e.idx, `/users/${e.uid}/items/search`, { status: 'active', limit: 100, offset: off, order: 'start_time_desc' });
    ids.push(...(r.results || [])); if (!(r.results || []).length || ids.length >= (r.paging?.total || 0)) break;
  }
  const out = [], novos = ids.filter(id => !vistos[id]);   // só detalha anúncio que ainda não foi visto
  for (let i = 0; i < novos.length; i += 20) {
    const d = await ml(e.idx, '/items', { ids: novos.slice(i, i + 20).join(','), attributes: 'id,title,user_product_id,seller_custom_field,attributes,permalink,date_created' });
    for (const x of d || []) { const b = x.body; if (!b) continue;
      const sku = b.seller_custom_field || ((b.attributes || []).find(a => a.id === 'SELLER_SKU') || {}).value_name || '';
      out.push({ chave: `${e.idx}:${b.user_product_id || b.id}`, id: b.id, titulo: b.title, sku, link: b.permalink, criado: b.date_created }); }
  }
  return out;
}
async function cartaoVideo(e, a) {
  const desc = `Anúncio novo no Mercado Livre (${e.nome}): ${a.id}\n${a.titulo}\nSKU ${a.sku || '-'}\n\nFazer o vídeo do produto para os anúncios (${e.nome}).\nSalvar na pasta do item no OneDrive (pelo código).\n\n${a.link || ''}`;
  const c = await trello('post', '/cards', { idList: LISTA_VID(), idMembers: NATASHA, pos: 'top', name: `Vídeo – ${a.sku ? a.sku + ' ' : ''}${a.titulo}`, desc });
  return c.id;
}

async function rodada(ml) {
  if (rodando || !trOk()) return;
  rodando = true; erro = null;
  const S = ler(); S.notas = S.notas || {}; S.anuncios = S.anuncios || {}; S.itens = S.itens || {};
  const primeira = !S.iniciado;
  const R = { inicio: new Date().toISOString(), notasNovas: 0, videosNovos: 0, erros: [] };
  try {
    let notas = [];
    for (const idx of [0, 1]) { fase = 'bling ' + idx; try { notas.push(...await notasBling(idx)); } catch (er) { R.erros.push('Bling ' + idx + ': ' + er.message); } }
    fase = 'tiny'; try { notas.push(...await notasTiny()); } catch (er) { R.erros.push('Tiny: ' + er.message); }
    for (const n of notas) {
      if (S.notas[n.chave]) continue;
      if (primeira) { S.notas[n.chave] = { semCartao: true }; continue; }
      try { S.notas[n.chave] = { card: await cartaoNota(n), em: new Date().toISOString(), nf: n.numero, fornecedor: n.fornecedor }; R.notasNovas++; gravar(S); }
      catch (er) { R.erros.push(`NF ${n.numero}: ` + (er.response?.data?.message || er.message)); }
    }
    for (const e of EMP) {
      fase = 'ml ' + e.idx; let L = []; try { L = await anunciosML(ml, e, S.itens); } catch (er) { R.erros.push('ML ' + e.nome + ': ' + er.message); continue; }
      for (const a of L) {
        S.itens[a.id] = 1;
        if (S.anuncios[a.chave]) continue;
        if (primeira) { S.anuncios[a.chave] = 1; continue; }
        try { S.anuncios[a.chave] = { card: await cartaoVideo(e, a), em: new Date().toISOString(), id: a.id }; R.videosNovos++; gravar(S); }
        catch (er) { delete S.itens[a.id]; R.erros.push(`Vídeo ${a.id}: ` + (er.response?.data?.message || er.message)); }
      }
    }
    if (primeira && !R.erros.length) S.iniciado = new Date().toISOString();
  } catch (er) { erro = er.message; }
  finally { rodando = false; }
  R.fim = new Date().toISOString(); ultima = R; S.ultima = R; gravar(S);
  if (R.notasNovas || R.videosNovos) console.log(`[trello-tarefas] ${R.notasNovas} notas, ${R.videosNovos} vídeos`);
  return R;
}

// ── 3) estoque zerado → contagem (Luann) ────────────────────────────────────
let rodandoEst = false, ultimaEst = null;
const lerE = () => { try { return JSON.parse(fs.readFileSync(ARQ_EST)); } catch (e) { return {}; } };
const gravarE = o => { try { fs.mkdirSync(path.dirname(ARQ_EST), { recursive: true }); fs.writeFileSync(ARQ_EST, JSON.stringify(o)); } catch (e) {} };
const K = s => String(s || '').trim().toUpperCase();
// Bling: saldo físico do depósito Geral (sem Full e sem depósitos que o Bling manda desconsiderar) de cada produto simples
async function saldosBling(idx) {
  const c = require('./bling').client(idx), prods = {};
  for (let pg = 1; pg <= 300; pg++) {
    const d = await blingGet(c, `/produtos?limite=100&pagina=${pg}&criterio=2`); await delay(380);
    for (const p of d?.data || []) if (p.codigo && p.formato === 'S') prods[String(p.id)] = { sku: p.codigo, nome: p.nome };
    if ((d?.data || []).length < 100) break;
  }
  const deps = (await blingGet(c, '/depositos'))?.data || []; await delay(380);
  const fora = new Set(deps.filter(d => /full|fulfillment/i.test(d.descricao || '') || d.desconsiderarSaldo).map(d => String(d.id)));
  const ids = Object.keys(prods), out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const q = ids.slice(i, i + 50).map(id => 'idsProdutos[]=' + id).join('&');
    const d = await blingGet(c, '/estoques/saldos?' + q); await delay(380);
    for (const x of d?.data || []) { const id = String(x.produto?.id), P = prods[id]; if (!P) continue;
      let g = 0; for (const dp of x.depositos || []) if (!fora.has(String(dp.id))) g += +dp.saldoFisico || 0;
      out[K(P.sku)] = { s: g, nome: P.nome, sku: P.sku }; }
  }
  return out;
}
// Tiny: o que mudou de estoque desde a última vez (data em horário de Brasília)
const brData = d0 => { const d = new Date(d0.getTime() - 3 * 3600e3), q = n => String(n).padStart(2, '0'); return `${q(d.getUTCDate())}/${q(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${q(d.getUTCHours())}:${q(d.getUTCMinutes())}:${q(d.getUTCSeconds())}`; };
async function mudancasTiny(desde) {
  const out = {};
  for (let pg = 1, tot = 1; pg <= tot && pg <= 50; pg++) {
    const r = await tiny.chamar('lista.atualizacoes.estoque.php', { dataAlteracao: desde, pagina: pg }); await delay(1100);
    if (r.vazio) break; tot = parseInt(r.numero_paginas || 1);
    for (const x of r.produtos || []) { const p = x.produto || {}; if (p.id && p.codigo) out[K(p.codigo)] = { s: +p.saldo || 0, nome: p.nome || '', sku: p.codigo, id: String(p.id) }; }
  }
  return out;
}
async function cartaoZerado(emp, P, erp) {
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10).split('-').reverse().join('/');
  const desc = `O estoque deste item zerou no ${erp} (${emp}) em ${hoje}.\n\nContar o estoque físico e analisar:\n- se ainda tem unidades: avisar para ajustar o estoque no ${erp} (os anúncios estão zerados);\n- se acabou mesmo: avisar Compras para repor (ou marcar que não volta).\n\nSKU: ${P.sku}\n${P.nome}`;
  const c = await trello('post', '/cards', { idList: LISTA_LUANN(), pos: 'top', name: `Contagem: ${P.sku} ${String(P.nome).slice(0, 70)} zerou (${emp})`, desc });
  return c.id;
}
async function rodadaEstoque() {
  if (rodandoEst || !trOk()) return; rodandoEst = true;
  const S = lerE(), R = { inicio: new Date().toISOString(), cartoes: 0, erros: [] };
  try {
    // Bling (Zagodini, Com Amor de Mãe): compara com a foto anterior
    for (const idx of [0, 1]) {
      const emp = EMP.find(e => e.idx === idx).nome, k = 'b' + idx;
      let atual; try { atual = await saldosBling(idx); } catch (e) { R.erros.push('Bling ' + emp + ': ' + e.message); continue; }
      const ant = S[k]?.saldos;
      if (ant) for (const [sku, P] of Object.entries(atual)) {
        if (!(P.s <= 0) || !(ant[sku] > 0)) continue;
        try { await cartaoZerado(emp, P, 'Bling'); R.cartoes++; } catch (e) { R.erros.push(`${emp} ${P.sku}: ` + (e.response?.data?.message || e.message)); atual[sku].s = ant[sku]; }   // falhou: tenta de novo na próxima
      }
      S[k] = { saldos: Object.fromEntries(Object.entries(atual).map(([sku, P]) => [sku, P.s])), em: new Date().toISOString() }; gravarE(S);
    }
    // Tiny (Lufe): só o que mudou desde a última rodada; zerou = saldo era positivo (ou desconhecido) e agora é 0, e não é kit
    const inicio = new Date();
    if (!S.t?.desde) S.t = { desde: brData(inicio), saldos: {} };
    else {
      try {
        const mud = await mudancasTiny(S.t.desde), sal = S.t.saldos || {};
        for (const [sku, P] of Object.entries(mud)) {
          const antes = sal[sku]; sal[sku] = P.s;
          if (!(P.s <= 0) || (antes != null && !(antes > 0))) continue;
          try {
            const pr = (await tiny.chamar('produto.obter.php', { id: P.id })).produto || {}; await delay(1100);
            if (pr.classe_produto === 'K' || pr.tipoVariacao === 'P' || pr.situacao === 'I') continue;   // kit / produto pai / inativo: não tem estoque próprio
            await cartaoZerado('Lufe', P, 'Tiny'); R.cartoes++;
          } catch (e) { R.erros.push(`Lufe ${P.sku}: ` + (e.response?.data?.message || e.message)); delete sal[sku]; }
        }
        S.t = { desde: brData(new Date(inicio.getTime() - 5 * 60e3)), saldos: sal };
      } catch (e) { R.erros.push('Tiny: ' + e.message); }
    }
    gravarE(S);
  } catch (e) { R.erros.push(e.message); }
  finally { rodandoEst = false; }
  R.fim = new Date().toISOString(); ultimaEst = R;
  if (R.cartoes) console.log(`[trello-tarefas] ${R.cartoes} cartões de estoque zerado`);
  return R;
}

module.exports = function init(app, { ml }) {
  app.get('/trello-tarefas', (req, res) => { const S = ler(); res.json({ configurado: trOk(), rodando, fase, erro, iniciado: S.iniciado || null, ultima: ultima || S.ultima || null,
    notas: Object.values(S.notas || {}).filter(x => x.card).slice(-20), videos: Object.values(S.anuncios || {}).filter(x => x.card).slice(-20) }); });
  // cartão avulso de vídeo para a Natasha: {name, desc}
  app.post('/trello-tarefas/video', async (req, res) => { try { const c = await trello('post', '/cards', { idList: LISTA_VID(), idMembers: NATASHA, pos: 'top', name: req.body.name, desc: req.body.desc || '' }); res.json({ id: c.id, url: c.shortUrl }); } catch (e) { res.status(500).json({ erro: e.response?.data?.message || e.message }); } });
  app.get('/trello-tarefas/estoque', (req, res) => { const S = lerE(); res.json({ rodando: rodandoEst, ultima: ultimaEst, fotos: Object.fromEntries(Object.entries(S).map(([k, v]) => [k, { em: v.em || v.desde, itens: Object.keys(v.saldos || {}).length, zerados: Object.values(v.saldos || {}).filter(x => x <= 0).length }])) }); });
  app.post('/trello-tarefas/estoque/rodar', async (req, res) => { try { res.json(await rodadaEstoque()); } catch (e) { res.status(500).json({ erro: e.message }); } });
  app.post('/trello-tarefas/rodar', async (req, res) => { try { res.json(await rodada(ml)); } catch (e) { res.status(500).json({ erro: e.message }); } });
  setTimeout(() => rodada(ml).catch(() => {}), 90e3).unref?.();
  setInterval(() => rodada(ml).catch(() => {}), 30 * 60e3).unref?.();
  setTimeout(() => rodadaEstoque().catch(() => {}), 5 * 60e3).unref?.();
  setInterval(() => rodadaEstoque().catch(() => {}), 60 * 60e3).unref?.();
};
