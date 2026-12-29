/**
 * Painel da TV — pedidos do dia por empresa, no fluxo da expedição:
 *     Emitir NF  →  A empacotar  →  Empacotados      (+ enviados hoje e próximos dias)
 *
 *  - Mercado Livre: direto da API do ML (ml_envios.js), por pacote.
 *  - Demais canais: ERP — Bling (Zagodini idx 0, Com Amor de Mãe idx 1) e Tiny (Magazine Lufe),
 *    por situação do pedido (mapeada em /tv/config). Só pedidos dos últimos 15 dias.
 *
 *  /tv               tela da TV (login OU link com chave)
 *  /tv/dados         JSON agregado (atualiza em segundo plano a cada ~90s enquanto a TV estiver aberta)
 *  /tv/config        mapeamento de situações (admin)
 *  /tv/diagnostico   pacotes do ML por status/substatus (admin)
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const DATA = require('./dados');
const bling = require('./bling');
const tiny = require('./tiny');
const mlEnvios = require('./ml_envios');
const amazon = require('./amazon');

const ARQ_CFG = path.join(DATA, 'tv_config.json');
const ARQ_CANAL_TINY = path.join(DATA, 'apuracao_cache', 'tv_tiny_canal.json');
const ARQ_PED_TINY = path.join(DATA, 'apuracao_cache', 'tiny_lufe_pedidos.json');
const INTERVALO = 90 * 1000;
const JANELA_DIAS = 15;
const delay = ms => new Promise(r => setTimeout(r, ms));

const EMPRESAS = [
  { id: 'lufe',     nome: 'Magazine Lufe',   logo: 'lufe',     erp: 'tiny',          ml: 'Lufe', amazon: 'lufe',     canais: ['Mercado Livre', 'Amazon', 'Shopee', 'Shein', 'TikTok'] },
  { id: 'zagodini', nome: 'Zagodini',        logo: 'zagodini', erp: 'bling', idx: 0, ml: 'Zagodini', amazon: 'zagodini', canais: ['Mercado Livre', 'Amazon', 'Shopee', 'Shein'] },
  { id: 'mae',      nome: 'Com Amor de Mãe', logo: 'mae',      erp: 'bling', idx: 1, ml: 'Mae', amazon: 'mae',      canais: ['Mercado Livre', 'Amazon', 'Shopee', 'Shein', 'TikTok'] },
];
const MARKETPLACES = ['Mercado Livre', 'Amazon', 'Shopee', 'Shein', 'TikTok'];
const ETAPAS = ['emitirNF', 'aEmpacotar', 'empacotado', 'enviado'];
const ROTULO = { emitirNF: 'Emitir NF', aEmpacotar: 'A empacotar', empacotado: 'A coletar', enviado: 'Enviado', ignorar: 'Ignorar' };
const TINY_SITUACOES = ['Em aberto', 'Aprovado', 'Preparando envio', 'Faturado', 'Pronto para envio', 'Enviado', 'Entregue', 'Não Entregue', 'Cancelado', 'Dados incompletos'];

// ─── Config ────────────────────────────────────────────────────────────────
const vazio = () => ({ emitirNF: [], aEmpacotar: [], empacotado: [], enviado: [] });
function cfgPadrao() {
  return {
    versao: 2,
    tiny: { emitirNF: ['Em aberto', 'Aprovado', 'Preparando envio'], aEmpacotar: ['Faturado'], empacotado: ['Pronto para envio'], enviado: ['Enviado'] },
    bling: { 0: { ...vazio(), emitirNF: [6], aEmpacotar: [15], enviado: [9] }, 1: { ...vazio(), emitirNF: [6], aEmpacotar: [15], enviado: [9] } },
    configurado: false,
  };
}
function getCfg() {
  let c; try { c = JSON.parse(fs.readFileSync(ARQ_CFG)); } catch (e) { return cfgPadrao(); }
  if (c.versao !== 2) { // config antiga (sem "Emitir NF"): Tiny volta ao padrão novo, Bling ganha a etapa vazia
    const p = cfgPadrao();
    c = { ...p, bling: Object.fromEntries(Object.entries(c.bling || p.bling).map(([k, v]) => [k, { ...vazio(), ...v }])), configurado: false };
  }
  return c;
}
function salvarCfg(c) { fs.writeFileSync(ARQ_CFG, JSON.stringify({ ...c, versao: 2 }, null, 2)); }

// ─── Utilidades ────────────────────────────────────────────────────────────
function canalDe(nome) {
  const s = String(nome || '').toLowerCase();
  if (/mercado ?livre|mercadolivre|meli|\bml\b/.test(s)) return 'Mercado Livre';
  if (/amazon/.test(s)) return 'Amazon';
  if (/shopee/.test(s)) return 'Shopee';
  if (/shein/.test(s)) return 'Shein';
  if (/tik ?tok/.test(s)) return 'TikTok';
  return 'Outros';
}
const hojeIso = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const isoMenosDias = (iso, d) => new Date(new Date(iso + 'T12:00:00Z').getTime() - d * 864e5).toISOString().slice(0, 10);
const isoToBr = iso => iso.split('-').reverse().join('/');
const brToIso = br => /^\d{2}\/\d{2}\/\d{4}$/.test(br || '') ? br.split('/').reverse().join('-') : (br || '').slice(0, 10);
function prazo(dataIso, hoje) {
  if (!dataIso || dataIso < '2000-01-01') return 'hoje';
  if (dataIso < hoje) return 'atrasado';
  if (dataIso === hoje) return 'hoje';
  return 'futuro';
}

// ─── Bling ─────────────────────────────────────────────────────────────────
function qs(params) { // Bling exige idsSituacoes[]=6&idsSituacoes[]=15 (axios serializaria errado)
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) (Array.isArray(v) ? v : [v]).forEach(x => u.append(k, x));
  return u.toString();
}
async function blingGet(c, url, params, tent = 5) {
  for (let t = 0; t < tent; t++) {
    try { return (await c.get(url + (params ? '?' + qs(params) : ''), { timeout: 30000 })).data; }
    catch (e) { if (e.response?.status === 429 && t < tent - 1) { await delay(3000 * (t + 1)); continue; } throw e; }
  }
}
async function blingListar(idx, ids, extra = {}) {
  if (!ids?.length) return [];
  const c = bling.client(idx), todos = [];
  for (let pagina = 1; pagina <= 20; pagina++) {
    const d = await blingGet(c, '/pedidos/vendas', { limite: 100, pagina, 'idsSituacoes[]': ids, ...extra });
    const items = d?.data || [];
    todos.push(...items);
    if (items.length < 100) break;
    await delay(400);
  }
  return todos;
}
const _canaisBling = {};
async function canaisBling(idx) {
  if (_canaisBling[idx] && Date.now() - _canaisBling[idx].ts < 6 * 3600e3) return _canaisBling[idx].mapa;
  const mapa = await bling.getCanaisVenda(idx).catch(() => ({}));
  _canaisBling[idx] = { ts: Date.now(), mapa };
  return mapa;
}
async function situacoesBling(idx) {
  const c = bling.client(idx);
  const mods = (await blingGet(c, '/situacoes/modulos'))?.data || [];
  const vendas = mods.find(m => /venda/i.test(m.nome || m.descricao || '')) || mods[0];
  if (!vendas) return [];
  const sits = (await blingGet(c, `/situacoes/modulos/${vendas.id}`))?.data || [];
  return sits.map(s => ({ id: s.id, nome: s.nome || s.descricao || String(s.id) }));
}
function canalBling(canais, p) { // Bling não devolve o nome das lojas: usa o número do pedido no marketplace
  const porLoja = canalDe(canais[p.loja?.id] || '');
  return porLoja !== 'Outros' ? porLoja : (canalPeloNumero(p.numeroLoja) || 'Outros');
}
async function coletarBling(emp, cfg, hoje) {
  const m = { ...vazio(), ...(cfg.bling[emp.idx] || {}) };
  const canais = await canaisBling(emp.idx);
  const janela = { dataInicial: isoMenosDias(hoje, JANELA_DIAS), dataFinal: hoje };
  const linhas = [];
  for (const etapa of ['emitirNF', 'aEmpacotar', 'empacotado']) {
    for (const p of await blingListar(emp.idx, m[etapa], janela)) {
      linhas.push({ tipo: etapa, canal: canalBling(canais, p), prazo: prazo((p.dataPrevista || '').slice(0, 10), hoje), num: String(p.numeroLoja || '') });
    }
    await delay(350);
  }
  for (const p of await blingListar(emp.idx, m.enviado, { dataAlteracaoInicial: hoje, dataAlteracaoFinal: hoje })) {
    linhas.push({ tipo: 'enviado', canal: canalBling(canais, p), prazo: 'hoje' });
  }
  // Shein, Shopee e TikTok Shop têm fluxo próprio no Bling: Em aberto = sem nota · Atendido = a empacotar · Verificado = empacotado
  let out = linhas;
  for (const canal of Object.keys(FLUXO_VERIFICADO)) {
    try {
      const l = await coletarFluxoBling(emp, canal, canais, hoje, janela);
      if (l) out = [...out.filter(x => x.canal !== canal), ...l];
    } catch (e) { console.warn('[tv]', canal, 'Bling', emp.id, e.message); }
  }
  return out;
}

// canal -> como reconhecer o pedido pelo número no marketplace (para achar a loja no Bling)
const FLUXO_VERIFICADO = { Shein: /^GSH/i, Shopee: /^\d{6}[A-Z0-9]{8}$/i, Amazon: /^\d{3}-\d{7}-\d{7}$/, TikTok: /^\d{18,19}$/ };

const SIT = { emAberto: 6, atendido: 9, verificado: 24 };

// Status dos pedidos direto na Shopee (só lojas com a Shopee conectada no painel). Cache de 3 min por pedido.
const _stShp = {}, _criadoShp = {}, _carrierShp = {}, _coletadoShp = {}, _limShp = {}, _nfShp = {};   // _limShp: ship_by_date da Shopee (prazo real de envio, já com feriados)   // order_sn -> status / create_time (segundos)
async function statusShopee(empId, sns) {
  let sp;
  try { sp = require('./shopee').loja(empId); } catch (e) { return null; }
  if (!sp.getTokens().access_token || !sns.length) return null;
  const agora = Date.now(), out = {}, faltam = [];
  for (const sn of sns) { const c = _stShp[sn]; if (c && agora - c.ts < 3 * 60e3) out[sn] = c.st; else faltam.push(sn); }
  try {
    for (let i = 0; i < faltam.length; i += 50) {
      const d = await sp.shopeeGet('/api/v2/order/get_order_detail', { order_sn_list: faltam.slice(i, i + 50).join(','), response_optional_fields: 'shipping_carrier,pickup_done_time,pay_time,ship_by_date,invoice_data' });
      for (const o of d.response?.order_list || []) { out[o.order_sn] = o.order_status; _nfShp[o.order_sn] = o.order_status === 'READY_TO_SHIP' && !!o.invoice_data && o.invoice_data.status !== 'valid'; _stShp[o.order_sn] = { st: o.order_status, ts: agora }; if (o.ship_by_date > 0) _limShp[o.order_sn] = o.ship_by_date; if (o.pay_time || o.create_time) _criadoShp[o.order_sn] = o.pay_time || o.create_time; /* prazo da Shopee conta a partir do pagamento */ if (o.shipping_carrier) _carrierShp[o.order_sn] = o.shipping_carrier; if (o.pickup_done_time) _coletadoShp[o.order_sn] = o.pickup_done_time; }
    }
  } catch (e) { console.warn('[tv] status Shopee', empId, e.message); if (!Object.keys(out).length) return null; }
  return out;
}
const _lojaCanal = {};   // idx|canal -> { ids:Set, ts }
async function lojasCanal(idx, canal, canais, janela) {
  const chave = idx + '|' + canal, c = _lojaCanal[chave];
  if (c && c.ids.size && Date.now() - c.ts < 6 * 3600e3) return c.ids;
  const ids = new Set(), re = new RegExp(canal, 'i');
  for (const [id, nome] of Object.entries(canais)) if (re.test(nome)) ids.add(String(id));
  if (!ids.size) {  // Bling não informou o nome das lojas: descobre pela numeração dos pedidos do canal
    for (const p of await blingListar(idx, [SIT.verificado], janela)) if (FLUXO_VERIFICADO[canal].test(p.numeroLoja || '') && p.loja?.id) ids.add(String(p.loja.id));
  }
  _lojaCanal[chave] = { ids, ts: Date.now() };
  return ids;
}
async function coletarFluxoBling(emp, canal, canais, hoje, janela) {
  const ids = await lojasCanal(emp.idx, canal, canais, janela);
  if (!ids.size) return null;
  const linhas = [];
  // pedido já pago entra no trabalho do dia (não vai para "próximos dias"); atrasado se passou da data prevista
  const pz = p => { const d = (p.dataPrevista || '').slice(0, 10); return d && d > '2000-01-01' && d < hoje ? 'atrasado' : 'hoje'; };
  const add = (tipo, l) => { for (const p of l) { const num = String(p.numeroLoja || ''); linhas.push({ tipo, canal, prazo: tipo === 'empacotado' ? 'hoje' : pz(p), num, criado: canal === 'Shopee' ? _criadoShp[num] : undefined, limiteEnvio: canal === 'Shopee' ? _limShp[num] : undefined, direta: canal === 'Shopee' && /entrega direta|direct/i.test(_carrierShp[num] || ''), dataPedido: (p.data || '').slice(0, 10) }); } };
  for (const idLoja of ids) {
    const emAberto = await blingListar(emp.idx, [SIT.emAberto], { ...janela, idLoja });
    if (canal === 'Shopee') await statusShopee(emp.id, emAberto.map(p => String(p.numeroLoja || '')).filter(Boolean)); // hora da compra (corte das 12h)
    add('emitirNF', emAberto);
    await delay(350);
    let atendidos = await blingListar(emp.idx, [SIT.atendido], { ...janela, idLoja });
    if (canal === 'Shopee') {
      // Bling "Atendido" mas na Shopee ainda "a processar" (READY_TO_SHIP) = não gerou etiqueta → Emitir NF (precisa arrumar).
      // Já enviado/cancelado na Shopee = Atendido esquecido no Bling → não conta.
      const st = await statusShopee(emp.id, atendidos.map(p => String(p.numeroLoja || '')).filter(Boolean));
      if (st) {
        const aProcessar = [], ok = [];
        for (const p of atendidos) {
          const x = st[String(p.numeroLoja || '')];
          if (!x) { ok.push(p); continue; }                       // não achou na Shopee: mantém
          if (x === 'READY_TO_SHIP' || x === 'UNPAID') aProcessar.push(p);
          else if (x === 'PROCESSED' || x === 'RETRY_SHIP') ok.push(p);
          // SHIPPED, TO_CONFIRM_RECEIVE, COMPLETED, CANCELLED, IN_CANCEL, TO_RETURN: fora
        }
        add('emitirNF', aProcessar);
        atendidos = ok;
      }
    }
    add('aEmpacotar', atendidos);
    await delay(350);
    // A coletar: Verificado (empacotado) e ainda não coletado. Com a Shopee conectada, controla pelo status da Shopee
    // (sai da conta assim que a Shopee marca como enviado); sem API, conta o que foi verificado hoje.
    let aColetar = null;
    if (canal === 'Shopee') {
      const verif = await blingListar(emp.idx, [SIT.verificado], { ...janela, idLoja });
      const st = await statusShopee(emp.id, verif.map(p => String(p.numeroLoja || '')).filter(Boolean));
      if (st) {
        aColetar = verif.filter(p => ['PROCESSED', 'RETRY_SHIP', 'READY_TO_SHIP'].includes(st[String(p.numeroLoja || '')]));
        // coletados hoje (para o total do dia não zerar depois da coleta)
        const diaSP = ts => ts ? new Date(ts * 1000).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) : '';
        add('enviado', verif.filter(p => { const sn = String(p.numeroLoja || ''); return ['SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED'].includes(st[sn]) && diaSP(_coletadoShp[sn]) === hoje; }));
      }
    }
    if (canal === 'Shein' && require('./shein').autorizada(emp.id)) {
      // SHEIN conectada: todos os verificados da janela; ajustarShein() tira os que a SHEIN já coletou
      // e marca atrasado o que passou do prazo de envio da SHEIN sem ser coletado
      aColetar = await blingListar(emp.idx, [SIT.verificado], { ...janela, idLoja });
      add('empacotado', aColetar); aColetar.length && linhas.slice(-aColetar.length).forEach(l => { l.sheinJanela = true; });
      aColetar = [];
    }
    add('empacotado', aColetar ?? await blingListar(emp.idx, [SIT.verificado], { idLoja, dataAlteracaoInicial: hoje, dataAlteracaoFinal: hoje }));
    await delay(350);
    // Amazon: a lista de pedidos vem da própria Amazon; aqui só guardamos quais já foram verificados (empacotados)
    // em qualquer dia da janela, para cruzar pelo número do pedido. "_verificado" não entra na contagem.
    if (canal === 'Amazon') { add('_verificado', await blingListar(emp.idx, [SIT.verificado], { ...janela, idLoja })); await delay(350); }
  }
  return linhas;
}

