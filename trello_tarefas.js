/**
 * Tarefas no Trello criadas pelo painel (pedido do Diego em 16/12/2026):
 *
 *  1) Nota de ENTRADA de fornecedor lançada no Bling (Zagodini, Com Amor de Mãe) ou no Tiny (Lufe)
 *     → cartão na lista "Precificacao", com a Rafaela, para ela analisar os custos.
 *       Bling: NF tipo entrada emitida pelo próprio fornecedor (CNPJ da chave = CNPJ do contato).
 *              Fica de fora devolução de cliente (CPF / nota emitida pela empresa) e notas do ML (Ebazar).
 *       Tiny:  nota de entrada "Registrada" (situação 8), que é a nota de terceiro lançada.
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

module.exports = function init(app, { ml }) {
  app.get('/trello-tarefas', (req, res) => { const S = ler(); res.json({ configurado: trOk(), rodando, fase, erro, iniciado: S.iniciado || null, ultima: ultima || S.ultima || null,
    notas: Object.values(S.notas || {}).filter(x => x.card).slice(-20), videos: Object.values(S.anuncios || {}).filter(x => x.card).slice(-20) }); });
  // cartão avulso de vídeo para a Natasha: {name, desc}
  app.post('/trello-tarefas/video', async (req, res) => { try { const c = await trello('post', '/cards', { idList: LISTA_VID(), idMembers: NATASHA, pos: 'top', name: req.body.name, desc: req.body.desc || '' }); res.json({ id: c.id, url: c.shortUrl }); } catch (e) { res.status(500).json({ erro: e.response?.data?.message || e.message }); } });
  app.post('/trello-tarefas/rodar', async (req, res) => { try { res.json(await rodada(ml)); } catch (e) { res.status(500).json({ erro: e.message }); } });
  setTimeout(() => rodada(ml).catch(() => {}), 90e3).unref?.();
  setInterval(() => rodada(ml).catch(() => {}), 30 * 60e3).unref?.();
};
