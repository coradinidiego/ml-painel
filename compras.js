/**
 * Compras — necessidade de compra por fornecedor (Zagodini, Com Amor de Mãe e Lufe).
 *
 * Por produto (unitário — kits vendidos viram os componentes pela composição do ERP):
 *  - vendas, receita e lucro do período base (mesma apuração da tela Apuração, todos os canais, já com ADS e devoluções)
 *  - estoque: Bling = depósito Geral e depósito Full (Zagodini/Mãe) · Tiny = saldo (Lufe)
 *    + Full real do Mercado Livre (último "Envio para o Full") quando houver
 *  - a receber: pedidos de compra em aberto no Bling (últimos N dias)
 *  - fornecedor (cadastro do ERP) e custo (ERP)
 * A conta de quanto comprar (previsão, prazo do fornecedor, estoque de segurança, crescimento) é feita na tela.
 *
 *  GET  /compras                 página
 *  GET  /compras/dados?emp=0     último levantamento + andamento
 *  POST /compras/rodar  { emp, ini, fim, diasPedido }  refaz o levantamento (segundo plano)
 *  GET  /compras/cfg  · POST /compras/cfg { emp, forn, lead, minimo, obs }   prazo de entrega / pedido mínimo por fornecedor
 */
const fs = require('fs');
const path = require('path');
const DATA = require('./dados');

const DIR = path.join(DATA, 'apuracao_cache');
const arq = idx => path.join(DIR, `compras_${idx}.json`);
const ARQ_CFG = path.join(DATA, 'compras_cfg.json');
const EMPS = { 0: { key: 'zagodini', nome: 'Zagodini', erp: 'bling' }, 1: { key: 'mae', nome: 'Com Amor de Mãe', erp: 'bling' }, 2: { key: 'lufe', nome: 'Lufe', erp: 'tiny' } };
const ler = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
const gravar = (f, o) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); } catch (e) {} };
const delay = ms => new Promise(r => setTimeout(r, ms));
const K = s => String(s || '').trim().toUpperCase();
const r2 = v => Math.round((+v || 0) * 100) / 100;
const hojeSP = () => new Date(Date.now() - 3 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10);
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1;

const ST = {};   // idx → { rodando, fase, erro, inicio }
const P = {};    // idx → resultado

async function blingGet(c, url, params, t = 0) {
  try { await delay(360); return (await c.get(url, { params, timeout: 30000 })).data; }
  catch (e) { if ((e.response?.status === 429 || !e.response) && t < 6) { await delay(1500 * (t + 1)); return blingGet(c, url, params, t + 1); } throw e; }
}

/** Estoque Bling: { CODIGO: { id, nome, geral, full, kit } } — só produtos simples (kits e pais de variação não têm saldo próprio) */
async function estoqueBling(idx, st) {
  const c = require('./bling').client(idx), prods = {};
  st.fase = 'estoque no Bling: produtos';
  for (let pagina = 1; pagina <= 300; pagina++) {
    const d = await blingGet(c, '/produtos', { limite: 100, pagina, criterio: 2 });   // criterio 2 = ativos
    for (const p of d.data || []) if (p.codigo) prods[K(p.codigo)] = { id: p.id, nome: p.nome, formato: p.formato, codigo: p.codigo };
    if ((d.data || []).length < 100) break;
  }
  const deps = (await blingGet(c, '/depositos')).data || [];
  const ehFull = new Set(deps.filter(d => /full|fulfillment/i.test(d.descricao || '')).map(d => String(d.id)));
  const ign = new Set(deps.filter(d => d.desconsiderarSaldo && !ehFull.has(String(d.id))).map(d => String(d.id)));
  const simples = Object.values(prods).filter(p => p.formato === 'S'), porId = Object.fromEntries(simples.map(p => [String(p.id), K(p.codigo)]));
  const ids = Object.keys(porId);
  for (let i = 0; i < ids.length; i += 50) {
    st.fase = `estoque no Bling: ${Math.min(i + 50, ids.length)} de ${ids.length}`;
    const q = new URLSearchParams(); ids.slice(i, i + 50).forEach(id => q.append('idsProdutos[]', id));
    const d = await blingGet(c, '/estoques/saldos?' + q.toString());
    for (const s of d.data || []) {
      const k = porId[String(s.produto?.id)]; if (!k) continue;
      let geral = 0, full = 0;
      for (const x of s.depositos || []) { const v = +x.saldoFisico || 0; if (ehFull.has(String(x.id))) full += v; else if (!ign.has(String(x.id))) geral += v; }
      prods[k].geral = geral; prods[k].full = full;
    }
  }
  return prods;
}