// ─── Tiny (Lufe) ───────────────────────────────────────────────────────────
let _canalTiny = null;
function canalTinyCache() {
  if (_canalTiny) return _canalTiny;
  try { _canalTiny = JSON.parse(fs.readFileSync(ARQ_CANAL_TINY)); } catch (e) { _canalTiny = {}; }
  // aproveita os pedidos já baixados pela apuração (já trazem o canal)
  try {
    for (const [id, p] of Object.entries(JSON.parse(fs.readFileSync(ARQ_PED_TINY))))
      if (!_canalTiny[id] && p?.ecommerce) _canalTiny[id] = { canal: canalDe(p.ecommerce.nomeEcommerce), prevista: brToIso(p.data_prevista) };
  } catch (e) {}
  return _canalTiny;
}
function salvarCanalTiny() { try { fs.mkdirSync(path.dirname(ARQ_CANAL_TINY), { recursive: true }); fs.writeFileSync(ARQ_CANAL_TINY, JSON.stringify(_canalTiny)); } catch (e) {} }
async function tinyListar(situacao, extra) {
  const lista = []; let pagina = 1, total = 1;
  do {
    const ret = await tiny.chamar('pedidos.pesquisa.php', { situacao, pagina, ...extra });
    if (ret.vazio) break;
    total = parseInt(ret.numero_paginas || 1);
    for (const x of ret.pedidos || []) lista.push(x.pedido);
    pagina++; await delay(1100);
  } while (pagina <= total && pagina <= 10);
  return lista;
}
function canalPeloNumero(n) {
  n = String(n || '').trim();
  if (/^2\d{15}$/.test(n)) return 'Mercado Livre';           // ML: 2000xxxxxxxxxxxx
  if (/^\d{3}-\d{7}-\d{7}$/.test(n)) return 'Amazon';        // 701-1234567-1234567
  if (/^GSH/i.test(n)) return 'Shein';
  if (/^\d{6}[A-Z0-9]{8}$/i.test(n)) return 'Shopee';          // 251011ABCDEF12
  if (/^\d{18,19}$/.test(n)) return 'TikTok';                  // 576461413038785752
  return null;
}
async function canalTiny(p, consultas) {
  const cache = canalTinyCache();
  if (cache[p.id]) return cache[p.id];
  const peloNum = canalPeloNumero(p.numero_ecommerce);
  if (peloNum) return (cache[p.id] = { canal: peloNum, prevista: brToIso(p.data_prevista) });
  if (consultas && consultas.n++ >= 40) return { canal: 'Outros', prevista: '' }; // limite por rodada; o resto vem na próxima
  try {
    const d = (await tiny.chamar('pedido.obter.php', { id: p.id })).pedido;
    cache[p.id] = { canal: canalDe(d?.ecommerce?.nomeEcommerce || ''), prevista: brToIso(d?.data_prevista) };
    await delay(1100);
    return cache[p.id];
  } catch (e) { return { canal: 'Outros', prevista: '' }; }
}
async function coletarTiny(cfg, hoje) {
  const linhas = [], consultas = { n: 0 };
  const janela = { dataInicial: isoToBr(isoMenosDias(hoje, JANELA_DIAS)), dataFinal: isoToBr(hoje) };
  for (const etapa of ['emitirNF', 'aEmpacotar', 'empacotado']) {
    for (const sit of cfg.tiny[etapa] || []) {
      for (const p of await tinyListar(sit, janela)) {
        const info = await canalTiny(p, consultas);
        linhas.push({ tipo: etapa, canal: info.canal, prazo: prazo(brToIso(p.data_prevista) || info.prevista, hoje), num: String(p.numero_ecommerce || ''), dataPedido: brToIso(p.data_pedido) });
      }
    }
  }
  for (const sit of cfg.tiny.enviado || []) {
    for (const p of await tinyListar(sit, { dataAtualizacao: isoToBr(hoje) })) {
      const info = await canalTiny(p, consultas);
      linhas.push({ tipo: 'enviado', canal: info.canal, prazo: 'hoje' });
    }
  }
  salvarCanalTiny();
  // Shopee da Lufe conectada no painel: hora da compra (corte das 12h) e Entrega Direta direto da Shopee
  const shp = linhas.filter(l => l.canal === 'Shopee' && l.num);
  const st = shp.length ? await statusShopee('lufe', [...new Set(shp.map(l => l.num))]) : null;
  if (st) {
    for (const l of shp) { l.criado = _criadoShp[l.num]; l.limiteEnvio = _limShp[l.num]; l.direta = /entrega direta|direct/i.test(_carrierShp[l.num] || ''); }
    // O Tiny nem sempre passa para "Enviado" depois da coleta: o status da Shopee manda.
    // Já coletado/entregue → sai das etapas (conta como enviado se foi coletado hoje); cancelado/devolução → não conta.
    const diaSP = ts => ts ? new Date(ts * 1000).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) : '';
    for (let i = linhas.length - 1; i >= 0; i--) {
      const l = linhas[i]; if (l.canal !== 'Shopee' || !l.num || l.tipo === 'enviado') continue;
      const x = st[l.num]; if (!x) continue;
      if (['SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED'].includes(x)) {
        if (diaSP(_coletadoShp[l.num]) === hoje) linhas[i] = { tipo: 'enviado', canal: 'Shopee', prazo: 'hoje' }; else linhas.splice(i, 1);
      } else if (['CANCELLED', 'IN_CANCEL', 'TO_RETURN'].includes(x)) linhas.splice(i, 1);
    }
  }
  return linhas;
}

