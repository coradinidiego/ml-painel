/**
 * Promoções do Mercado Livre por anúncio: todas as opções disponíveis, com margem, rebate do ML e efeito no catálogo,
 * ordenadas da maior margem para a menor, e botão para entrar direto pelo painel.
 *
 *  - Opções: GET /seller-promotions/items/{id}?app_version=v2 (candidatas, programadas e ativas)
 *  - Preço de cada opção: preço da oferta (SMART/PRICE_MATCHING/campanhas do ML) ou o maior preço permitido
 *    (DEAL, desconto próprio) — o de melhor margem dentro da regra
 *  - Rebate: original_price × meli_percentage (parte do desconto que o ML banca)
 *  - Margem: custos_ml.margemPreco (custo do Bling/Tiny, tarifa e frete do ML, imposto, embalagem)
 *  - Catálogo: ganhando/perdendo e preço para ganhar (dados do painel)
 *  - Alerta: oferta com rebate que dá lucro maior que o atual
 *
 *  GET  /ml/promos/:idx                 situação + itens
 *  POST /ml/promos/:idx/recarregar
 *  POST /ml/promos/:idx/entrar          { item, opcao }  (índice da opção na lista do item)
 */
const cm = require('./custos_ml');

const NOME_TIPO = { SMART: 'Oferta do ML (co-participação)', PRICE_MATCHING: 'Preço competitivo', PRICE_MATCHING_MELI_ALL: 'Preço competitivo (ML banca)', MARKETPLACE_CAMPAIGN: 'Campanha do ML',
  DEAL: 'Campanha', SELLER_CAMPAIGN: 'Campanha do vendedor', PRICE_DISCOUNT: 'Desconto próprio', LIGHTNING: 'Oferta relâmpago', SMART_LIGHTNING: 'Relâmpago do ML (co-participação)', DOD: 'Oferta do dia', UNHEALTHY_STOCK: 'Estoque parado', PRE_NEGOTIATED: 'Pré-negociada', VOLUME: 'Desconto por quantidade' };
// como entrar em cada tipo pela API
const ENTRA = {
  SMART: o => ({ promotion_id: o.id, promotion_type: o.tipo, offer_id: o.ref }),
  PRICE_MATCHING: o => ({ promotion_id: o.id, promotion_type: o.tipo, offer_id: o.ref }),
  PRICE_MATCHING_MELI_ALL: o => ({ promotion_id: o.id, promotion_type: o.tipo, offer_id: o.ref }),
  UNHEALTHY_STOCK: o => ({ promotion_id: o.id, promotion_type: o.tipo, offer_id: o.ref }),
  PRE_NEGOTIATED: o => ({ promotion_id: o.id, promotion_type: o.tipo, offer_id: o.ref }),
  MARKETPLACE_CAMPAIGN: o => ({ promotion_id: o.id, promotion_type: o.tipo }),
  DEAL: o => ({ promotion_id: o.id, promotion_type: o.tipo, deal_price: o.preco }),
  SELLER_CAMPAIGN: o => ({ promotion_id: o.id, promotion_type: o.tipo, deal_price: o.preco }),
  // relâmpago: reserva unidades para a oferta (stock entre o mínimo e o máximo que o ML pede)
  SMART_LIGHTNING: o => ({ promotion_id: o.id, promotion_type: o.tipo, offer_id: o.ref, stock: o.qtd }),
  LIGHTNING: o => ({ promotion_id: o.id, promotion_type: o.tipo, deal_price: o.preco, stock: o.qtd }),
  PRICE_DISCOUNT: o => ({ promotion_type: 'PRICE_DISCOUNT', deal_price: o.preco, start_date: horaBR(), finish_date: horaBR(Date.now() + 30 * 864e5) }),
};
// data no horário de Brasília sem fuso (formato que o ML pede nas promoções): 2026-11-11T09:20:00
const horaBR = (t = Date.now()) => new Date(t - 3 * 3600e3).toISOString().slice(0, 19);
// fim de um desconto próprio que vai ser reenviado ao ML: mantém o fim atual só se ainda estiver no futuro (o ML recusa
// "end_date cannot be ..." quando o desconto já venceu); senão, 30 dias a partir de agora. O ML devolve a data em UTC (Z).
function fimDesconto(fim) {
  const t = fim ? Date.parse(/Z$|[+-]\d\d:\d\d$/.test(fim) ? fim : String(fim).slice(0, 19) + '-03:00') : NaN;
  return t > Date.now() + 3600e3 ? horaBR(t) : horaBR(Date.now() + 30 * 864e5);
}
const EDITA = new Set(['DEAL', 'SELLER_CAMPAIGN', 'PRICE_DISCOUNT']);   // promoções com preço escolhido pelo vendedor
const IGNORAR = new Set(['SELLER_COUPON_CAMPAIGN', 'VOLUME']);   // cupom e "leve mais" não mudam o preço do anúncio
const STATUS = { candidate: 'disponível', pending: 'programada', started: 'ativa' };
const r2 = v => Math.round(v * 100) / 100;
const delay = ms => new Promise(r => setTimeout(r, ms));

const ST = {};   // idx -> { status, feito, total, em, itens, erro }
let F;           // funções do server.js

