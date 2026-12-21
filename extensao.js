/**
 * Rotas usadas pela extensão do Chrome "Margem ML" (pasta extensao-margem): margem dentro das telas do Mercado Livre.
 * SÓ LEITURA: nada aqui entra em promoção nem muda preço. O login é o do painel (cookie da sessão, exigido no auth.js).
 *
 *  POST /ext/promos  { ids:['MLB..'], atualizar? }   opções de promoção de cada anúncio, com a margem (cálculo do promos_ml)
 *  POST /ext/margem  { id, preco, rebate? }          margem do anúncio num preço digitado
 *  POST /ext/vendas  { ids:['2000...'] }             lucro real de cada venda (nº do pedido ou do carrinho) — só administrador
 */
const express = require('express');
const cm = require('./custos_ml');
const r2 = v => Math.round(v * 100) / 100;
const MIN = 60e3;

// junta custo por pedido/envio e devolve o resultado da venda (mesma conta da apuração do ML)
function contaVenda({ pedidos, envios, rebates, custos, aliq, emb }) {
  const t = { receita: 0, custo: 0, tarifa: 0, frete: 0, rebate: 0, imposto: 0, embalagem: 0 }, itens = [], avisos = [];
  const cancelado = o => o.status === 'cancelled' || (o.refund > 0 && o.refund >= o.total - 0.01);
  const validos = pedidos.filter(o => !cancelado(o));
  if (!validos.length) return { cancelada: true, itens: pedidos.flatMap(o => o.itens.map(x => ({ sku: x.sku, q: x.q }))) };
  if (validos.length < pedidos.length) avisos.push('parte da venda foi cancelada');
  let semCusto = false;
  for (const o of validos) {
    for (const x of o.itens) {
      const receita = x.pu * x.q, c = custos[x.sku];
      t.receita += receita; t.tarifa += x.fee * x.q; t.imposto += receita * aliq;
      if (c == null) { semCusto = true; avisos.push('sem custo: ' + (x.sku || x.titulo || 'item sem SKU')); } else t.custo += c * x.q;
      itens.push({ sku: x.sku, titulo: x.titulo, q: x.q, pu: r2(x.pu), custoUn: c == null ? null : r2(c) });
    }
    t.rebate += rebates[o.id] || 0; t.embalagem += emb;
    if (o.refund > 0) avisos.push('tem devolução parcial de R$ ' + o.refund.toFixed(2).replace('.', ','));
    if (rebates[o.id] === null) avisos.push('rebate do ML não lido');
  }
  for (const s of new Set(validos.map(o => o.ship).filter(Boolean))) { if (envios[s] == null) avisos.push('frete ainda não informado pelo ML'); else t.frete += envios[s]; }
  const lucro = t.receita - t.custo - t.tarifa - t.frete - t.imposto - t.embalagem + t.rebate;
  for (const k of Object.keys(t)) t[k] = r2(t[k]);
  return { ...t, lucro: semCusto ? null : r2(lucro), pct: semCusto || !(t.receita > 0) ? null : Math.round(lucro / t.receita * 1000) / 10, itens, avisos: [...new Set(avisos)] };
}