// ─── Amazon (direto da SP-API) ─────────────────────────────────────────────
// A Amazon diz QUAIS pedidos estão por enviar (e o prazo); a etapa (NF / empacotar / empacotado)
// vem do ERP pelo número do pedido. Pedido que ainda não chegou no ERP conta como "Emitir NF".
async function coletarAmazon(emp, hoje, erpLinhas) {
  const az = amazon.loja(emp.amazon);
  if (!az.configurada()) return null;                     // sem Amazon conectada: fica com o ERP
  const d = await az.pedidosCache();
  const etapaErp = {};
  const ordem = { _verificado: 0, emitirNF: 1, aEmpacotar: 2, empacotado: 3, enviado: 4 };
  for (const l of erpLinhas) if (l.canal === 'Amazon' && l.num && (ordem[l.tipo] ?? 0) >= (ordem[etapaErp[l.num]] ?? -1)) etapaErp[l.num] = l.tipo;
  const linhas = [];
  const diaSP = iso => iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) : '';
  for (const o of d.abertos) {
    let tipo = etapaErp[o.AmazonOrderId] || 'emitirNF';
    if (tipo === '_verificado') tipo = 'empacotado';
    if (tipo === 'enviado') tipo = 'empacotado';           // no ERP já saiu, na Amazon ainda não: aguardando coleta
    // Envios Fácil ainda sem coleta agendada na Amazon (PendingSchedule = etiqueta não gerada lá): não está "a coletar",
    // mesmo que o ERP já marque como embalado — falta gerar a guia de remessa na Amazon.
    if (tipo === 'empacotado' && o.EasyShipShipmentStatus === 'PendingSchedule') tipo = 'aEmpacotar';
    // Amazon ainda esperando a NF-e ("Aguardando doc. fiscal"): fica em Emitir NF, mesmo que o ERP já tenha gerado a nota
    // (nota emitida no ERP mas não enviada/aceita na Amazon — sem ela a Amazon não libera o agendamento da coleta).
    let nfAmazon = false;
    if (['NotFound', 'Errored'].includes(o.ElectronicInvoiceStatus) && tipo !== 'emitirNF') { tipo = 'emitirNF'; nfAmazon = true; }
    // prazo de envio da Amazon (LatestShipDate): passou = atrasado; hoje = hoje; amanhã em diante = próximos dias
    const lim = diaSP(o.LatestShipDate);
    linhas.push({ tipo, canal: 'Amazon', num: o.AmazonOrderId, prazo: !lim ? 'hoje' : lim < hoje ? 'atrasado' : lim > hoje ? 'futuro' : 'hoje', ...(nfAmazon ? { nfAmazon: true } : {}) });
  }
  for (const o of d.empacotados || []) linhas.push({ tipo: 'empacotado', canal: 'Amazon', prazo: 'hoje' });   // etiqueta gerada, aguardando coleta
  for (const o of d.enviadosHoje) linhas.push({ tipo: 'enviado', canal: 'Amazon', prazo: 'hoje' });
  return linhas;
}