// O ML não manda as datas da promoção no item quando ele é só candidato (ex.: SMART "Campanha Consultoria"):
// busca na própria promoção, uma vez por promoção a cada 6 h
const _datasPromo = {};
async function datasPromo(idx, id, tipo) {
  const k = idx + '|' + id, c = _datasPromo[k];
  if (c && Date.now() - c.t < 6 * 36e5) return c;
  try { const r = await F.ml(idx, '/seller-promotions/promotions/' + id, { promotion_type: tipo, app_version: 'v2' }); return (_datasPromo[k] = { t: Date.now(), inicio: r?.start_date || null, fim: r?.finish_date || null }); }
  catch (e) { return { inicio: null, fim: null }; }
}
async function opcoesItem(idx, uid, it, cat, erp) {
  // falha ao ler as promoções (ML fora / limite de chamadas) não pode virar "anúncio sem promoção nenhuma": repete e,
  // se não der, mantém o que já estava calculado para o anúncio (o erro sobe e o item antigo fica)
  let lista = null;
  for (let t = 0; t < 2 && !lista; t++) {
    try { const r = await F.ml(idx, '/seller-promotions/items/' + it.id, { app_version: 'v2' }); lista = Array.isArray(r) ? r : []; }
    catch (e) { const st = e.response?.status; if (st >= 400 && st < 500 && st !== 429) lista = []; else await delay(3000); }   // 4xx: o ML não tem promoções para o anúncio
  }
  if (!lista) throw new Error('não consegui ler as promoções do anúncio no ML');
  const precoAtual = it.sale_amount && it.sale_amount < (it.regular_amount || it.original_price || it.price) ? it.sale_amount : it.price;
  const ativa = lista.find(p => p.status === 'started' && Math.abs((+p.price || 0) - precoAtual) < 0.05);
  const rebAtual = ativa && +ativa.meli_percentage > 0 ? r2((+ativa.original_price || 0) * +ativa.meli_percentage / 100) : 0;
  const atual = await cm.margemPreco(F.ml, idx, uid, it, precoAtual, rebAtual, erp);
  const opcoes = [];
  for (const p of lista) {
    if (IGNORAR.has(p.type) || !STATUS[p.status]) continue;
    let preco = +p.price > 0 ? +p.price : (+p.max_discounted_price || +p.suggested_discounted_price || 0);
    // candidata com faixa: o "price" que o ML devolve às vezes fica FORA da faixa aceita (ex.: relâmpago com price 29,09 e faixa 6–27 → o ML recusa a entrada).
    // Nesses casos vale o teto da faixa (o maior preço que o ML aceita).
    if (p.status === 'candidate' && +p.max_discounted_price > 0 && (preco > +p.max_discounted_price + 0.001 || preco < (+p.min_discounted_price || 0) - 0.001)) preco = +p.max_discounted_price;
    if (!(preco > 0)) continue;
    // rebate do ML = meli_percentage × preço original (as % ML + seller somam o desconto total sobre o preço cheio)
    const orig = +p.original_price || it.price, pctM = +p.meli_percentage || 0;
    const reb = pctM > 0 ? r2(orig * pctM / 100) : 0;
    const m = await cm.margemPreco(F.ml, idx, uid, it, preco, reb, erp);
    const o = { id: p.id || null, ref: p.ref_id || p.offer_id || null, tipo: p.type, tipoNome: NOME_TIPO[p.type] || p.type, nome: p.name || NOME_TIPO[p.type] || p.type,
      status: p.status, situacao: STATUS[p.status], preco: r2(preco), original: +p.original_price || null, meliPct: +p.meli_percentage || 0, rebate: reb,
      faixa: p.min_discounted_price ? [+p.min_discounted_price, +p.max_discounted_price] : null, inicio: p.start_date || null, fim: p.finish_date || null, m,
      estoque: p.stock?.min != null ? { min: +p.stock.min, max: +p.stock.max || +p.stock.min } : null,
      podeEntrar: p.status === 'candidate' && !!ENTRA[p.type],
      // já ativa/programada com preço do vendedor: dá para mudar o preço (PUT na mesma promoção)
      podeEditar: ['started', 'pending'].includes(p.status) && EDITA.has(p.type) };
    if (o.podeEditar && !o.faixa) o.faixa = [r2(Math.max(1, orig * 0.2)), r2(orig * 0.99)];
    // desconto próprio: o ML exige no mínimo 5% de desconto sobre o preço cheio (MINIMUM_DISCOUNT_PERCENT)
    if (o.tipo === 'PRICE_DISCOUNT' && o.faixa) { const teto = Math.floor(orig * 95 + 1e-6) / 100; if (o.faixa[1] > teto) o.faixa = [Math.min(o.faixa[0], teto), teto]; }
    if (cat) o.catalogo = cat.status === 'winning' ? (cat.s2price ? (preco < cat.s2price ? 'continua ganhando' : 'pode perder') : 'continua ganhando') : (cat.ptw ? (preco <= cat.ptw + 0.001 ? 'passa a ganhar' : 'continua perdendo') : null);
    if (o.id && (!o.inicio || !o.fim)) { const d = await datasPromo(idx, o.id, p.type); o.inicio ||= d.inicio; o.fim ||= d.fim; }
    opcoes.push(o);
  }
  // desconto próprio (o vendedor escolhe o %): sempre disponível quando não há promoção ativa
  if (!ativa && !opcoes.some(o => o.tipo === 'PRICE_DISCOUNT')) {
    const cheio = +(it.regular_amount || it.original_price || it.price) || 0;
    if (cheio > 0) {
      const preco = Math.floor(cheio * 95 + 1e-6) / 100;
      opcoes.push({ id: null, ref: null, tipo: 'PRICE_DISCOUNT', tipoNome: NOME_TIPO.PRICE_DISCOUNT, nome: 'Desconto próprio (escolha o %)', status: 'candidate', situacao: 'disponível',
        preco, original: cheio, meliPct: 0, rebate: 0, faixa: [r2(cheio * 0.2), Math.floor(cheio * 95 + 1e-6) / 100], fim: null, m: await cm.margemPreco(F.ml, idx, uid, it, preco, 0, erp), podeEntrar: true, livre: true });
    }
  }
  for (const o of opcoes) if (o.faixa && o.status === 'candidate' && ENTRA[o.tipo] && 'deal_price' in ENTRA[o.tipo]({ ...o })) o.livre = true;   // preço aberto dentro da faixa
  for (const o of opcoes) if (o.podeEditar) o.livre = true;
  opcoes.sort((a, b) => (b.m.lucro ?? -1e9) - (a.m.lucro ?? -1e9));
  const melhores = opcoes.filter(o => o.status === 'candidate' && o.rebate > 0 && o.m.lucro != null && atual.lucro != null && o.m.lucro > atual.lucro + 0.05);
  // quando a promoção ativa acabar: volta ao preço cheio (ou a outra promoção ativa que siga valendo)
  let saida = null;
  if (ativa?.finish_date) {
    const fim = Date.parse(ativa.finish_date);
    const seguinte = lista.filter(p => p !== ativa && p.status === 'started' && +p.price > 0 && (!p.finish_date || Date.parse(p.finish_date) > fim)).sort((a, b) => b.price - a.price)[0];
    const precoDepois = seguinte ? +seguinte.price : (+ativa.original_price || it.regular_amount || it.original_price || it.price);
    const rebDepois = seguinte && +seguinte.meli_percentage > 0 ? r2((+seguinte.original_price || 0) * +seguinte.meli_percentage / 100) : 0;
    saida = { fim: ativa.finish_date, precoDepois: r2(precoDepois), depoisCom: seguinte ? (seguinte.name || NOME_TIPO[seguinte.type] || seguinte.type) : null, depois: await cm.margemPreco(F.ml, idx, uid, it, precoDepois, rebDepois, erp) };
  }
  // perdendo catálogo: margem no preço que faz ganhar (price_to_win) e qual promoção leva até ele
  let ganhar = null;
  if (cat && cat.status !== 'winning' && cat.ptw > 0) {
    const ptw = r2(cat.ptw);
    const m = await cm.margemPreco(F.ml, idx, uid, it, ptw, 0, erp);
    let via = null;
    for (let i = 0; i < opcoes.length; i++) {
      const o = opcoes[i]; if (!((o.status === 'candidate' && o.podeEntrar) || o.podeEditar)) continue;
      let p = null;
      if (o.livre && o.faixa && ptw >= o.faixa[0] - 0.001) p = Math.min(ptw, o.faixa[1]);
      else if (o.preco <= ptw + 0.001) p = o.preco;
      if (p == null || p > ptw + 0.001) continue;
      const mo = (o.livre && Math.abs(p - o.preco) > 0.004) ? await cm.margemPreco(F.ml, idx, uid, it, p, o.rebate || 0, erp) : o.m;
      if (!via || (mo.lucro ?? -1e9) > (via.m.lucro ?? -1e9)) via = { opcao: i, nome: o.nome, preco: r2(p), livre: !!o.livre, rebate: o.rebate || 0, m: mo, editar: !!o.podeEditar };
    }
    ganhar = { ptw, m, via, s2: cat.s2price || null };
  }
  // em promoção ativa agora (programada não conta; só vira informação no card)
  const emPromo = lista.some(p => p.status === 'started' && !IGNORAR.has(p.type));
  const prog = lista.filter(p => p.status === 'pending' && !IGNORAR.has(p.type)).sort((a, b) => Date.parse(a.start_date || 0) - Date.parse(b.start_date || 0))[0];
  const programada = prog ? { nome: prog.name || NOME_TIPO[prog.type] || prog.type, inicio: prog.start_date || null, preco: +prog.price || null } : null;
  return { emPromo, programada, ganhar, precoAtual: r2(precoAtual), atual, ativa: ativa ? { nome: ativa.name || NOME_TIPO[ativa.type] || ativa.type, tipo: ativa.type, rebate: rebAtual, fim: ativa.finish_date || null } : null, saida, opcoes, rebateMelhor: melhores.length };
}