/** Nome do fornecedor do pedido de compra: mesmo nome usado no cadastro dos produtos (fantasia ou razão social) */
async function nomesContatos(idx, ids, c) {
  const F = ler(path.join(DIR, `fornecedores_${idx}.json`), {}), C = ler(path.join(DIR, `compras_contatos_${idx}.json`), {}), out = {};
  for (const id of ids) {
    const k = String(id); if (!k || k === '0') continue;
    out[k] = F.nomes?.[k] || C[k];
    if (!out[k]) { try { const d = (await blingGet(c, '/contatos/' + k)).data || {}; out[k] = C[k] = (d.fantasia || d.nome || '').trim() || ('Fornecedor ' + k); } catch (e) { out[k] = 'Fornecedor ' + k; } }
  }
  gravar(path.join(DIR, `compras_contatos_${idx}.json`), C);
  return out;
}

/**
 * Pedidos de compra do Bling:
 *  - em aberto (todos): itens, dias em aberto; os dos últimos N dias entram como "a receber"
 *  - atendidos do último ano: prazo real = data do pedido → data de entrada da nota no estoque (dataOperacao da NF de entrada)
 *    (e → emissão da nota, que é quando o fornecedor faturou). Detalhes ficam em cache (pedido atendido não muda).
 */
async function comprasBling(idx, dias, st) {
  const c = require('./bling').client(idx), lim = ymd(new Date(hojeSP().getTime() - dias * 864e5)), lim1a = ymd(new Date(hojeSP().getTime() - 365 * 864e5));
  const HC = ler(path.join(DIR, `compras_hist_${idx}.json`), { ped: {}, nf: {} });
  const det = async p => {
    if (HC.ped[p.id] && p.situacao?.valor === 1) return HC.ped[p.id];
    const d = (await blingGet(c, '/pedidos/compras/' + p.id)).data || {};
    const o = { id: p.id, numero: p.numero, data: p.data, prevista: d.dataPrevista && !/^0000/.test(d.dataPrevista) ? d.dataPrevista : null, forn: String(p.fornecedor?.id || d.fornecedor?.id || ''), total: +p.total || 0, sit: p.situacao?.valor,
      itens: (d.itens || []).map(i => ({ sku: K(i.produto?.codigo || i.codigo), nome: i.descricao || '', q: +i.quantidade || 0, v: +i.valor || 0, nf: i.notaFiscal?.id ? String(i.notaFiscal.id) : null, qnf: +i.notaFiscal?.quantidade || 0 })) };
    if (p.situacao?.valor === 1) HC.ped[p.id] = o;
    return o;
  };
  // em aberto (0) e em andamento (3)
  const abertos = [];
  for (const sit of [0, 3]) for (let pagina = 1; pagina <= 30; pagina++) {
    st.fase = 'pedidos de compra em aberto';
    const d = await blingGet(c, '/pedidos/compras', { limite: 100, pagina, valorSituacao: sit });
    abertos.push(...(d.data || [])); if ((d.data || []).length < 100) break;
  }
  const AB = [];
  for (const p of abertos) { try { AB.push(await det(p)); } catch (e) {} }
  // atendidos do último ano (a lista vem do mais antigo para o mais novo: percorre tudo e filtra pela data)
  const atend = [];
  for (let pagina = 1; pagina <= 60; pagina++) {
    st.fase = 'histórico de pedidos de compra: página ' + pagina;
    const d = await blingGet(c, '/pedidos/compras', { limite: 100, pagina, valorSituacao: 1 });
    for (const p of d.data || []) if ((p.data || '') >= lim1a) atend.push(p);
    if ((d.data || []).length < 100) break;
  }
  const AT = []; let n = 0;
  for (const p of atend) { st.fase = `histórico de pedidos de compra: ${++n} de ${atend.length}`; try { AT.push(await det(p)); } catch (e) {} }
  // notas de entrada ligadas aos pedidos (data de emissão e data de entrada no estoque)
  const nfs = [...new Set([...AT, ...AB].flatMap(p => p.itens.map(i => i.nf)).filter(Boolean))].filter(id => !HC.nf[id]);
  n = 0;
  for (const id of nfs) {
    st.fase = `notas de entrada: ${++n} de ${nfs.length}`;
    try { const d = (await blingGet(c, '/nfe/' + id)).data || {}; HC.nf[id] = { numero: d.numero, emissao: (d.dataEmissao || '').slice(0, 10) || null, entrada: /^0000/.test(d.dataOperacao || '') ? null : (d.dataOperacao || '').slice(0, 10) || null }; } catch (e) {}
  }
  gravar(path.join(DIR, `compras_hist_${idx}.json`), HC);
  const nomes = await nomesContatos(idx, [...new Set([...AT, ...AB].map(p => p.forn))], c);
  const hoje = ymd(hojeSP());
  // a receber (itens ainda sem nota) dos pedidos em aberto recentes
  const porSku = {};
  for (const p of AB) {
    if ((p.data || '') < lim) continue;
    for (const i of p.itens) { if (!i.sku || i.nf) continue; const o = porSku[i.sku] ||= { q: 0, pedidos: [] }; o.q += i.q; if (!o.pedidos.includes(p.numero)) o.pedidos.push(p.numero); }
  }
  const pedidos = AB.map(p => ({ numero: p.numero, data: p.data, prevista: p.prevista, forn: nomes[p.forn] || 'Sem fornecedor', total: p.total, dias: diasEntre(p.data, hoje) - 1, sit: p.sit, recente: (p.data || '') >= lim,
    itens: p.itens.map(i => ({ sku: i.sku, nome: i.nome, q: i.q, v: i.v, recebido: !!i.nf })) })).sort((a, b) => (a.data || '').localeCompare(b.data || ''));
  // prazo real por pedido atendido: pedido → entrada (a primeira nota que chegou; se veio em mais de uma, a última também)
  const hist = [];
  for (const p of AT) {
    const nf = [...new Set(p.itens.map(i => i.nf).filter(Boolean))].map(id => HC.nf[id]).filter(Boolean);
    const ent = nf.map(x => x.entrada || x.emissao).filter(Boolean).sort(), emi = nf.map(x => x.emissao).filter(Boolean).sort();
    if (!ent.length) continue;
    const qPed = p.itens.reduce((a, i) => a + i.q, 0), qOk = p.itens.filter(i => i.nf).reduce((a, i) => a + i.q, 0);
    hist.push({ numero: p.numero, forn: nomes[p.forn] || 'Sem fornecedor', data: p.data, emissao: emi[0] || null, entrada: ent[0], entradaUlt: ent[ent.length - 1],
      dias: Math.max(0, diasEntre(p.data, ent[0]) - 1), diasFat: emi[0] ? Math.max(0, diasEntre(p.data, emi[0]) - 1) : null, semEntrada: !nf.some(x => x.entrada), atendido: qPed ? qOk / qPed : null, total: p.total });
  }
  // resumo por fornecedor
  const prazos = {};
  for (const h of hist) (prazos[h.forn] ||= []).push(h);
  const med = a => { const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length ? (b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2) : null; };
  for (const f of Object.keys(prazos)) {
    const L = prazos[f].sort((a, b) => b.data.localeCompare(a.data)), d = L.map(x => x.dias), fa = L.map(x => x.diasFat).filter(x => x != null), at = L.map(x => x.atendido).filter(x => x != null);
    prazos[f] = { n: L.length, mediana: med(d), media: r2(d.reduce((a, x) => a + x, 0) / d.length), min: Math.min(...d), max: Math.max(...d), fat: med(fa), atendido: at.length ? r2(at.reduce((a, x) => a + x, 0) / at.length) : null, ultimos: L.slice(0, 12) };
  }
  return { porSku, pedidos, prazos };
}