// ─── Cortes de envio ───────────────────────────────────────────────────────
//  Amazon:  pedidos com envio para hoje precisam estar prontos até 11:30 (alerta a partir de 11:30)
//  Shopee:  pedidos feitos até 12:00 saem no mesmo dia (alerta a partir de 14:00)
//  ML:      pacotes para envio hoje prontos antes da coleta (alerta 1h antes do início da coleta, horário da agenda do ML)
// "Pronto" = já está em A coletar (empacotado) ou enviado. Pendente = Emitir NF ou A empacotar.
const CORTE = { Amazon: '11:00', ShopeePedido: '13:00', Shopee: '14:00', SheinPedido: '12:00', Shein: '14:00', Proprio: '14:00', mlAntes: 60 };
const TZ = 'America/Sao_Paulo';
const snDia = n => { const m = /^(\d{2})(\d{2})(\d{2})[A-Z0-9]{8}$/i.exec(n || ''); return m ? `20${m[1]}-${m[2]}-${m[3]}` : ''; };
// Entrega própria (ML Flex / Shopee Entrega Direta): vendido até 14:00 sai no mesmo dia. Pendente = ainda não saiu para entrega.
function pendenteProprio(l, hoje) {
  if (!l.flex && !l.direta) return false;
  if (!['emitirNF', 'aEmpacotar', 'empacotado'].includes(l.tipo)) return false;
  if (l.flex) return l.prazo === 'hoje' || l.prazo === 'atrasado';
  if (l.criado) return l.criado < Date.parse(`${hoje}T${CORTE.Proprio}:00-03:00`) / 1000;
  const d = snDia(l.num) || l.dataPedido; return !!d && d < hoje;
}
// Prazo de envio da Shopee pela tabela oficial ("Limite Envio no Prazo"), a partir da hora do PAGAMENTO.
//   dia do pagamento:   dom  seg  ter  qua  qui  sex  sáb      (dias a somar)
const SHP_ATE13  = [2, 1, 0, 0, 0, 0, 2];   // pago até 13h: seg→ter, ter..sex→mesmo dia, sáb→seg, dom→ter
const SHP_APOS13 = [2, 1, 1, 1, 1, 3, 2];   // pago após 13h: seg..qui→dia seguinte, sex→seg, sáb→seg, dom→ter
function limiteShopee(ts) {
  const d = new Date(ts * 1000);
  const dia = d.toLocaleDateString('sv-SE', { timeZone: TZ });
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: TZ });
  const wd = new Date(dia + 'T12:00:00Z').getUTCDay();
  const soma = (hm < CORTE.ShopeePedido ? SHP_ATE13 : SHP_APOS13)[wd];
  return new Date(Date.parse(dia + 'T12:00:00Z') + soma * 864e5).toISOString().slice(0, 10);
}
function pendenteCorte(l, hoje) {
  if (l.flex || l.direta) return false;
  if (l.tipo !== 'emitirNF' && l.tipo !== 'aEmpacotar') return false;
  if (l.canal === 'Mercado Livre' || l.canal === 'Amazon') return l.prazo === 'hoje' || l.prazo === 'atrasado';
  if (l.canal === 'Shopee') {
    // prazo de envio informado pela Shopee no pedido (ship_by_date) — já considera feriado/fim de semana
    if (l.limiteEnvio) return new Date(l.limiteEnvio * 1000).toLocaleDateString('sv-SE', { timeZone: TZ }) <= hoje;
    if (l.criado) return limiteShopee(l.criado) <= hoje;   // sem o prazo da Shopee: tabela oficial pela hora do pagamento
    const d = snDia(l.num) || l.dataPedido; return !!d && d < hoje;   // sem a hora do pagamento: só os de dias anteriores
  }
  if (l.canal === 'Shein') {
    // com a data de coleta da SHEIN (requestHandoverTime), é ela que decide: entra no corte se vence hoje ou já venceu
    if (l.limiteColeta) return new Date(l.limiteColeta).toLocaleDateString('sv-SE', { timeZone: TZ }) <= hoje;
    if (l.criado) return l.criado < Date.parse(`${hoje}T${CORTE.SheinPedido}:00-03:00`) / 1000;   // sem a data: pago até 12h sai hoje
    return !!l.dataPedido && l.dataPedido < hoje;  // sem a API: Bling/Tiny só trazem a data do pedido, sem hora
  }
  return false;
}
const hmAgora = () => new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: TZ });
const hmMenos = (hm, min) => { const [h, m] = hm.split(':').map(Number), t = Math.max(0, h * 60 + m - min); return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };
function cortes(empresas) {
  const agora = hmAgora(), diaSem = new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: TZ });
  const domingo = diaSem === 'Sunday' || diaSem === 'Saturday';   // fim de semana: sem corte em nenhum site
  const mlDe = empresas.map(e => e.coletaMl?.de).filter(Boolean).sort()[0] || null;
  const regras = [
    { canal: 'Amazon', titulo: 'Amazon', corte: CORTE.Amazon, alertaDesde: CORTE.Amazon, ativo: !domingo && agora >= CORTE.Amazon },
    { canal: 'Mercado Livre', titulo: 'Mercado Livre', corte: mlDe ? hmMenos(mlDe, CORTE.mlAntes) : null, alertaDesde: mlDe ? hmMenos(mlDe, CORTE.mlAntes) : null, ativo: false },
    { canal: 'Shopee', titulo: 'Shopee', corte: CORTE.ShopeePedido, alertaDesde: CORTE.Shopee, ativo: !domingo && agora >= CORTE.Shopee },
    { canal: 'Shein', titulo: 'Shein', corte: CORTE.SheinPedido, alertaDesde: CORTE.Shein, ativo: !domingo && agora >= CORTE.Shein },
  ];
  if (domingo) for (const r of regras) { r.semCorte = true; r.corte = null; }
  for (const r of regras) r.texto = r.corte ? 'Corte ' + r.corte : 'sem corte hoje';
  const emps = empresas.map(e => {
    const alerta = { Amazon: regras[0].ativo, Shopee: regras[2].ativo, Shein: regras[3].ativo, 'Mercado Livre': !domingo && !!e.coletaMl?.de && agora >= hmMenos(e.coletaMl.de, CORTE.mlAntes) };
    return { ...e, alertas: alerta };
  });
  regras[1].ativo = emps.some(e => e.alertas['Mercado Livre']);
  const proprio = { 'Mercado Livre': 'Flex', Shopee: 'Entrega Direta' };
  for (const r of regras) {
    if (r.semCorte) { r.pendentes = 0; r.atrasados = 0; continue; }
    if (proprio[r.canal]) r.proprio = { nome: proprio[r.canal], corte: CORTE.Proprio, pendentes: emps.reduce((s, e) => s + (e.canais.find(c => c.canal === r.canal)?.proprio || 0), 0) };
    r.pendentes = emps.reduce((s, e) => s + (e.canais.find(c => c.canal === r.canal)?.corte || 0), 0);
    r.atrasados = emps.reduce((s, e) => s + (e.alertas[r.canal] ? (e.canais.find(c => c.canal === r.canal)?.corte || 0) : 0), 0);
  }
  return { regras, empresas: emps, agora };
}