const fs = require('fs'), path = require('path');
const arq = idx => path.join(require('./dados'), 'apuracao_cache', `promos_ml_${idx}.json`);
const salvar = idx => { try { const E = ST[idx]; fs.mkdirSync(path.dirname(arq(idx)), { recursive: true }); fs.writeFileSync(arq(idx), JSON.stringify({ em: E.em, itens: E.itens })); } catch (e) {} };
async function carregar(idx) {
  const d = F.dados()[idx];
  if (!d) throw new Error('ML desta conta ainda carregando');
  const E = ST[idx] = { ...(ST[idx] || {}), status: 'carregando', feito: 0, total: 0, inicio: Date.now(), erro: null };
  try {
    cm.recarregarErp(idx);   // custo sempre atualizado do Bling/Tiny a cada recálculo (correções no ERP aparecem logo)
    const uid = await F.uid(idx), erp = await cm.custosErp(idx).catch(() => ({}));
    const cat = {};
    for (const it of d.perdendo || []) cat[it.id] = { status: 'competing', ptw: it.preco_nao_resolve ? null : it.price_to_win };   // preço não resolve (inclui abaixo de R$ 19): não sugere
    for (const it of d.ganhando || []) cat[it.id] = { status: 'winning', s2price: it.s2price };
    const semPromo = new Set((d.semPromo || []).map(x => x.id));
    const todos = [...(d.semPromo || []), ...(d.comPromo || [])];   // sem promoção primeiro: são os que aparecem na tela
    E.total = todos.length;
    // o que já estava calculado continua aparecendo; cada anúncio novo substitui o antigo assim que fica pronto
    const mapa = new Map((E.itens || []).map(x => [x.id, x]));
    let i = 0;
    const trabalhador = async () => {
      while (i < todos.length) {
        const it = todos[i++];
        try {
          const r = await opcoesItem(idx, uid, it, cat[it.id], erp);
          const sem = semPromo.has(it.id) && !r.emPromo;   // só promoção ATIVA conta; programada continua "sem promoção"
          if (semPromo.has(it.id) && !sem) moverParaComPromo(d, it.id);
          if (r.opcoes.length || sem) mapa.set(it.id, { id: it.id, titulo: it.title, sku: it._sku || '', thumb: it.thumbnail, link: it.permalink || ('https://produto.mercadolivre.com.br/' + it.id.replace(/^MLB/, 'MLB-')),
            semPromo: sem, catalogo: cat[it.id] ? { status: cat[it.id].status, ptw: cat[it.id].ptw || null, s2: cat[it.id].s2price || null } : null, ...r });
          else mapa.delete(it.id);
        } catch (e) {}
        E.feito++;
        if (E.feito % 25 === 0) E.itens = [...mapa.values()];
        await delay(60);
      }
    };
    await Promise.all([trabalhador(), trabalhador(), trabalhador(), trabalhador()]);   // 4 em paralelo
    const ids = new Set(todos.map(x => x.id));
    Object.assign(E, { status: 'pronto', em: new Date().toISOString(), itens: [...mapa.values()].filter(x => ids.has(x.id)) });
    salvar(idx);
  } catch (e) { Object.assign(E, { status: 'erro', erro: e.message }); }
}

