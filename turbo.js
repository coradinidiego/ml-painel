/**
 * Mercado Turbo — conferência de custo/imposto por SKU (somente leitura; nada é enviado ao Turbo).
 * Fonte do Turbo: a exportação "atributos-produtos" (CSV  CUSTO;IMPOSTO;SKU) importada na aba Custos × Turbo.
 * Compara Turbo × ERP (Bling/Tiny) × planilha de precificação, e o imposto do Turbo × o do painel.
 *
 *  GET  /turbo/:idx        lista
 *  POST /turbo/:idx/csv    { csv: "texto" }   importa a exportação do Turbo
 *  POST /turbo/:idx/enviar  { itens: [{ sku, custo, imposto? }] }   grava custo/imposto de SKUs escolhidos (admin, a pedido)
 *    API do Turbo: POST https://app.mercadoturbo.com.br/rest/produtos/sku/{sku} {custo, imposto%} · header Authentication = MT_TOKEN_<CONTA>
 */
const fs = require('fs');
const path = require('path');
const DATA = require('./dados');
const custos = require('./custos_ml');

const arqCsv = idx => path.join(DATA, 'apuracao_cache', `turbo_csv_${idx}.json`);
const lerJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
const gravar = (f, o) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); } catch (e) {} };
const r2 = v => Math.round(v * 100) / 100;
const num = v => { const s = String(v ?? '').trim(); if (!s) return null; const n = parseFloat(/,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')); return isNaN(n) ? null : n; };
const dif = (a, b) => a != null && b != null && Math.abs(a - b) > Math.max(0.05, Math.abs(b) * 0.01);

function lerCsv(txt) {
  const linhas = String(txt || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (!linhas.length) throw new Error('arquivo vazio');
  const sep = linhas[0].includes(';') ? ';' : ',';
  const cab = linhas[0].split(sep).map(c => c.trim().toUpperCase().replace(/"/g, ''));
  const iS = cab.indexOf('SKU'), iC = cab.indexOf('CUSTO'), iI = cab.indexOf('IMPOSTO');
  if (iS < 0 || iC < 0) throw new Error('cabeçalho precisa ter SKU e CUSTO');
  const mapa = {};
  for (const l of linhas.slice(1)) {
    const c = l.split(sep).map(x => x.trim().replace(/^"|"$/g, ''));
    if (!c[iS]) continue;
    mapa[c[iS]] = { custo: num(c[iC]), imposto: iI >= 0 ? num(c[iI]) : null };
  }
  return mapa;
}

function skusDaConta(d) {
  const set = new Map();
  const arr = k => Array.isArray(d?.[k]) ? d[k] : [];
  for (const it of ['semPromo', 'comPromo', 'perdendo', 'ganhando', 'atualizando'].flatMap(arr)) {
    if (!it || typeof it !== 'object') continue;
    const add = s => { s = String(s || '').trim(); if (s && !set.has(s)) set.set(s, { titulo: it.title, mlb: it.id }); };
    add(it._sku || it.seller_sku || it.seller_custom_field);
    for (const v of it.variations || []) { add(v.seller_custom_field); add((v.attributes || []).find(a => a.id === 'SELLER_SKU')?.value_name); }
  }
  return set;
}

module.exports = function (app, { dadosCache }) {
  app.post('/turbo/:idx/csv', require('express').json({ limit: '10mb' }), (req, res) => {
    const idx = +req.params.idx; if (![0, 1, 2].includes(idx)) return res.status(400).json({ erro: 'conta inválida' });
    try { const mapa = lerCsv(req.body?.csv); gravar(arqCsv(idx), { em: new Date().toISOString(), arquivo: req.body?.nome || '', mapa }); res.json({ ok: true, skus: Object.keys(mapa).length }); }
    catch (e) { res.status(400).json({ erro: e.message }); }
  });

  app.get('/turbo/:idx', async (req, res) => { try {
    const idx = +req.params.idx; if (![0, 1, 2].includes(idx)) return res.status(400).json({ erro: 'conta inválida' });
    const d = dadosCache[idx];
    const tb = lerJson(arqCsv(idx), null);
    const erp = await custos.custosErp(idx);
    const imp = Math.round(custos.aliquota(idx) * 1000) / 10;
    const anuncios = skusDaConta(d);
    const skus = new Set([...Object.keys(tb?.mapa || {}), ...anuncios.keys()]);
    const itens = [];
    for (const sku of skus) {
      const t = tb?.mapa?.[sku] || null, a = anuncios.get(sku);
      const cf = custos.custoComFonte(idx, sku, erp);
      const vErp = cf && cf.fonte !== 'planilha' ? r2(cf.v) : null;
      const p = custos.custoSku(idx, sku), vPlan = p > 0 ? r2(p) : null;
      const vTb = t?.custo > 0 ? r2(t.custo) : null;
      itens.push({
        sku, titulo: a?.titulo || '', mlb: a?.mlb || null, anuncio: !!a,
        turbo: vTb, turboImp: t?.imposto ?? null, noTurbo: !!t,
        erp: vErp, planilha: vPlan,
        difErp: dif(vTb, vErp), difPlan: dif(vTb, vPlan), difErpPlan: dif(vErp, vPlan),
        difImp: t?.imposto != null && Math.abs(t.imposto - imp) > 0.01,
        delta: vTb != null && (vErp ?? vPlan) != null ? r2(vTb - (vErp ?? vPlan)) : null,
      });
    }
    res.json({ conta: d?.nickname || '', erp: idx === 2 ? 'Tiny' : 'Bling', imposto: imp, importado: tb ? { em: tb.em, arquivo: tb.arquivo, skus: Object.keys(tb.mapa).length } : null, itens });
  } catch (e) { res.status(500).json({ erro: e.message }); } });
  app.post('/turbo/:idx/enviar', require('express').json(), async (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    const idx = +req.params.idx;
    try { res.json({ ok: true, enviados: await enviar(idx, req.body?.itens || []) }); } catch (e) { res.status(400).json({ erro: e.message }); }
  });
  app.get('/turbo/:idx/sinc', (req, res) => res.json({ token: !!token(+req.params.idx), ultimos: (_log[+req.params.idx] || []).slice(-50).reverse() }));
};

// ─── Envio de custo ao Turbo (usado também pela Precificação: custo alterado no painel vai para o Turbo) ───
const TOKENS = { 0: 'MT_TOKEN_ZAGODINI', 1: 'MT_TOKEN_MAE', 2: 'MT_TOKEN_LUFE' };
const token = idx => String(process.env[TOKENS[idx]] || '').trim().replace(/^["']|["']$/g, '');
const _log = {};
async function enviar(idx, lista) {
  const tok = token(idx); if (!tok) throw new Error(`falta a variável ${TOKENS[idx]} no Railway`);
  const itens = (lista || []).filter(x => x?.sku && +x.custo > 0).slice(0, 200), out = [];
  for (const x of itens) {
    // imposto: sempre o da empresa (Zagodini 11 / Com Amor de Mãe 8 / Lufe 5), salvo se vier um explícito
    const imp = x.imposto != null ? +x.imposto : Math.round(custos.aliquota(idx) * 1000) / 10;
    const body = { custo: r2(+x.custo), imposto: imp };
    let o;
    for (let i = 0; i < 5; i++) {   // "Too Many Requests": tenta de novo
      try {
        const r = await require('axios').post('https://app.mercadoturbo.com.br/rest/produtos/sku/' + encodeURIComponent(x.sku), body,
          { headers: { 'Content-Type': 'application/json', Authentication: tok }, timeout: 20000, validateStatus: () => true });
        o = { sku: x.sku, ...body, http: r.status, resposta: typeof r.data === 'string' ? r.data.slice(0, 200) : JSON.stringify(r.data || '').slice(0, 200) };
        if (r.status !== 429) break;
      } catch (e) { o = { sku: x.sku, ...body, http: 0, resposta: e.message }; }
      await new Promise(z => setTimeout(z, 1500 * (i + 1)));
    }
    o.ok = o.http >= 200 && o.http < 300; o.quando = new Date().toISOString(); o.origem = x.origem || 'manual';
    out.push(o); (_log[idx] = _log[idx] || []).push(o); if (_log[idx].length > 500) _log[idx].splice(0, 100);
    await new Promise(z => setTimeout(z, 400));
  }
  return out;
}
/** Custo novo de SKUs no painel → Turbo: o próprio SKU e os kits do ERP que o usam (custo do kit = soma da composição) */
async function sincCusto(idx, mudados) {
  if (!token(idx)) return { pulado: `sem ${TOKENS[idx]}` };
  const K = v => String(v ?? '').trim().toUpperCase(), z = v => K(v).replace(/^0+(?=.)/, '');
  const itens = new Map();
  for (const x of mudados) if (+x.custo > 0) itens.set(K(x.sku), { sku: String(x.sku).trim(), custo: +x.custo, origem: 'painel' });
  try {
    const kits = custos.kits(idx), alvo = new Set([...itens.keys()].map(z));
    const usa = Object.entries(kits).filter(([k, comp]) => Array.isArray(comp) && comp.some(c => alvo.has(z(c.codigo))) && !itens.has(K(k)));
    if (usa.length) {
      const erp = await custos.custosErp(idx);
      for (const x of itens.values()) erp[K(x.sku)] = x.custo;   // garante o custo novo mesmo antes do cache do ERP atualizar
      for (const [k] of usa) { const v = custos.custoKit(idx, k, erp); if (v > 0) itens.set(K(k), { sku: k, custo: r2(v), origem: 'kit de ' + [...alvo].join(',') }); }
    }
  } catch (e) { console.warn('[turbo] kits', e.message); }
  const out = await enviar(idx, [...itens.values()]);
  const falhas = out.filter(o => !o.ok);
  if (falhas.length) console.warn('[turbo] falhou', idx, falhas.map(f => f.sku + ' ' + f.http + ' ' + f.resposta).join(' | '));
  return { enviados: out.length, ok: out.length - falhas.length, falhas: falhas.map(f => ({ sku: f.sku, http: f.http, resposta: f.resposta })) };
}
module.exports.sincCusto = sincCusto;
module.exports.enviar = enviar;