// ─── Agregação ─────────────────────────────────────────────────────────────
const zerado = () => ({ emitirNF: 0, aEmpacotar: 0, empacotado: 0, enviado: 0, atrasados: 0, atrasoTotal: 0, atrNF: 0, atrEmp: 0, atrCol: 0, futuros: 0, corte: 0, proprio: 0 });   // atrNF/atrEmp/atrCol: atrasados por etapa (somam atrasoTotal)
function agregar(emp, linhas) {
  const canais = {}, hoje = hojeIso(), agoraS = Date.now() / 1000;
  // Shopee: quem manda é o prazo de envio da própria Shopee (ship_by_date), não a data prevista do Bling/Tiny.
  // Ex.: Entrega Direta paga no domingo tem até segunda 23:59 — o Bling põe a previsão no domingo e marcava atrasado.
  for (const l of linhas) if (l.canal === 'Shopee' && l.limiteEnvio && ['emitirNF', 'aEmpacotar', 'empacotado'].includes(l.tipo)) l.prazo = l.limiteEnvio < agoraS ? 'atrasado' : 'hoje';
  for (const c of emp.canais) canais[c] = { canal: c, ...zerado() };
  for (const l of linhas) {
    if (!MARKETPLACES.includes(l.canal)) continue;   // venda física / balcão / sem marketplace: fora da TV
    const c = canais[l.canal] ||= { canal: l.canal, ...zerado() };
    if (pendenteCorte(l, hoje)) c.corte++;
    if (pendenteProprio(l, hoje)) c.proprio++;
    if (['emitirNF', 'aEmpacotar', 'empacotado', '_alerta'].includes(l.tipo) && l.prazo === 'atrasado') { c.atrasoTotal++; c[l.tipo === 'emitirNF' ? 'atrNF' : l.tipo === 'aEmpacotar' ? 'atrEmp' : 'atrCol']++; if (l.num && (c.atrasoVendas ||= []).length < 15) c.atrasoVendas.push(String(l.num)); }   // prazo de envio vencido em qualquer etapa
    if (l.tipo === 'futuro') { c.futuros++; continue; }
    // empacotar com prazo para outro dia (ML libera a etiqueta antes): só em "futuros", não em "a empacotar".
    // Se já empacotarem, a venda passa a "empacotado" (para coletar) normalmente.
    if (l.tipo === 'aEmpacotar' && l.prazo === 'futuro') { c.futuros++; continue; }
    // NF com prazo para outro dia continua na etapa (dá para adiantar), mas não entra no corte de hoje
    if (l.tipo === 'emitirNF' && l.prazo === 'futuro') c.futuros++;
    if (!ETAPAS.includes(l.tipo)) continue;
    c[l.tipo]++;
    if ((l.tipo === 'emitirNF' || l.tipo === 'aEmpacotar') && l.prazo === 'atrasado') c.atrasados++;
  }
  const lista = Object.values(canais).filter(c => emp.canais.includes(c.canal) || ETAPAS.some(k => c[k]) || c.futuros);
  const total = lista.reduce((t, c) => { for (const k in t) t[k] += c[k]; return t; }, zerado());
  return { id: emp.id, nome: emp.nome, logo: emp.logo, canais: lista, total };
}

// ─── Coleta em segundo plano ───────────────────────────────────────────────
let ESTADO = { atualizadoEm: null, empresas: [], erros: {} };
let ultimoPedido = 0, rodando = false;
const ULTIMAS = {}; // último dado bom por empresa e fonte