// anúncio que o sale_price mostra sem desconto, mas que tem promoção ativa ou programada no ML
function moverParaComPromo(d, id) {
  const i = (d.semPromo || []).findIndex(x => x.id === id);
  if (i >= 0) d.comPromo.push(...d.semPromo.splice(i, 1));
}
// usado pelo server.js a cada atualização da lista: quem já está em promoção (ativa/programada) não volta para "sem promoção"
function jaEmPromo(idx) { return new Set((ST[idx]?.itens || []).filter(x => x.emPromo).map(x => x.id)); }
const acharItem = (idx, itemId) => { const d = F.dados()[idx]; return [...(d?.semPromo || []), ...(d?.comPromo || [])].find(y => y.id === itemId); };
function precoEscolhido(o, preco) {
  if (preco == null || preco === '' || !o.livre) return o.preco;
  const p = r2(+preco);
  if (!(p > 0)) throw new Error('preço inválido');
  if (o.faixa && (p < o.faixa[0] - 0.001 || p > o.faixa[1] + 0.001)) throw new Error(`preço fora da faixa permitida (R$ ${o.faixa[0].toFixed(2)} a R$ ${o.faixa[1].toFixed(2)})`);
  return p;
}
async function simular(idx, itemId, i, preco) {
  const x = ST[idx]?.itens?.find(y => y.id === itemId), o = x?.opcoes?.[i], it = acharItem(idx, itemId);
  if (!o || !it) throw new Error('opção não encontrada — atualize a lista');
  const p = precoEscolhido(o, preco);
  return { preco: p, m: await cm.margemPreco(F.ml, idx, await F.uid(idx), it, p, o.rebate || 0, await cm.custosErp(idx).catch(() => ({}))) };
}
// Promoções em que o painel acabou de entrar: o ML demora a mostrar a promoção como ativa/programada, então o card
// guarda a marca (x.entrou) e mostra "você entrou" no lugar do botão até o próximo recálculo completo da lista.
const chaveOp = o => o.tipo + '|' + (o.id || '');
function marcarEntrou(x, o, preco) { (x.entrou = x.entrou || {})[chaveOp(o)] = r2(preco); aplicarEntrou(x); }
function aplicarEntrou(x) {
  for (const o of x.opcoes || []) {
    const p = x.entrou?.[chaveOp(o)];
    if (p != null && o.status === 'candidate') { o.entrou = true; o.entrouPreco = p; o.podeEntrar = false; }
  }
}

// Depois de entrar/mudar preço: confere no ML se o anúncio de catálogo passou a ganhar (o card e a aba de catálogo
// ficavam mostrando "perdendo" até a próxima recarga, de 6 em 6 horas).
async function atualizarCatalogo(idx, itemId, x) {
  if (!x?.catalogo) return;
  try {
    await delay(2500);   // o ML leva alguns segundos para refletir o preço novo
    const p = (await F.mlReq(idx, 'get', '/items/' + itemId + '/price_to_win?siteId=MLB&version=v2')).data;
    if (!p?.status) return;
    const d = F.dados()[idx];
    if (p.status === 'winning') {
      x.catalogo = { status: 'winning', ptw: null, s2: x.catalogo.s2 || null };
      const k = (d?.perdendo || []).findIndex(y => y.id === itemId);
      if (k >= 0) { const [m] = d.perdendo.splice(k, 1); m.current_price = p.current_price; (d.ganhando = d.ganhando || []).push(m); }
    } else {
      x.catalogo = { ...x.catalogo, status: 'competing', ptw: p.price_to_win || x.catalogo.ptw };
      const m = (d?.perdendo || []).find(y => y.id === itemId);
      if (m) { m.current_price = p.current_price; if (p.price_to_win) m.price_to_win = p.price_to_win; m.diff = p.current_price && p.price_to_win ? p.current_price - p.price_to_win : m.diff; }
    }
  } catch (e) {}
}

async function entrar(idx, itemId, i, preco, qtd) {
  const E = ST[idx], x = E?.itens?.find(y => y.id === itemId), o0 = x?.opcoes?.[i];
  if (!o0) throw new Error('opção não encontrada — atualize a lista');
  if (!o0.podeEntrar) throw new Error('esta promoção não dá para entrar pelo painel (' + o0.tipoNome + ')');
  const o = { ...o0, preco: precoEscolhido(o0, preco) };
  if (o0.estoque) {   // relâmpago: unidades reservadas para a oferta
    const it0 = acharItem(idx, itemId), disp = +(it0?.available_quantity ?? 0);
    if (disp < o0.estoque.min) throw new Error(`a relâmpago exige pelo menos ${o0.estoque.min} unidades reservadas e o anúncio tem ${disp} em estoque`);
    o.qtd = Math.max(o0.estoque.min, Math.min(o0.estoque.max, disp, qtd > 0 ? Math.round(qtd) : o0.estoque.min));
  }
  const body = ENTRA[o.tipo](o);
  const r = o.tipo === 'PRICE_DISCOUNT' ? await trocarDescontoProprio(idx, itemId, body, null)
    : await F.mlReq(idx, 'post', '/seller-promotions/items/' + itemId + '?app_version=v2', body);
  const tambem = ['PRICE_DISCOUNT', 'SELLER_CAMPAIGN'].includes(o.tipo) ? await entrarCampanhasMesmoPreco(idx, itemId, o.preco) : [];
  // recalcula só este item
  const d = F.dados()[idx], it = [...(d?.semPromo || []), ...(d?.comPromo || [])].find(y => y.id === itemId);
  if (it) {
    it.sale_amount = o.preco;
    try {   // a entrada já foi aceita pelo ML: erro ao recalcular o card não vira "recusou"
      const novo = await opcoesItem(idx, await F.uid(idx), it, x.catalogo ? { status: x.catalogo.status, ptw: x.catalogo.ptw, s2price: x.catalogo.s2 } : null, await cm.custosErp(idx).catch(() => ({})));
      Object.assign(x, novo, { semPromo: false });
    } catch (e) {}
    moverParaComPromo(d, itemId);
  }
  marcarEntrou(x, o0, o.preco);
  for (const o2 of x.opcoes || []) if (o2.tipo === 'DEAL' && tambem.includes(o2.nome)) marcarEntrou(x, o2, o.preco);
  await atualizarCatalogo(idx, itemId, x);
  return { ok: true, resposta: r.data, item: x, qtd: o.qtd || null, tambem };
}