/** Estoque Tiny (Lufe): { CODIGO: { id, nome, geral } } — pula os kits (estoque virtual) */
async function estoqueTiny(st, kits) {
  const tiny = require('./tiny'), prods = {};
  st.fase = 'estoque no Tiny: produtos';
  for (let pagina = 1, total = 1; pagina <= total && pagina <= 60; pagina++) {
    const ret = await tiny.chamar('produtos.pesquisa.php', { pesquisa: '', pagina });
    if (ret.vazio) break; total = parseInt(ret.numero_paginas || 1);
    for (const x of ret.produtos || []) { const p = x.produto; if (p?.codigo && p.situacao !== 'I') prods[K(p.codigo)] = { id: p.id, nome: p.nome, codigo: p.codigo, gtin: p.gtin, variacao: p.tipoVariacao }; }
    await delay(1100);
  }
  const L = Object.entries(prods).filter(([k, p]) => !kits[k] && p.variacao !== 'P');
  let n = 0;
  for (const [k, p] of L) {
    st.fase = `estoque no Tiny: ${++n} de ${L.length}`;
    try { const r = await tiny.chamar('produto.obter.estoque.php', { id: p.id }); p.geral = +(r.produto?.saldo ?? 0) || 0; p.reservado = +(r.produto?.saldoReservado ?? 0) || 0; }
    catch (e) {}
    await delay(1100);
  }
  return prods;
}