// Pedidos SHEIN do ERP conferidos na API da SHEIN (cache de 10 min):
//  · já coletado/enviado/entregue/reembolsado na SHEIN → sai da TV (ficou esquecido no ERP)
//  · pagamento (corte 12h) e prazo de envio da SHEIN → pendente do dia / atrasado
const SHEIN_FORA = new Set([3, 4, 5, 6, 8, 9]);   // 3 aguardando envio SHEIN (já coletado), 4 enviado, 5 entregue, 6 reembolsado, 8 perdido, 9 recusado
async function ajustarShein(emp, linhas) {
  const shein = require('./shein');
  if (!shein.autorizada(emp.id)) return linhas;
  const nums = linhas.filter(l => l.canal === 'Shein' && /^GSH/i.test(l.num || '') && ['emitirNF', 'aEmpacotar', 'empacotado'].includes(l.tipo)).map(l => l.num);
  if (!nums.length) return linhas;
  const cache = shein.pedidosCache(emp.id);   // já coletado não muda mais: não precisa perguntar de novo
  const C = await shein.detalhes(emp.id, nums.filter(n => !(cache[n] && SHEIN_FORA.has(cache[n].st))), { idadeMin: 10 });
  // NF-e pendente na SHEIN: confere de novo a cada rodada (sem esperar os 10 min), para sair de Emitir NF assim que a nota sobe
  const comNf = Object.keys(C).filter(n => C[n].nfPendente && !SHEIN_FORA.has(C[n].st));
  if (comNf.length) try { Object.assign(C, await shein.detalhes(emp.id, comNf, { idadeMin: 1 })); } catch (e) {}
  const agora = Date.now();
  const hoje = hojeIso(), diaSP = iso => iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) : '';
  return linhas.filter(l => {
    if (l.canal !== 'Shein') return true;
    if (!C[l.num]) return !l.sheinJanela;   // verificado antigo que a SHEIN não devolveu: não conta
    const P = C[l.num];
    if (SHEIN_FORA.has(P.st)) {
      // coletado hoje: conta como enviado do dia (o total não zera depois da coleta)
      if (l.tipo === 'empacotado' && diaSP(P.coletado || P.enviado) === hoje) { l.tipo = 'enviado'; l.prazo = 'hoje'; return true; }
      return false;
    }
    if (P.pago) l.criado = Math.floor(Date.parse(P.pago) / 1000);
    // Bling já "Atendido" (nota gerada), mas a SHEIN ainda espera a NF-e (nota não autorizada, parada em "consultar situação"…):
    // continua em Emitir NF, não em A empacotar
    if (l.tipo === 'aEmpacotar' && P.nfPendente && [1, 2].includes(P.st)) l.tipo = 'emitirNF';
    // prazo de envio da SHEIN vencido sem coleta = atrasado, em qualquer etapa (inclusive já empacotado esperando a coleta)
    // prazo que vale: entrega à transportadora (requestHandoverTime) em qualquer etapa; o requestDeliveryTime vence
    // ~24h após o pagamento mas não é atraso de verdade (Diego, 26/10)
    const lim = P.prazoEntrega || P.prazoEnvio;
    // "Data e hora requeridas para coleta" da SHEIN (requestHandoverTime): vencida = atrasado. Prazo para outro dia
    // continua na etapa (a TV não mostra "próximos dias"), só não entra no corte de hoje (pendenteCorte usa limiteColeta)
    if (lim) { l.limiteColeta = lim; l.prazo = Date.parse(lim) < agora ? 'atrasado' : 'hoje'; }
    l.sheinApi = true;
    return true;
  });
}
// Pedidos atrasados direto na SHEIN, mesmo que o ERP já tenha dado como enviado (ex.: Tiny "Enviado" mas a SHEIN
// ainda "aguardando coleta" com o prazo de entrega à transportadora vencido). Lista de pedidos em cache de 10 min.
const SHEIN_ABERTOS = new Set([1, 2, 7]);   // 1 pendente, 2 a enviar, 7 aguardando coleta
const _shLista = {};
async function atrasadosSheinApi(emp, linhas) {
  const shein = require('./shein');
  if (!shein.autorizada(emp.id)) return linhas;
  const c = _shLista[emp.id];
  if (!c || Date.now() - c.ts > 10 * 60e3) {
    const L = await shein.listarPedidos(emp.id, new Date(Date.now() - 10 * 864e5), new Date());
    _shLista[emp.id] = { ts: Date.now(), nums: L.filter(x => SHEIN_ABERTOS.has(x.st)).map(x => x.num) };
  }
  const jaTem = new Set(linhas.filter(l => l.canal === 'Shein').map(l => String(l.num)));
  const nums = _shLista[emp.id].nums.filter(n => !jaTem.has(String(n)));
  if (!nums.length) return linhas;
  const C = await shein.detalhes(emp.id, nums, { idadeMin: 10 }), agora = Date.now(), extra = [];
  for (const n of nums) {
    const P = C[n]; if (!P || !SHEIN_ABERTOS.has(P.st)) continue;
    const lim = P.prazoEntrega || P.prazoEnvio;
    const venc = !!lim && Date.parse(lim) < agora;
    // fora do ERP (ou já baixado lá) e com a NF-e ainda pendente na SHEIN: conta em Emitir NF, vencido ou não
    if (P.nfPendente && [1, 2].includes(P.st)) {
      extra.push({ tipo: 'emitirNF', canal: 'Shein', prazo: venc ? 'atrasado' : 'hoje', num: n, sheinApi: true, foraErp: true,
        ...(P.pago ? { criado: Math.floor(Date.parse(P.pago) / 1000) } : {}), ...(lim ? { limiteColeta: lim } : {}) });
      continue;
    }
    if (venc) extra.push({ tipo: '_alerta', canal: 'Shein', prazo: 'atrasado', num: n, sheinApi: true });
  }
  return extra.length ? [...linhas, ...extra] : linhas;
}
async function coletarEmpresa(emp, cfg, hoje, erros, aoParcial) {
  const ant = ULTIMAS[emp.id] || { ml: [], erp: [], okMl: false, okErp: false };
  const coletaMl = await mlEnvios.coletaHoje(emp.ml).catch(e => { console.warn('[tv] coleta ML', emp.id, e.message); return ant.coletaMl || null; });
  const [rMl, rErp] = await Promise.allSettled([
    mlEnvios.coletar(emp.ml, prazo).then(ml => { aoParcial && aoParcial({ ...agregar(emp, [...ml, ...ant.erp]), carregandoErp: !ant.okErp }); return ml; }),
    emp.erp === 'tiny' ? coletarTiny(cfg, hoje) : coletarBling(emp, cfg, hoje),
  ]);
  const atual = { ...ant, coletaMl };
  if (rMl.status === 'fulfilled') Object.assign(atual, { ml: rMl.value, okMl: true, mlEm: Date.now() });
  else { erros[`${emp.nome} · Mercado Livre`] = rMl.reason?.response?.status === 401 ? 'token do ML expirado' : (rMl.reason?.message || 'erro'); console.warn('[tv] ML', emp.id, rMl.reason?.message); }
  if (rErp.status === 'fulfilled') {
    let erp = rErp.value.filter(l => l.canal !== 'Mercado Livre');
    if (emp.amazon) {
      try {
        const az = await coletarAmazon(emp, hoje, erp);
        if (az) erp = [...erp.filter(l => l.canal !== 'Amazon'), ...az];
      } catch (e) { erros[`${emp.nome} · Amazon`] = e.message; console.warn('[tv] Amazon', emp.id, e.message); }
    }
    // Shopee ainda esperando a NF-e ("Enviar NF-e" na Shopee): fica em Emitir NF, mesmo que o ERP já tenha passado o pedido adiante
    for (const l of erp) if (l.canal === 'Shopee' && l.num && ['aEmpacotar', 'empacotado'].includes(l.tipo) && _nfShp[l.num] && _stShp[l.num]?.st === 'READY_TO_SHIP') { l.tipo = 'emitirNF'; l.nfShopee = true; }
    // SHEIN conectada: hora do pagamento, prazo de envio e status direto da SHEIN
    try { erp = await ajustarShein(emp, erp); } catch (e) { console.warn('[tv] SHEIN', emp.id, e.message); }
    try { erp = await atrasadosSheinApi(emp, erp); } catch (e) { console.warn('[tv] SHEIN atrasados', emp.id, e.message); }
    Object.assign(atual, { erp, okErp: true });
  }
  else { erros[`${emp.nome} · ${emp.erp === 'tiny' ? 'Tiny' : 'Bling'}`] = rErp.reason?.response?.status === 401 ? 'ERP não autorizado' : (rErp.reason?.message || 'erro'); console.warn('[tv] ERP', emp.id, rErp.reason?.message); }
  ULTIMAS[emp.id] = atual;
  return { ...agregar(emp, [...atual.ml, ...atual.erp]), coletaMl, fontes: { ml: rMl.status === 'fulfilled', erp: rErp.status === 'fulfilled' } };
}