// Muda o preço de um anúncio que já tem desconto próprio ativo (ou em que o ML recusa criar um desconto próprio novo com
// "No candidates found for item"). O ML não aceita PUT no desconto próprio nem um segundo POST por cima. Então, pela
// lista de promoções do anúncio lida na hora (vale sempre o menor preço entre as promoções ativas):
//   1. tenta o POST (substitui, quando o ML aceita);
//   2. campanha de preço livre JÁ ATIVA no anúncio (campanha do vendedor / campanha do ML) → muda o preço dela (PUT);
//   3. campanha do vendedor disponível → entra nela com o preço novo (não fica nenhum momento sem desconto);
//   4. só desconto próprio: apaga e cria de novo — o ML leva de segundos a alguns minutos para liberar, por isso
//      repete por ~3 min; se não conseguir, recoloca o desconto anterior (também repetindo).
async function trocarDescontoProprio(idx, itemId, body, precoAnterior, fontes) {
  const req = (fontes || F).mlReq, ml = (fontes || F).ml, url = '/seller-promotions/items/' + itemId + '?app_version=v2', preco = +body.deal_price;
  let e1;
  try { return await req(idx, 'post', url, body); }
  catch (e) { if (e.response?.status >= 500) throw e; e1 = e; }
  let L = [];
  try { L = await ml(idx, '/seller-promotions/items/' + itemId, { app_version: 'v2' }); } catch (e) {}
  if (!Array.isArray(L)) L = [];
  const cabe = p => !(+p.max_discounted_price > 0) || (preco >= +p.min_discounted_price - 0.001 && preco <= +p.max_discounted_price + 0.001);
  const ativa = L.find(p => p.status === 'started' && p.id && ['SELLER_CAMPAIGN', 'DEAL'].includes(p.type) && cabe(p));
  if (ativa) try { return await req(idx, 'put', url, { promotion_id: ativa.id, promotion_type: ativa.type, deal_price: preco }); } catch (e) {}
  const c = L.find(p => p.type === 'SELLER_CAMPAIGN' && p.status === 'candidate' && p.id);
  if (c) try { return await req(idx, 'post', url, { promotion_id: c.id, promotion_type: 'SELLER_CAMPAIGN', deal_price: preco }); } catch (e) {}
  const proprio = L.find(p => p.type === 'PRICE_DISCOUNT' && p.status === 'started');
  if (!proprio) throw e1;   // não há desconto próprio para trocar: devolve a recusa original do ML
  if (!(precoAnterior > 0)) precoAnterior = +proprio.price || null;
  await req(idx, 'delete', url + '&promotion_type=PRICE_DISCOUNT');
  let erro;
  for (const espera of [5, 10, 15, 20, 25, 30, 30, 30, 30]) {
    await delay(espera * 1000);
    try { return await req(idx, 'post', url, body); } catch (e) { erro = e; }
  }
  if (precoAnterior > 0) for (let t = 0; t < 10; t++) {   // não conseguiu: recoloca o desconto que estava
    try { await req(idx, 'post', url, { ...body, deal_price: precoAnterior }); break; } catch (e2) { await delay(20000); }
  }
  throw erro;
}

// Depois de definir um preço escolhido pelo vendedor (desconto próprio / campanha do vendedor): entra também nas
// campanhas do ML disponíveis (ex.: Black Friday) que aceitam esse MESMO preço — o preço não muda, só ganha a campanha.
async function entrarCampanhasMesmoPreco(idx, itemId, preco, fontes) {
  const req = (fontes || F).mlReq, ml = (fontes || F).ml, nomes = [];
  try {
    const L = await ml(idx, '/seller-promotions/items/' + itemId, { app_version: 'v2' });
    for (const p of Array.isArray(L) ? L : []) {
      if (p.type !== 'DEAL' || p.status !== 'candidate' || !p.id || !(+p.max_discounted_price > 0)) continue;
      if (preco < +p.min_discounted_price - 0.001 || preco > +p.max_discounted_price + 0.001) continue;
      try { await req(idx, 'post', '/seller-promotions/items/' + itemId + '?app_version=v2', { promotion_id: p.id, promotion_type: 'DEAL', deal_price: preco }); nomes.push(p.name || 'Campanha'); } catch (e) {}
    }
  } catch (e) {}
  return nomes;
}