async function rodar(idx, { ini, fim, diasPedido = 60 } = {}) {
  if (ST[idx]?.rodando) return;
  const st = ST[idx] = { rodando: true, fase: 'iniciando', erro: null, inicio: new Date().toISOString() };
  try {
    const E = EMPS[idx], cm = require('./custos_ml'), FO = require('./fornecedores');
    if (!ini || !fim) { fim = ymd(new Date(hojeSP().getTime() - 864e5)); ini = ymd(new Date(hojeSP().getTime() - 90 * 864e5)); }
    // 1) vendas do período base (apuração: todos os canais, com ADS e devoluções)
    st.fase = 'vendas do período';
    const res = await require('./apuracao_mkt').resultado({ emp: E.key, ini, fim });
    if ((res.pendentes || []).length) throw new Error('vendas do período ainda não baixadas na Apuração (' + ini + ' a ' + fim + ') — baixe o período na tela Apuração ou escolha outro');
    const erp = await cm.custosErp(idx).catch(() => ({}));
    // estoque primeiro: a lista de produtos do Bling diz quais códigos são kit (formato E)
    let est = {}, receber = { porSku: {}, pedidos: [], prazos: {} };
    if (E.erp === 'bling') { est = await estoqueBling(idx, st); try { receber = await comprasBling(idx, diasPedido, st); } catch (e) { console.warn('[compras] pedidos de compra', e.message); } }
    const kits = { ...cm.kits(idx) };
    if (E.erp === 'bling') {
      // kit vendido que não está no mapa de composições (o mapa diário às vezes perde kits): busca a composição agora
      const falta = [...new Set((res.linhas || []).map(l => K(l.sku)))].filter(k => est[k]?.formato === 'E' && !kits[k]);
      if (falta.length) {
        const c = require('./bling').client(idx), idCod = Object.fromEntries(Object.values(est).map(p => [String(p.id), K(p.codigo)]));
        let n = 0;
        for (const k of falta) {
          st.fase = `composição dos kits: ${++n} de ${falta.length}`;
          try { const d = (await blingGet(c, '/produtos/' + est[k].id)).data || {};
            const comp = (d.estrutura?.componentes || []).map(x => ({ codigo: idCod[String(x.produto?.id)] || K(x.produto?.codigo), qtd: +x.quantidade || 0 })).filter(x => x.codigo && x.qtd > 0);
            if (comp.length) kits[k] = comp; } catch (e) {}
        }
        if (Object.keys(kits).length > Object.keys(cm.kits(idx)).length) cm.salvarKits(idx, kits);
      }
    }
    const it = {};   // CODIGO unitário → dados
    const novo = (k, nome) => it[k] ||= { sku: k, nome: nome || '', q: 0, rec: 0, luc: 0, ped: 0, diasV: {}, canais: {}, comoKit: 0, ultVenda: null, primVenda: null };
    let semCusto = 0;
    for (const l of res.linhas || []) {
      if (l.pedido === 'ADS' || !(l.qtd > 0)) continue;
      const fr = l.receita > 0 ? Math.max(0, 1 - (l.devolucao || 0) / l.receita) : 1, qv = l.qtd * fr;   // unidades que ficaram vendidas
      if (qv <= 0.0001) continue;
      const rec = (l.receita || 0) - (l.devolucao || 0), luc = l.lucro || 0, S = K(l.sku), comp = kits[S];
      if (!S) continue;   // linha sem código
      // kit: reparte entre os componentes pelo custo (sem custo, pela quantidade)
      const partes = Array.isArray(comp) && comp.length ? comp.map(c => ({ k: K(c.codigo), q: c.qtd, c: cm.custoComFonte(idx, c.codigo, erp)?.v })) : [{ k: S, q: 1, c: null }];
      const pesoTot = partes.reduce((a, p) => a + (p.c != null ? p.c * p.q : 0), 0), qTot = partes.reduce((a, p) => a + p.q, 0);
      for (const p of partes) {
        const peso = pesoTot > 0 ? (p.c || 0) * p.q / pesoTot : p.q / qTot, x = novo(p.k, partes.length === 1 && !comp ? l.descricao : '');
        x.q += qv * p.q; x.rec += rec * peso; x.luc += luc * peso; x.ped++;
        if (comp) x.comoKit += qv * p.q;
        x.canais[l.canal] = (x.canais[l.canal] || 0) + qv * p.q; x.diasV[l.data] = 1;
        if (!x.ultVenda || l.data > x.ultVenda) x.ultVenda = l.data; if (!x.primVenda || l.data < x.primVenda) x.primVenda = l.data;
      }
      if (l.custoUn == null) semCusto++;
    }
    // 2) estoque do Tiny (Lufe) — o do Bling já foi lido acima
    if (E.erp === 'tiny') est = await estoqueTiny(st, kits);
    // 3) Full real do ML (último "Envio para o Full"), kits abertos nos componentes
    const fullML = {}; let fullEm = null;
    const FP = ler(path.join(DIR, 'full_plano.json'), null), FC = FP?.contas?.find(c => c.idx === idx);
    if (FC && Date.now() - Date.parse(FP.em) < 2 * 864e5) {   // só se o levantamento do Full for recente (senão vale o depósito Full do Bling, que recebe os envios)
      fullEm = FP.em;
      for (const r of FC.reposicao || []) {
        const S = K(r.sku), comp = kits[S], n = (r.full || 0) + (r.transf || 0);
        for (const c of Array.isArray(comp) && comp.length ? comp : [{ codigo: S, qtd: 1 }]) fullML[K(c.codigo)] = (fullML[K(c.codigo)] || 0) + n * c.qtd;
      }
    }
    // 4) junta: tudo que vendeu + tudo que tem estoque
    st.fase = 'montando';
    const chaves = new Set([...Object.keys(it), ...Object.entries(est).filter(([, p]) => (p.geral || 0) + (p.full || 0) > 0).map(([k]) => k), ...Object.keys(receber.porSku)]);
    const itens = [];
    for (const k of chaves) {
      if (kits[k] || est[k]?.formato === 'V') continue;   // kit: o estoque e a venda já foram para os componentes · pai de variação não tem estoque próprio
      const v = it[k] || {}, e = est[k] || {}, cu = cm.custoComFonte(idx, k, erp);
      itens.push({
        sku: e.codigo || k, nome: e.nome || v.nome || '', forn: FO.fornecedor(idx, k) || 'Sem fornecedor',
        custo: cu?.v != null ? r2(cu.v) : null, q: r2(v.q || 0), rec: r2(v.rec), luc: r2(v.luc), ped: v.ped || 0, diasVenda: Object.keys(v.diasV || {}).length,
        comoKit: r2(v.comoKit || 0), canais: Object.fromEntries(Object.entries(v.canais || {}).map(([c, n]) => [c, r2(n)])), ultVenda: v.ultVenda || null, primVenda: v.primVenda || null,
        geral: e.geral ?? null, fullBling: idx === 2 ? null : (e.full ?? null), fullML: k in fullML ? fullML[k] : null,
        receber: receber.porSku[k]?.q || 0, pedidosCompra: receber.porSku[k]?.pedidos || [], semCadastro: !est[k],
      });
    }
    P[idx] = { em: new Date().toISOString(), emp: E.nome, idx, base: { ini, fim, dias: diasEntre(ini, fim) }, fullEm, diasPedido, pedidosCompra: receber.pedidos, prazos: receber.prazos || {}, linhasSemCusto: semCusto, itens };
    gravar(arq(idx), P[idx]);
  } catch (e) { st.erro = (st.fase ? st.fase + ' · ' : '') + (e.response?.data?.error?.description || e.response?.data?.message || e.message); console.warn('[compras]', idx, st.erro); }
  st.rodando = false; st.fase = null;
}