async function atualizar() {
  if (rodando) return; rodando = true;
  const t0 = Date.now();
  try {
    const cfg = getCfg(), hoje = hojeIso(), erros = {};
    const prontas = {};
    const publicar = () => { if (!ESTADO.atualizadoEm) // primeira carga: mostra o que já chegou
      ESTADO = { ...ESTADO, parcial: true, hoje, erros, empresas: EMPRESAS.map(e => prontas[e.id] || { ...agregar(e, []), carregando: true }) }; };
    await Promise.all(EMPRESAS.map(async emp => {
      prontas[emp.id] = await coletarEmpresa(emp, cfg, hoje, erros, parcial => { if (!prontas[emp.id]) { prontas[emp.id] = parcial; publicar(); } });
      publicar();
    }));
    ESTADO = { atualizadoEm: new Date().toISOString(), hoje, empresas: EMPRESAS.map(e => prontas[e.id]), erros, configurado: !!cfg.configurado, parcial: false, duracaoSeg: Math.round((Date.now() - t0) / 1000) };
  } finally { rodando = false; }
}
setInterval(() => { if (Date.now() - ultimoPedido < 10 * 60e3) atualizar().catch(e => console.warn('[tv]', e.message)); }, INTERVALO);

// ─── Rotas ─────────────────────────────────────────────────────────────────
const router = express.Router();
const ehAdmin = req => req.usuario?.admin || !require('./auth').ativo();
router.get('/', (req, res) => res.sendFile(path.join(__dirname, 'tv.html')));
router.get('/fontes/:f', (req, res) => { // fontes servidas pelo próprio painel (a TV não depende do Google)
  const m = String(req.params.f).match(/^(barlow(?:-condensed)?)-latin-(500|600|700|800)-normal\.woff2$/);
  if (!m) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(path.join(__dirname, 'node_modules', '@fontsource', m[1], 'files', req.params.f));
});
// Ícone oficial de cada marketplace (baixado uma vez do próprio site via serviço de favicons e guardado em disco)
const DOMINIO_MKT = { ml: 'mercadolivre.com.br', amazon: 'amazon.com.br', shopee: 'shopee.com.br', shein: 'shein.com', tiktok: 'tiktok.com' };
const _marca = {};
router.get('/marca/:m', async (req, res) => {
  const m = String(req.params.m), dom = DOMINIO_MKT[m];
  if (!dom) return res.status(404).end();
  const arq = path.join(DATA, 'apuracao_cache', 'marca_' + m + '.png');
  try {
    if (!_marca[m]) { try { _marca[m] = fs.readFileSync(arq); } catch (e) {} }
    if (!_marca[m]) {
      const r = await require('axios').get(`https://www.google.com/s2/favicons?domain=${dom}&sz=128`, { responseType: 'arraybuffer', timeout: 15000 });
      _marca[m] = Buffer.from(r.data);
      try { fs.mkdirSync(path.dirname(arq), { recursive: true }); fs.writeFileSync(arq, _marca[m]); } catch (e) {}
    }
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
    res.send(_marca[m]);
  } catch (e) { res.status(502).end(); }
});
router.get('/dados', (req, res) => {
  ultimoPedido = Date.now();
  if (!ESTADO.atualizadoEm && !rodando) atualizar().catch(e => console.warn('[tv]', e.message));
  const ct = ESTADO.empresas?.length ? cortes(ESTADO.empresas) : null;
  res.json({ ...ESTADO, ...(ct ? { empresas: ct.empresas, cortes: ct.regras } : {}), carregando: !ESTADO.atualizadoEm && !ESTADO.parcial });
});

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CSS = `body{margin:0;font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f0f2f5;color:#1a1a2e}.top{background:#0d1b2a;color:#fff;padding:14px 24px;display:flex;gap:14px;align-items:center}.top a{color:#ffd60a;text-decoration:none;font-size:13px}
.box{background:#fff;border:1px solid #e6e6e6;border-radius:12px;padding:18px 22px;margin:16px auto;max-width:960px}h2{font-size:15px;margin:0 0 10px}table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:7px 6px;border-bottom:1px solid #f2f2f2;text-align:left}
button{padding:11px 22px;border:none;border-radius:8px;background:#0d1b2a;color:#fff;font-weight:600;font-size:14px;cursor:pointer}p.s{color:#666;font-size:13px}label{white-space:nowrap}`;