async function editar(idx, itemId, i, preco) {
  const E = ST[idx], x = E?.itens?.find(y => y.id === itemId), o = x?.opcoes?.[i];
  if (!o) throw new Error('opção não encontrada — atualize a lista');
  if (!o.podeEditar) throw new Error('esta promoção não dá para editar pelo painel (' + o.tipoNome + ')');
  const p = precoEscolhido(o, preco);
  const body = o.tipo === 'PRICE_DISCOUNT'
    // o ML exige as duas datas, no horário local (sem fuso); desconto já ativo: começa agora e mantém o fim
    ? { promotion_type: 'PRICE_DISCOUNT', deal_price: p, start_date: o.status === 'pending' && o.inicio ? String(o.inicio).slice(0, 19) : horaBR(), finish_date: fimDesconto(o.fim) }
    : { promotion_id: o.id, promotion_type: o.tipo, deal_price: p };
  let r;
  if (o.tipo === 'PRICE_DISCOUNT') r = await trocarDescontoProprio(idx, itemId, body, o.status === 'started' ? o.preco : null);
  else r = await F.mlReq(idx, 'put', '/seller-promotions/items/' + itemId + '?app_version=v2', body);
  const tambem = ['PRICE_DISCOUNT', 'SELLER_CAMPAIGN'].includes(o.tipo) ? await entrarCampanhasMesmoPreco(idx, itemId, p) : [];
  const d = F.dados()[idx], it = [...(d?.semPromo || []), ...(d?.comPromo || [])].find(y => y.id === itemId);
  if (it) {
    if (o.status === 'started') it.sale_amount = p;
    try {
      const novo = await opcoesItem(idx, await F.uid(idx), it, x.catalogo ? { status: x.catalogo.status, ptw: x.catalogo.ptw, s2price: x.catalogo.s2 } : null, await cm.custosErp(idx).catch(() => ({})));
      Object.assign(x, novo);
    } catch (e) {}
  }
  aplicarEntrou(x);
  for (const o2 of x.opcoes || []) if (o2.tipo === 'DEAL' && tambem.includes(o2.nome)) marcarEntrou(x, o2, p);
  await atualizarCatalogo(idx, itemId, x);
  return { ok: true, resposta: r.data, item: x, tambem };
}

// Erros conhecidos do ML ao entrar/editar promoção, em português e com o que fazer
function erroPromo(e, idx, itemId) {
  const d = e.response?.data, bruto = JSON.stringify(d || '') + ' ' + (e.message || '');
  const x = (ST[idx]?.itens || []).find(y => y.id === itemId), hoje = x?.precoAtual ? `R$ ${(+x.precoAtual).toFixed(2).replace('.', ',')}` : null;
  if (/CREDIBILITY_DISCOUNTED_PRICE|not credible/i.test(bruto))
    return { erro: `o ML não considera esse preço um desconto de verdade: ele precisa ser MENOR que o preço que o anúncio praticou nos últimos dias${hoje ? ` (hoje está saindo a ${hoje}${x?.ativa?.nome ? ', na promoção "' + x.ativa.nome + '"' : ''})` : ''}. Digite um preço abaixo disso ou deixe o anúncio na promoção em que já está.`, detalhe: null };
  if (/MINIMUM_DISCOUNT_PERCENT/i.test(bruto))
    return { erro: 'o ML exige no mínimo 5% de desconto sobre o preço cheio no desconto próprio. Use 5% ou mais, ou entre numa campanha que aceite esse preço.', detalhe: null };
  return { erro: d?.message || d?.error || e.message, detalhe: d?.cause || null };
}