module.exports = function (app) {
  const admin = (req, res) => { if (require('./auth').ativo() && !req.usuario?.admin) { res.status(403).json({ erro: 'só admin' }); return false; } return true; };
  for (const i of [0, 1, 2]) P[i] = ler(arq(i), null);
  // todo dia às 5h (Brasília) refaz o levantamento das 3 empresas com o período padrão (últimos 90 dias), uma de cada vez
  let ultimoAuto = null;
  setInterval(async () => {
    const h = hojeSP(), dia = ymd(h);
    if (h.getUTCHours() !== 5 || ultimoAuto === dia) return; ultimoAuto = dia;
    for (const i of [0, 1, 2]) { const b = P[i]?.base, n = b ? b.dias : 90; const fim = ymd(new Date(h.getTime() - 864e5)), ini = ymd(new Date(h.getTime() - n * 864e5)); await rodar(i, { ini, fim, diasPedido: P[i]?.diasPedido || 60 }).catch(() => {}); }
  }, 10 * 60e3).unref?.();
  app.get('/compras', (req, res) => res.sendFile(path.join(__dirname, 'compras.html')));
  app.get('/compras/dados', (req, res) => { const i = +req.query.emp || 0; res.json({ ...(ST[i] || {}), plano: P[i], cfg: ler(ARQ_CFG, {})[i] || {} }); });
  app.post('/compras/rodar', require('express').json(), (req, res) => {
    if (!admin(req, res)) return;
    const b = req.body || {}, i = +b.emp || 0, ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    if (!EMPS[i]) return res.status(400).json({ erro: 'empresa' });
    rodar(i, { ini: ok(b.ini) ? b.ini : null, fim: ok(b.fim) ? b.fim : null, diasPedido: +b.diasPedido || 60 }).catch(() => {});
    res.json({ ok: true });
  });
  app.post('/compras/cfg', require('express').json(), (req, res) => {
    if (!admin(req, res)) return;
    const b = req.body || {}, i = +b.emp || 0, C = ler(ARQ_CFG, {}), f = String(b.forn || '').slice(0, 120);
    if (!f) return res.status(400).json({ erro: 'fornecedor' });
    const o = ((C[i] ||= {})[f] ||= {});
    for (const k of ['lead', 'minimo', 'seg']) if (b[k] !== undefined) { if (b[k] === null || b[k] === '') delete o[k]; else o[k] = +b[k] || 0; }
    if (b.obs !== undefined) o.obs = String(b.obs || '').slice(0, 300);
    gravar(ARQ_CFG, C); res.json({ ok: true, cfg: C[i] });
  });
};