router.get('/config', async (req, res) => {
  if (!ehAdmin(req)) return res.status(403).send('Só o administrador configura a TV.');
  const cfg = getCfg();
  const sel = (nome, atual) => [...ETAPAS, 'ignorar'].map(v => `<label style="margin-right:12px"><input type="radio" name="${esc(nome)}" value="${v}" ${atual === v ? 'checked' : ''}> ${ROTULO[v]}</label>`).join('');
  const papel = (m, x) => ETAPAS.find(e => (m[e] || []).includes(x)) || 'ignorar';
  let blocos = `<div class="box"><h2>Magazine Lufe — Tiny</h2><table>${TINY_SITUACOES.map(s => `<tr><td>${esc(s)}</td><td>${sel('tiny|' + s, papel(cfg.tiny, s))}</td></tr>`).join('')}</table></div>`;
  // Bling (Zagodini e Com Amor de Mãe): não há o que configurar — todos os marketplaces seguem o fluxo fixo do Bling
  // e o Mercado Livre vem direto da API do ML.
  blocos += `<div class="box"><h2>Zagodini e Com Amor de Mãe — Bling</h2><p class="s" style="margin:0">Não precisa configurar. No Bling, Shopee, Shein, Amazon e TikTok Shop seguem sempre o mesmo fluxo:
    <b>Em aberto</b> → Emitir NF · <b>Atendido</b> → A empacotar · <b>Verificado</b> → A coletar. O Mercado Livre vem direto da API do ML.
    A Amazon usa a lista de pedidos da própria Amazon (com o prazo de envio) e o Bling só para saber a etapa.</p></div>`;
  res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Configurar TV</title><style>${CSS}</style></head><body>
  <div class="top"><b>📺 Configurar painel da TV</b><span style="flex:1"></span><a href="/tv" target="_blank">Abrir TV</a><a href="/tv/diagnostico">Diagnóstico ML</a><a href="/conta">⚙️ Conta</a></div>
  ${req.query.ok ? '<div class="box" style="background:#e8f5e9;color:#2e7d32">Configuração salva. A TV atualiza em até 2 minutos.</div>' : ''}
  <form method="post" action="/tv/config"><div class="box"><p class="s">O Mercado Livre vem direto da API do ML. Aqui você diz, para os pedidos da Lufe no Tiny, em que etapa da expedição cada situação está: <b>Emitir NF</b> → <b>A empacotar</b> → <b>A coletar</b>. <b>Enviado</b> conta só o que mudou para essa situação hoje.</p></div>
  ${blocos}<div class="box" style="text-align:right"><button>Salvar</button></div></form></body></html>`);
});
router.post('/config', express.urlencoded({ extended: false }), (req, res) => {
  if (!ehAdmin(req)) return res.status(403).send('Só o administrador configura a TV.');
  const cfg = getCfg();
  cfg.tiny = vazio();
  const novoBling = {};
  for (const [k, v] of Object.entries(req.body)) {
    if (!ETAPAS.includes(v)) continue;
    const [erp, a, b] = k.split('|');
    if (erp === 'tiny' && TINY_SITUACOES.includes(a)) cfg.tiny[v].push(a);
    if (erp === 'bling') (novoBling[parseInt(a)] ||= vazio())[v].push(parseInt(b));
  }
  for (const idx of Object.keys(novoBling)) cfg.bling[idx] = novoBling[idx];
  cfg.configurado = true;
  salvarCfg(cfg);
  ESTADO = { atualizadoEm: null, empresas: [], erros: {} };
  res.redirect('/tv/config?ok=1');
});

// Diagnóstico das situações do Bling (admin): /tv/bling-situacoes/0
router.get('/bling-situacoes/:idx', async (req, res) => {
  if (!ehAdmin(req)) return res.status(403).send('Só o administrador.');
  const idx = parseInt(req.params.idx), out = {};
  try { out.situacoes = await situacoesBling(idx); } catch (e) { out.erroSituacoes = (e.response?.status || '') + ' ' + JSON.stringify(e.response?.data || e.message).slice(0, 400); }
  const hoje = hojeIso(), janela = { dataInicial: isoMenosDias(hoje, JANELA_DIAS), dataFinal: hoje };
  const canais = await canaisBling(idx);
  if (req.query.fluxo) { try { out.fluxo = await coletarFluxoBling({ idx, id: 'diag' }, req.query.fluxo, canais, hoje, janela); out.fluxo = out.fluxo && out.fluxo.reduce((a, l) => (a[l.tipo] = (a[l.tipo] || 0) + 1, a), {}); } catch (e) { out.fluxoErro = e.stack?.slice(0, 500) || e.message; } }
  out.canais = canais; out.lojasDescobertas = Object.fromEntries(Object.entries(_lojaCanal).map(([k, v]) => [k, [...v.ids]]));
  out.contagem = {};
  for (const id of (req.query.sit ? req.query.sit.split(',').map(Number) : [6, 9, 24])) {
    try { const l = await blingListar(idx, [id], req.query.idLoja ? { ...janela, idLoja: req.query.idLoja } : janela); const pc = {}; l.forEach(p => { const c = canalBling(canais, p) + '#loja' + (p.loja?.id || '?'); pc[c] = (pc[c] || 0) + 1; }); out.contagem[id] = { total: l.length, porCanal: pc, exNum: l.filter(p => /shopee/i.test(canalBling(canais, p))).slice(0, 3).map(p => p.numeroLoja) }; }
    catch (e) { out.contagem[id] = 'erro ' + e.message; }
    await delay(400);
  }
  res.json(out);
});

// Diagnóstico de um pedido na TV (admin): /tv/pedido?num=GSH... — onde está nas linhas e o que a SHEIN diz
router.get('/pedido', async (req, res) => {
  if (!ehAdmin(req)) return res.status(403).send('Só o administrador.');
  const num = String(req.query.num || '').trim(), out = { num, linhas: {}, shein: {} };
  for (const [id, u] of Object.entries(ULTIMAS)) { const l = [...(u.ml || []), ...(u.erp || [])].filter(x => String(x.num) === num); if (l.length) out.linhas[id] = l; }
  if (/^GSH/i.test(num)) {
    const shein = require('./shein');
    for (const e of EMPRESAS) if (shein.autorizada(e.id)) { try { const C = await shein.detalhes(e.id, [num], { idadeMin: 0 }); if (C[num]) out.shein[e.id] = C[num]; } catch (x) { out.shein[e.id] = 'erro ' + x.message; } }
  }
  res.json(out);
});

router.get('/diagnostico', (req, res) => {
  if (!ehAdmin(req)) return res.status(403).send('Só o administrador.');
  const nomes = { Lufe: 'Magazine Lufe', Zagodini: 'Zagodini', Mae: 'Com Amor de Mãe' };
  const rot = { ...ROTULO, futuro: 'Próximos dias', ignorado: 'Não conta' };
  const blocos = Object.entries(nomes).map(([c, n]) => {
    const d = mlEnvios.diagnostico(c);
    const linhas = Object.entries(d.porStatus).sort((a, b) => b[1].qtd - a[1].qtd)
      .map(([k, v]) => `<tr><td>${esc(k)}</td><td style="text-align:right">${v.qtd}</td><td>${rot[v.tvConta] || v.tvConta}</td></tr>`).join('') || '<tr><td colspan=3>Sem dados ainda. Abra a TV e aguarde 1–2 minutos.</td></tr>';
    return `<h2>${esc(n)}</h2><table><tr><th>Status / substatus no ML</th><th style="text-align:right">Pacotes</th><th>Na TV conta como</th></tr>${linhas}</table>
      <p style="color:#777;font-size:12px">Logística: ${esc(Object.entries(d.logistica).map(([k, v]) => k + ' ' + v).join(', ') || '—')}. Full (fulfillment) não entra na TV.</p>`;
  }).join('');
  res.send(`<!doctype html><meta charset="utf-8"><title>Diagnóstico ML</title><style>${CSS} body{max-width:860px;margin:24px auto;padding:0 16px}h2{margin-top:28px;font-size:17px}</style>
  <h1 style="font-size:20px">Pacotes do Mercado Livre por situação</h1><p class="s">Pedidos pagos dos últimos 12 dias ainda não finalizados. Compare com Vendas → Envios no ML.
  Última atualização da TV: ${ESTADO.atualizadoEm ? new Date(ESTADO.atualizadoEm).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' }) + ` (levou ${ESTADO.duracaoSeg}s)` : 'ainda carregando'}.</p>
  ${Object.keys(ESTADO.erros || {}).length ? `<p style="color:#c62828">Erros: ${esc(Object.entries(ESTADO.erros).map(([k, v]) => k + ': ' + v).join(' | '))}</p>` : ''}${blocos}`);
});

// último retrato do ML por empresa (usado pelo Dashboard para não buscar de novo): { linhas, em }
const ultimoMl = id => ULTIMAS[id]?.mlEm ? { linhas: ULTIMAS[id].ml, em: ULTIMAS[id].mlEm } : null;
module.exports = { router, canalDe, agregar, prazo, ultimoMl };