// ─── Campanha de reserva (campanha do vendedor sempre ativa) ────────────────────────────────────────────────────────
// Para o anúncio nunca ficar sem promoção quando o ML não aprova nas campanhas dele: cada conta tem sempre uma
// "campanha do vendedor" (SELLER_CAMPAIGN) cobrindo os próximos dias. Faltando menos de 6 dias para a última acabar,
// cria a próxima (30 dias). Todo anúncio candidato entra no menor preço terminado em ,99 com margem ≥ 20%
// (custo do ERP, tarifa e frete do ML, imposto, embalagem); se nenhum preço permitido dá 20%, fica de fora.
const RESERVA_MARGEM = 20;
const STR = {};   // idx -> situação da última rodada
async function mlTenta(idx, path, q) {   // ML devolve 409 (internal_capacity_conflict) / 429 / 5xx de vez em quando: repete
  for (let t = 0; ; t++) { try { return await F.ml(idx, path, q); } catch (e) { const st = e.response?.status; if (t < 6 && (st === 409 || st === 429 || st >= 500 || !st)) { await delay(3000 * (t + 1)); continue; } throw e; } }
}
async function reserva(idx) {
  const S = STR[idx] = { rodando: true, inicio: new Date().toISOString(), criada: null, campanhas: [], entrou: 0, jaEstava: 0, semMargem: [], erros: [] };
  try {
    const uid = await F.uid(idx), erp = await cm.custosErp(idx).catch(() => ({}));
    const lista = async () => ((await mlTenta(idx, '/seller-promotions/users/' + uid, { app_version: 'v2' }))?.results || []).filter(p => p.type === 'SELLER_CAMPAIGN' && ['started', 'pending'].includes(p.status));
    let camps = await lista();
    const fim = p => Date.parse(/Z$|[+-]\d\d:\d\d$/.test(p.finish_date) ? p.finish_date : p.finish_date + '-03:00');
    const ultimo = camps.length ? Math.max(...camps.map(fim)) : 0;
    if (ultimo - Date.now() < 6 * 864e5) {
      const ini = Math.max(Date.now() + 15 * 60e3, ultimo - 864e5), fimN = ini + 30 * 864e5;
      const br = t => new Date(t - 3 * 3600e3).toISOString().slice(0, 19), dm = t => br(t).slice(8, 10) + '/' + br(t).slice(5, 7);
      // o ML recusa nome com "/" ("Invalid name"): nome pelos meses, igual às do Diego (ex.: "Dezembro Janeiro")
      const MES = ['Janeiro', 'Fevereiro', 'Marco', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
      const m1 = MES[+br(ini).slice(5, 7) - 1], m2 = MES[+br(fimN).slice(5, 7) - 1], nome = m1 === m2 ? m1 : m1 + ' ' + m2;
      const r = await F.mlReq(idx, 'post', '/seller-promotions/promotions?app_version=v2', { promotion_type: 'SELLER_CAMPAIGN', name: nome, sub_type: 'FLEXIBLE_PERCENTAGE', start_date: br(ini), finish_date: br(fimN).slice(0, 11) + '23:59:59' });
      S.criada = r.data; await delay(3000); camps = await lista();
    }
    const d = F.dados()[idx], itens = new Map([...(d?.semPromo || []), ...(d?.comPromo || [])].map(x => [x.id, x]));
    const pct = async (it, p) => { const m = await cm.margemPreco(F.ml, idx, uid, it, p, 0, erp); if (m?.erro) throw new Error(m.erro); return m ? m.pct : null; };
    for (const c of camps) {
      const C = { id: c.id, nome: c.name, status: c.status, fim: c.finish_date, candidatos: 0, entrou: 0 }; S.campanhas.push(C);
      let after = null;
      for (let pg = 0; pg < 60; pg++) {
        const q = { promotion_type: 'SELLER_CAMPAIGN', app_version: 'v2', limit: 50 }; if (after) q.search_after = after;
        const r = await mlTenta(idx, '/seller-promotions/promotions/' + c.id + '/items', q);
        const L = r?.results || [];
        for (const x of L) {
          if (x.status !== 'candidate') { if (x.status === 'pending' || x.status === 'started') S.jaEstava++; continue; }
          C.candidatos++;
          let it = itens.get(x.id);
          if (!it) { try { const y = await mlTenta(idx, '/items/' + x.id, { attributes: 'id,title,price,listing_type_id,category_id,seller_custom_field,attributes,variations' });
            if (y?.id) { y._sku = (y.attributes || []).find(a => a.id === 'SELLER_SKU')?.value_name || y.seller_custom_field || ''; it = y; itens.set(x.id, y); } } catch (e) {} }
          if (!it) { S.erros.push(x.id + ' anúncio não encontrado'); continue; }
          const lo = +x.min_discounted_price, hi = +x.max_discounted_price; if (!(hi > 0)) { S.erros.push(x.id + ' sem faixa de preço'); continue; }
          // regra do Diego (14/12): anúncio que está numa campanha do ML (ex.: Natal) entra na do vendedor com o MESMO preço,
          // para não ficar sem promoção quando a do ML acabar. Fora da faixa permitida, segue a regra da margem.
          let best = null;
          try {
            const P = await mlTenta(idx, '/seller-promotions/items/' + x.id, { app_version: 'v2' });
            // não copia: relâmpago (o Diego cuida, tem limite de unidades) nem campanha com coparticipação do ML (o preço tem a parte do ML)
            const ml = (Array.isArray(P) ? P : []).filter(p => p.status === 'started' && !['SELLER_CAMPAIGN', 'PRICE_DISCOUNT', 'LIGHTNING', 'SMART', 'PRICE_MATCHING', 'PRICE_MATCHING_MELI_ALL', 'UNHEALTHY_STOCK', 'PRE_NEGOTIATED'].includes(p.type) && !(+p.meli_percentage > 0) && +p.price > 0).map(p => +p.price);
            const pm = ml.length ? Math.min(...ml) : null;
            if (pm != null && pm >= lo - 0.005 && pm <= hi + 0.005) { best = r2(pm); S.replicadas = (S.replicadas || 0) + 1; }
          } catch (e) {}
          // menor preço ,99 com margem ≥ 20%: busca binária em cada trecho (acima e abaixo de R$ 79, onde o frete muda)
          const seg = async (a, b) => {
            let L0 = Math.ceil(a - 0.99), H = Math.floor(b - 0.99); if (H < L0) return;
            const mh = await pct(it, H + 0.99); if (!(mh >= RESERVA_MARGEM)) return;
            let ok = H; while (L0 < ok) { const mid = Math.floor((L0 + ok) / 2); const mm = await pct(it, mid + 0.99); if (mm >= RESERVA_MARGEM) ok = mid; else L0 = mid + 1; }
            if (best == null || ok + 0.99 < best) best = r2(ok + 0.99);
          };
          if (best == null) { try { await seg(Math.max(lo, 79), hi); if (lo < 79) await seg(lo, Math.min(hi, 78.99)); } catch (e) { S.erros.push(x.id + ' margem: ' + e.message); continue; } }
          if (best == null) { S.semMargem.push(it._sku || x.id); continue; }
          let feito = false, ult = '';
          for (let t = 0; t < 5 && !feito; t++) {
            try { await F.mlReq(idx, 'post', '/seller-promotions/items/' + x.id + '?app_version=v2', { promotion_id: c.id, promotion_type: 'SELLER_CAMPAIGN', deal_price: best }); feito = true; }
            catch (e) { ult = JSON.stringify(e.response?.data || e.message).slice(0, 160); const st = e.response?.status; if (st === 429 || st === 409 || /SIBLING|IN_PROCESS|went wrong|capacity/i.test(ult) || st >= 500) await delay(3000 * (t + 1)); else break; }
          }
          if (feito) { C.entrou++; S.entrou++; } else S.erros.push((it._sku || x.id) + ' ' + ult);
          await delay(150);
        }
        after = r?.paging?.searchAfter; if (!L.length || !after) break;
      }
    }
    S.semMargem = [...new Set(S.semMargem)];
  } catch (e) { S.erro = e.message; }
  S.rodando = false; S.fim = new Date().toISOString();
  console.log(`[reserva] conta ${idx}: entrou ${S.entrou}, sem margem ${S.semMargem.length}, erros ${S.erros.length}${S.criada ? ', criada ' + S.criada.id : ''}${S.erro ? ' ERRO ' + S.erro : ''}`);
  return S;
}
async function reservaTodas() { for (const idx of [0, 1, 2]) { if (STR[idx]?.rodando) continue; if (!F.dados()[idx]) continue; await reserva(idx).catch(() => {}); } }

function rotas(app, fontes) {
  F = fontes;
  for (const idx of [0, 1, 2]) try { const j = JSON.parse(fs.readFileSync(arq(idx))); ST[idx] = { status: 'pronto', em: j.em, itens: j.itens || [], feito: 0, total: 0, doDisco: true }; } catch (e) {}
  app.get('/ml/promos/:idx', (req, res) => {
    const idx = parseInt(req.params.idx), E = ST[idx];
    if (!E || (!E.itens && E.status !== 'carregando') || (E.doDisco && E.status === 'pronto' && F.dados()[idx])) { if (E) E.doDisco = false; carregar(idx).catch(() => {}); }
    const e = ST[idx] || { status: 'carregando' };
    res.json({ status: e.status, feito: e.feito || 0, total: e.total || 0, em: e.em || null, erro: e.erro || null, itens: e.itens || [] });
  });
  // inclui anúncios específicos na lista (anúncio recém-criado, ou itens de família que a lista principal ainda não trouxe)
  app.post('/ml/promos/:idx/incluir', require('express').json(), async (req, res) => {
    const idx = parseInt(req.params.idx), ids = (req.body?.ids || []).map(String).filter(x => /^MLB\d+$/.test(x)).slice(0, 50);
    if (!ids.length) return res.status(400).json({ erro: 'ids' });
    const E = ST[idx] = ST[idx] || { status: 'pronto', itens: [] }; E.itens = E.itens || [];
    const uid = await F.uid(idx), erp = await cm.custosErp(idx).catch(() => ({})), out = [];
    for (const id of ids) {
      try {
        const it = await F.ml(idx, '/items/' + id, { include_attributes: 'all' });
        it._sku = (it.attributes || []).find(a => a.id === 'SELLER_SKU')?.value_name || it.seller_custom_field || '';
        const r = await opcoesItem(idx, uid, it, null, erp);
        const x = { id, titulo: it.title, sku: it._sku, thumb: it.thumbnail, link: it.permalink, semPromo: !r.emPromo, catalogo: null, ...r };
        E.itens = E.itens.filter(y => y.id !== id); E.itens.unshift(x); out.push(x);
      } catch (e) { out.push({ id, erro: e.message }); }
    }
    salvar(idx); res.json({ ok: true, itens: out });
  });
  app.post('/ml/promos/:idx/recarregar', (req, res) => {
    const idx = parseInt(req.params.idx);
    if (ST[idx]?.status !== 'carregando') carregar(idx).catch(() => {});
    res.json({ ok: true });
  });
  app.post('/ml/promos/:idx/simular', require('express').json(), async (req, res) => {
    try { res.json(await simular(parseInt(req.params.idx), String(req.body?.item || ''), parseInt(req.body?.opcao), req.body?.preco)); }
    catch (e) { res.status(400).json({ erro: e.message }); }
  });
  app.post('/ml/promos/:idx/editar', require('express').json(), async (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    try { res.json(await editar(parseInt(req.params.idx), String(req.body?.item || ''), parseInt(req.body?.opcao), req.body?.preco)); }
    catch (e) { res.status(400).json(erroPromo(e, parseInt(req.params.idx), String(req.body?.item || ''))); }
  });
  app.post('/ml/promos/:idx/entrar', require('express').json(), async (req, res) => {
    try { res.json(await entrar(parseInt(req.params.idx), String(req.body?.item || ''), parseInt(req.body?.opcao), req.body?.preco, +req.body?.qtd || 0)); }
    catch (e) { res.status(400).json(erroPromo(e, parseInt(req.params.idx), String(req.body?.item || ''))); }
  });
  // admin: entra direto numa promoção (anúncio novo que ainda não está na lista). body: { item, promotion_id?, promotion_type, deal_price? }
  app.post('/ml/promos/:idx/entrar-direto', require('express').json(), async (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    const b = req.body || {}, item = String(b.item || ''), tipo = String(b.promotion_type || '');
    if (!/^MLB\d+$/.test(item) || !ENTRA[tipo]) return res.status(400).json({ erro: 'informe item (MLB...) e promotion_type válido' });
    const o = { id: b.promotion_id || null, tipo, ref: b.offer_id || null, preco: b.deal_price != null ? r2(+b.deal_price) : null, qtd: +b.stock || 0 };
    if (b.sair) { try { const r = await F.mlReq(parseInt(req.params.idx), 'delete', '/seller-promotions/items/' + item + '?app_version=v2&promotion_type=' + tipo + (o.id ? '&promotion_id=' + o.id : '')); return res.json({ ok: true, resposta: r.data }); } catch (e) { const d = e.response?.data; return res.status(400).json({ erro: d?.message || d?.error || e.message, detalhe: d?.cause || null }); } }
    try { const r = await F.mlReq(parseInt(req.params.idx), b.editar ? 'put' : 'post', '/seller-promotions/items/' + item + '?app_version=v2', b.editar ? { promotion_id: o.id, promotion_type: tipo, deal_price: o.preco } : ENTRA[tipo](o)); res.json({ ok: true, resposta: r.data }); }
    catch (e) { const d = e.response?.data; res.status(400).json({ erro: d?.message || d?.error || e.message, detalhe: d?.cause || null }); }
  });
  // atualiza a cada 6h (quando os dados do ML da conta estiverem prontos)
  setInterval(() => { for (const idx of [0, 1, 2]) if (F.dados()[idx] && ST[idx]?.status !== 'carregando') carregar(idx).catch(() => {}); }, 6 * 3600e3).unref?.();
  // campanha de reserva: confere 2x por dia (e 10 min depois de subir)
  setTimeout(() => reservaTodas().catch(() => {}), 10 * 60e3);
  setInterval(() => reservaTodas().catch(() => {}), 12 * 3600e3).unref?.();
  app.get('/ml/reserva/:idx', (req, res) => res.json(STR[parseInt(req.params.idx)] || {}));
  app.post('/ml/reserva/:idx/rodar', (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    const idx = parseInt(req.params.idx); if (![0, 1, 2].includes(idx)) return res.status(400).json({ erro: 'conta' });
    if (!STR[idx]?.rodando) reserva(idx).catch(() => {}); res.json({ ok: true });
  });
}
// usado pela extensão do Chrome (extensao.js): acha o anúncio nas três contas, com o cálculo que já está pronto
function localizar(itemId) {
  for (const idx of [0, 1, 2]) {
    const it = F && acharItem(idx, itemId); if (!it) continue;
    const x = ST[idx]?.itens?.find(y => y.id === itemId), c = x?.catalogo;
    return { idx, it, cat: c ? { status: c.status, ptw: c.ptw, s2price: c.s2 } : null, calc: x || null, calcEm: ST[idx]?.em || null };
  }
  return null;
}
module.exports = { rotas, opcoesItem, localizar, jaEmPromo, trocarDescontoProprio, entrarCampanhasMesmoPreco, fimDesconto };