function rotas(app, F) {
  const promos = require('./promos_ml');
  const NOMES = ['Zagodini', 'Com Amor de Mãe', 'Lufe'], CONTAS = [0, 1, 2];
  const acesso = (req, res, next) => (require('./auth').ativo() && !req.usuario) ? res.status(401).json({ erro: 'login' }) : next();
  const admin = (req, res, next) => (require('./auth').ativo() && !req.usuario?.admin) ? res.status(403).json({ erro: 'A margem das vendas é só para o administrador do painel.' }) : next();
  const erroTxt = e => e.response?.data?.message || e.message;
  async function paralelo(L, n, fn) { let i = 0; await Promise.all(Array.from({ length: Math.min(n, L.length) }, async () => { while (i < L.length) { const k = i++; await fn(L[k]); } })); }
  const cacheLimitado = max => { const m = new Map(); return { get: k => m.get(k), set: (k, v) => { m.delete(k); m.set(k, v); if (m.size > max) m.delete(m.keys().next().value); } }; };

  // ── anúncios ──
  const anuncios = cacheLimitado(800);   // id -> { em, idx, it }
  async function acharAnuncio(id) {
    const local = promos.localizar(id);   // já está na lista do painel
    if (local?.it) return local;
    const c = anuncios.get(id); if (c && Date.now() - c.em < 10 * MIN) return c;
    let erro;
    for (const idx of CONTAS) {
      try {
        const it = await F.ml(idx, '/items/' + id, { include_attributes: 'all' });
        for (const k of CONTAS) if (String(await F.uid(k)) === String(it.seller_id)) {
          it._sku = (it.attributes || []).find(a => a.id === 'SELLER_SKU')?.value_name || it.seller_custom_field || '';
          // anúncio de catálogo fora da lista do painel: busca na hora se está ganhando e o preço para ganhar
          let cat = null;
          if (it.catalog_listing) try { const p = await F.ml(k, '/items/' + id + '/price_to_win', { siteId: 'MLB', version: 'v2' }); if (p?.status) cat = { status: p.status === 'winning' ? 'winning' : 'competing', ptw: p.status === 'winning' ? null : (p.price_to_win || null), s2price: null }; } catch (e) {}
          const v = { em: Date.now(), idx: k, it, cat }; anuncios.set(id, v); return v;
        }
        throw new Error('anúncio de outro vendedor');
      } catch (e) { erro = e; if (e.message === 'anúncio de outro vendedor') break; }
    }
    throw erro;
  }
  // preço lido na hora no ML, numa cópia (não mexe na lista do painel)
  async function precoDeAgora(idx, it) {
    try { const s = await F.ml(idx, '/items/' + it.id + '/sale_price', { context: 'channel_marketplace' }); if (s?.amount > 0) return { ...it, price: s.amount, sale_amount: s.amount, regular_amount: s.regular_amount || null, original_price: s.regular_amount || null }; } catch (e) {}
    return it;
  }
  const calculados = cacheLimitado(800);
  async function opcoes(id, atualizar) {
    const pronto = calculados.get(id);
    if (!atualizar && pronto && Date.now() - pronto.em < 10 * MIN) return pronto.v;
    let A = await acharAnuncio(id);
    // cálculo guardado com preço diferente do que o anúncio tem agora não serve: refaz
    const agora = A.it.sale_amount || A.it.price, velho = A.calc && Math.abs((A.calc.precoAtual || 0) - agora) > 0.05;
    let x = !atualizar && !velho && A.calc, em = A.calcEm;
    if (!x) A = { ...A, it: await precoDeAgora(A.idx, A.it) };
    if (!x) { x = await promos.opcoesItem(A.idx, await F.uid(A.idx), A.it, A.cat, await cm.custosErp(A.idx).catch(() => ({}))); em = new Date().toISOString(); }
    const v = { id, conta: A.idx, empresa: NOMES[A.idx], titulo: A.it.title, sku: A.it._sku || '', em, cheio: +(A.it.regular_amount || A.it.original_price || x.opcoes?.find(o => o.original)?.original || A.it.price) || null,
      precoAtual: x.precoAtual, atual: x.atual, ativa: x.ativa || null, ganhar: x.ganhar ? { ptw: x.ganhar.ptw, m: x.ganhar.m, via: x.ganhar.via ? { nome: x.ganhar.via.nome, preco: x.ganhar.via.preco, m: x.ganhar.via.m } : null } : null,
      catalogo: A.cat ? { status: A.cat.status, ptw: A.cat.ptw || null } : null,
      opcoes: (x.opcoes || []).map(o => ({ id: o.id, tipo: o.tipo, tipoNome: o.tipoNome, nome: o.nome, situacao: o.situacao, preco: o.preco, original: o.original, meliPct: o.meliPct, rebate: o.rebate, faixa: o.faixa, livre: !!o.livre, inicio: o.inicio, fim: o.fim, catalogo: o.catalogo || null, m: o.m })) };
    if (atualizar || !A.calc) calculados.set(id, { em: Date.now(), v });
    return v;
  }
  app.post('/ext/promos', acesso, express.json(), async (req, res) => {
    const ids = [...new Set((req.body?.ids || []).map(String))].filter(x => /^MLB\d{6,12}$/.test(x)).slice(0, 60), out = {};
    await paralelo(ids, 4, async id => { try { out[id] = await opcoes(id, !!req.body.atualizar); } catch (e) { out[id] = { id, erro: erroTxt(e) }; } });
    res.json({ itens: out });
  });
  app.post('/ext/margem', acesso, express.json(), async (req, res) => {
    const id = String(req.body?.id || ''), preco = +req.body?.preco, rebate = Math.max(0, +req.body?.rebate || 0);
    if (!/^MLB\d{6,12}$/.test(id) || !(preco > 0 && preco < 1e6)) return res.status(400).json({ erro: 'informe o anúncio e o preço' });
    try { const A = await acharAnuncio(id); res.json({ id, preco: r2(preco), m: await cm.margemPreco(F.ml, A.idx, await F.uid(A.idx), A.it, r2(preco), rebate, await cm.custosErp(A.idx).catch(() => ({}))) }); }
    catch (e) { res.status(400).json({ erro: erroTxt(e) }); }
  });

  // ── vendas ──
  const vendas = cacheLimitado(1500); let ultimaConta = 0;
  const pedidoDe = o => ({ id: o.id, status: o.status, ship: o.shipping?.id || null, data: o.date_created, total: +o.total_amount || 0, desconto: (o.tags || []).includes('order_has_discount'),
    refund: (o.payments || []).reduce((a, p) => a + (+p.transaction_amount_refunded || 0), 0),
    itens: (o.order_items || []).map(x => ({ sku: x.item?.seller_sku || x.item?.seller_custom_field || '', titulo: x.item?.title || '', q: +x.quantity || 1, pu: +x.unit_price || 0, fee: +x.sale_fee || 0 })) });
  async function lerPedidos(idx, id) {   // o nº da tela pode ser o do carrinho (pack) ou o do pedido
    const naoE = e => [400, 403, 404].includes(e.response?.status);
    let pk = null;
    try { pk = await F.ml(idx, '/packs/' + id); } catch (e) { if (!naoE(e)) throw e; }
    if (!pk) { try { const o = await F.ml(idx, '/orders/' + id); if (!o.pack_id) return [pedidoDe(o)]; pk = await F.ml(idx, '/packs/' + o.pack_id); } catch (e) { if (naoE(e)) return null; throw e; } }
    const L = []; for (const o of pk.orders || []) L.push(pedidoDe(await F.ml(idx, '/orders/' + o.id)));
    return L.length ? L : null;
  }
  async function venda(id, dica) {
    const c = vendas.get(id); if (c && Date.now() - c.em < 10 * MIN) return c.v;
    let pedidos = null, conta = null;
    for (const idx of [...new Set([dica, ultimaConta, ...CONTAS])].filter(x => CONTAS.includes(x))) { pedidos = await lerPedidos(idx, id); if (pedidos) { conta = idx; break; } }
    if (!pedidos) throw new Error('venda não encontrada nas suas contas');
    ultimaConta = conta;
    const envios = {}, rebates = {}, custos = {};
    const bonus = {};
    for (const s of new Set(pedidos.map(o => o.ship).filter(Boolean))) {
      try { const k = await F.ml(conta, '/shipments/' + s + '/costs'), sh = await F.ml(conta, '/shipments/' + s).catch(() => null);
        const f = cm.freteEnvio(sh, k, pedidos.filter(o => o.ship === s).reduce((a, o) => a + o.total, 0)); envios[s] = f.custo; bonus[s] = f.bonusFlex; }
      catch (e) { envios[s] = null; } }
    for (const o of pedidos) {
      rebates[o.id] = 0; if (!o.desconto) continue;
      try { const d = await F.ml(conta, '/orders/' + o.id + '/discounts');
        rebates[o.id] = (d.details || []).filter(x => x.supplier?.funding_mode && x.supplier.funding_mode !== 'sale_fee').reduce((a, x) => a + (x.items || []).reduce((b, it) => b + Math.max(0, (+it.amounts?.total || 0) - (+it.amounts?.seller || 0)), 0), 0);
      } catch (e) { rebates[o.id] = null; }
    }
    const atual = await cm.custosErp(conta).catch(() => ({})), dia = new Date(pedidos[0].data).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const mapa = cm.custosNaData(conta, dia, atual);   // custo que valia no dia da venda
    for (const o of pedidos) for (const x of o.itens) { const c = cm.custoComFonte(conta, x.sku, mapa); custos[x.sku] = c && c.fonte !== 'planilha' ? c.v : null; }   // igual à apuração: só custo do ERP
    const emp = require('./config_empresas').porMlIdx(conta);
    const bonusFlex = Math.round(Object.values(bonus).reduce((a, b) => a + b, 0) * 100) / 100;
    const v = { id, conta, empresa: NOMES[conta], ...contaVenda({ pedidos, envios, rebates, custos, aliq: cm.aliquota(conta), emb: emp?.embalagem ?? 0 }), ...(bonusFlex ? { bonusFlex } : {}) };
    vendas.set(id, { em: Date.now(), v }); return v;
  }
  app.post('/ext/vendas', acesso, admin, express.json(), async (req, res) => {
    const ids = [...new Set((req.body?.ids || []).map(String))].filter(x => /^\d{16}$/.test(x)).slice(0, 60), out = {};
    const fazer = async id => { try { out[id] = await venda(id, out[ids[0]]?.conta); } catch (e) { out[id] = { id, erro: erroTxt(e) }; } };
    if (ids.length) await fazer(ids[0]);   // a 1ª descobre a conta; as outras da tela são da mesma
    await paralelo(ids.slice(1), 5, fazer);
    res.json({ vendas: out });
  });
}
module.exports = { rotas, contaVenda };
