/**
 * Medidas — compara peso e caixa (embalagem) de cada SKU entre o ERP e os sites, para corrigir caso a caso.
 *
 * Fontes (por empresa: 0 Zagodini, 1 Com Amor de Mãe, 2 Lufe):
 *   ERP     Bling (0/1): pesoBruto + dimensoes · Tiny (2): peso_bruto + embalagem
 *   ML      atributos SELLER_PACKAGE_* do anúncio (por SKU do anúncio/variação)
 *   Shopee  weight + dimension do anúncio (por item_sku e model_sku)
 *   SHEIN   peso e medidas do SKU (spu-info)
 *   Amazon  item_package_weight / item_package_dimensions (SKUs da aba Amazon da Precificação)
 *   TikTok  sem API no painel: fica como conferência manual
 *
 * Unidades no painel: peso em gramas, caixa em cm. Para comparar, as 3 medidas são ordenadas (a orientação muda de site para site).
 *
 *  GET  /medidas                    página
 *  GET  /medidas/dados?emp=0        levantamento + decisões + andamento
 *  POST /medidas/rodar {emp}        refaz o levantamento (segundo plano)
 *  POST /medidas/decidir {emp, sku, peso, c, l, a, obs}   medida certa escolhida pelo colaborador
 *  POST /medidas/aplicar {emp, sku, canais:[...]}         grava a medida certa nos canais escolhidos (ERP, ML, Shopee)
 *  POST /medidas/manual {emp, sku, canal, feito}          marca conferência manual (SHEIN, Amazon, TikTok)
 */
const fs = require('fs');
const path = require('path');
const DATA = require('./dados');

const DIR = path.join(DATA, 'apuracao_cache');
const arq = i => path.join(DIR, `medidas_${i}.json`);
const ARQ_DEC = path.join(DATA, 'medidas_decisoes.json');
const EMPS = { 0: { nome: 'Zagodini', loja: 'zagodini', erp: 'bling' }, 1: { nome: 'Com Amor de Mãe', loja: 'mae', erp: 'bling' }, 2: { nome: 'Lufe', loja: 'lufe', erp: 'tiny' } };
const ler = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
const gravar = (f, o) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); } catch (e) {} };
const delay = ms => new Promise(r => setTimeout(r, ms));
const K = s => String(s || '').trim().toUpperCase();
const n = v => { const x = parseFloat(String(v ?? '').replace(',', '.')); return isFinite(x) ? x : null; };
const r1 = v => v == null ? null : Math.round(v * 10) / 10;
let FONTES = {};
const ST = {}, P = {};

// valor do ML "400 g" / "0.4 kg" / "27 cm" / "270 mm"
function mlVal(a) {
  const s = String(a?.value_name || ''), x = n(s.match(/[\d.,]+/)?.[0]); if (x == null) return null;
  if (/kg/i.test(s)) return x * 1000; if (/mm/i.test(s)) return x / 10; if (/\bm\b/i.test(s) && !/cm|mm/i.test(s)) return x * 100; return x;
}
const medida = (peso, c, l, a, extra = {}) => ({ peso: peso == null ? null : Math.round(peso), c: r1(c), l: r1(l), a: r1(a), ...extra });
const ordem = m => [m.c, m.l, m.a].map(x => x || 0).sort((x, y) => y - x);
const vazia = m => !m || (!m.peso && !m.c && !m.l && !m.a);

/** diferença relevante entre duas medidas: peso > 10% (e > 30 g) ou alguma medida > 1 cm */
function difere(x, y) {
  if (vazia(x) || vazia(y)) return false;
  if (x.peso && y.peso) { const d = Math.abs(x.peso - y.peso); if (d > 30 && d / Math.max(x.peso, y.peso) > 0.10) return true; }
  const a = ordem(x), b = ordem(y); return a.some((v, i) => v && b[i] && Math.abs(v - b[i]) > 1);
}

// ─── ERP ───────────────────────────────────────────────────────────────────
async function erpBling(idx, skus, st) {
  const c0 = require('./bling').client(idx), out = {};
  const get = async (u, params) => { for (let t = 0; ; t++) { try { await delay(360); return (await c0.get(u, { params, timeout: 30000 })).data; } catch (e) { if ((e.response?.status === 429 || !e.response) && t < 6) { await delay(1500 * (t + 1)); continue; } throw e; } } };
  let i = 0;
  for (const sku of skus) {
    st.fase = `ERP (Bling): ${++i} de ${skus.length}`;
    try {
      const p = ((await get('/produtos', { codigo: sku })).data || []).find(x => K(x.codigo) === sku); if (!p) continue;
      const d = (await get('/produtos/' + p.id)).data || {}, dm = d.dimensoes || {}, f = dm.unidadeMedida === 2 ? 0.1 : dm.unidadeMedida === 0 ? 100 : 1;
      out[sku] = medida(n(d.pesoBruto) != null ? n(d.pesoBruto) * 1000 : null, (dm.profundidade || 0) * f, (dm.largura || 0) * f, (dm.altura || 0) * f, { id: String(p.id), nome: d.nome, formato: d.formato });
    } catch (e) {}
  }
  return out;
}
async function erpTiny(skus, st) {
  const tiny = require('./tiny'), out = {}; let i = 0;
  for (const sku of skus) {
    st.fase = `ERP (Tiny): ${++i} de ${skus.length}`;
    try {
      const pq = await tiny.chamar('produtos.pesquisa.php', { pesquisa: sku });
      const a = (pq.produtos || []).map(x => x.produto).find(x => K(x.codigo) === sku); if (!a) continue;
      const ob = (await tiny.chamar('produto.obter.php', { id: a.id })).produto || {};
      out[sku] = medida(n(ob.peso_bruto) != null ? n(ob.peso_bruto) * 1000 : null, n(ob.comprimentoEmbalagem), n(ob.larguraEmbalagem), n(ob.alturaEmbalagem), { id: String(a.id), nome: ob.nome, kit: !!(ob.kit || []).length });
    } catch (e) {}
  }
  return out;
}

// ─── Sites ─────────────────────────────────────────────────────────────────
async function mlLer(idx, st) {
  const { ml } = FONTES, out = {};   // SKU → [{ id, peso, c, l, a, titulo }]
  const me = await ml(idx, '/users/me'), ids = new Set();
  for (const status of ['active', 'paused']) {
    let scroll = null;
    for (let k = 0; k < 200; k++) {
      const q = `/users/${me.id}/items/search?status=${status}&search_type=scan&limit=100` + (scroll ? '&scroll_id=' + scroll : '');
      const d = await ml(idx, q); (d.results || []).forEach(x => ids.add(x)); scroll = d.scroll_id;
      if (!(d.results || []).length || !scroll) break; await delay(200);
    }
  }
  let i = 0;
  for (const id of ids) {
    st.fase = `Mercado Livre: ${++i} de ${ids.size}`;
    try {
      const it = await ml(idx, `/items/${id}?include_attributes=all`); await delay(150);
      const at = Object.fromEntries((it.attributes || []).map(a => [a.id, a]));
      if (at.PACKAGE_DATA_SOURCE && !/SELLER/i.test(at.PACKAGE_DATA_SOURCE.value_name || '')) continue;   // embalagem calculada pelo próprio ML
      const m = medida(mlVal(at.SELLER_PACKAGE_WEIGHT), mlVal(at.SELLER_PACKAGE_LENGTH), mlVal(at.SELLER_PACKAGE_WIDTH), mlVal(at.SELLER_PACKAGE_HEIGHT), { id, titulo: it.title, status: it.status });
      if (vazia(m)) continue;
      const skus = new Set();
      if (at.SELLER_SKU?.value_name) skus.add(K(at.SELLER_SKU.value_name)); if (it.seller_custom_field) skus.add(K(it.seller_custom_field));
      for (const v of it.variations || []) { const s = (v.attributes || []).find(a => a.id === 'SELLER_SKU')?.value_name || v.seller_custom_field; if (s) skus.add(K(s)); }
      for (const s of skus) (out[s] ||= []).push(m);
    } catch (e) {}
  }
  return out;
}
async function shopeeLer(idx, st) {
  const S = require('./shopee').loja(EMPS[idx].loja), out = {}, ids = [];
  for (const status of ['NORMAL', 'UNLIST']) for (let off = 0; ;) {
    const d = await S.shopeeGet('/api/v2/product/get_item_list', { offset: off, page_size: 100, item_status: status });
    ids.push(...(d.response?.item || []).map(x => x.item_id)); if (!d.response?.has_next_page) break; off = d.response.next_offset;
  }
  for (let i = 0; i < ids.length; i += 50) {
    st.fase = `Shopee: ${Math.min(i + 50, ids.length)} de ${ids.length}`;
    const d = await S.shopeeGet('/api/v2/product/get_item_base_info', { item_id_list: ids.slice(i, i + 50).join(',') });
    for (const it of d.response?.item_list || []) {
      const dm = it.dimension || {};
      const m = medida(n(it.weight) != null ? n(it.weight) * 1000 : null, n(dm.package_length), n(dm.package_width), n(dm.package_height), { id: String(it.item_id), titulo: it.item_name, status: it.item_status });
      if (vazia(m)) continue;
      if (it.item_sku) (out[K(it.item_sku)] ||= []).push(m);
      if (it.has_model) {
        try {
          const md = await S.shopeeGet('/api/v2/product/get_model_list', { item_id: it.item_id });
          for (const x of md.response?.model || []) if (x.model_sku) (out[K(x.model_sku)] ||= []).push({ ...m, model: String(x.model_id) });
        } catch (e) {}
        await delay(120);
      }
    }
    await delay(200);
  }
  return out;
}
// campos de peso/medida do SKU da SHEIN (o nome muda conforme a versão da API)
const shPeso = k => n(k.weight ?? k.skuWeight ?? k.packageWeight ?? k.grossWeight);
const shDim = (k, nome) => n(k[nome] ?? k['sku' + nome[0].toUpperCase() + nome.slice(1)] ?? k.packageInfo?.[nome] ?? k.skuSizeInfo?.[nome]);
async function sheinLer(idx, st) {
  const sh = require('./shein'), loja = EMPS[idx].loja, out = {}, spus = [];
  for (let pg = 1; pg <= 400; pg++) {
    const d = await sh.api(loja, '/open-api/openapi-business-backend/product/query', { pageNum: pg, pageSize: 50 });
    const L = d.info?.data || []; spus.push(...L.map(x => x.spuName)); if (L.length < 50) break; await delay(250);
  }
  let i = 0;
  for (const spu of spus) {
    st.fase = `SHEIN: ${++i} de ${spus.length}`;
    try {
      const d = await sh.api(loja, '/open-api/goods/spu-info', { languageList: ['pt-br'], spuName: spu }), I = d.info || {};
      for (const skc of I.skcInfoList || []) for (const k of skc.skuInfoList || []) {
        const sku = K(k.supplierSku || skc.supplierCode || I.supplierCode); if (!sku) continue;
        const m = medida(shPeso(k), shDim(k, 'length'), shDim(k, 'width'), shDim(k, 'height'), { id: k.skuCode, spu });
        if (!vazia(m)) (out[sku] ||= []).push(m);
        if (!st.amostraShein) st.amostraShein = Object.keys(k).join(',');
      }
    } catch (e) {}
    await delay(250);
  }
  return out;
}
async function amazonLer(idx, st) {
  const A = require("./amazon").loja(EMPS[idx].loja); if (!A.configurada()) return {};
  let skus = [];
  try { const F = require('./precificacao').fotografia(idx); const ab = F?.abas.find(a => a.tipo === 'amazon'); skus = [...new Set((ab?.linhas || []).filter(l => l.noSite !== false).map(l => K(l.sku)))]; } catch (e) {}
  const seller = await A.sellerId('B07HGLN8R5').catch(() => null); if (!seller) return {};
  const out = {}; let i = 0;
  for (const sku of skus) {
    st.fase = `Amazon: ${++i} de ${skus.length}`;
    try {
      const d = await A.get('/listings/2021-08-01/items/' + encodeURIComponent(seller) + '/' + encodeURIComponent(sku), { marketplaceIds: A.MARKETPLACE_BR || 'A2Q3Y263D00KWC', includedData: 'attributes,summaries' });
      const at = d.attributes || {}, dm = at.item_package_dimensions?.[0] || {}, w = at.item_package_weight?.[0] || {};
      const cm = x => x?.value == null ? null : /mill/i.test(x.unit) ? x.value / 10 : /inch/i.test(x.unit) ? x.value * 2.54 : /^m/i.test(x.unit) && !/centi/i.test(x.unit) ? x.value * 100 : x.value;
      const g = w.value == null ? null : /kilo/i.test(w.unit) ? w.value * 1000 : /pound/i.test(w.unit) ? w.value * 453.6 : /ounce/i.test(w.unit) ? w.value * 28.35 : w.value;
      const m = medida(g, cm(dm.length), cm(dm.width), cm(dm.height), { id: d.summaries?.[0]?.asin || sku, productType: d.summaries?.[0]?.productType });
      if (!vazia(m)) out[sku] = [m];
    } catch (e) {}
    await delay(550);
  }
  return out;
}

// ─── Levantamento ──────────────────────────────────────────────────────────
async function rodar(idx) {
  if (ST[idx]?.rodando) return;
  const st = ST[idx] = { rodando: true, inicio: new Date().toISOString(), fase: 'começando', erros: {} };
  const canais = {};
  try {
    for (const [nome, fn] of [['ml', () => mlLer(idx, st)], ['shopee', () => shopeeLer(idx, st)], ['shein', () => sheinLer(idx, st)], ['amazon', () => amazonLer(idx, st)]]) {
      try { canais[nome] = await fn(); } catch (e) { st.erros[nome] = e.message; canais[nome] = {}; }
    }
    const skus = [...new Set(Object.values(canais).flatMap(c => Object.keys(c)))].sort();
    let erp = {};
    try { erp = EMPS[idx].erp === 'tiny' ? await erpTiny(skus, st) : await erpBling(idx, skus, st); } catch (e) { st.erros.erp = e.message; }
    // vendas dos últimos 90 dias (levantamento de Compras) para ordenar pelo que mais importa
    const vendas = {}; try { for (const x of ler(path.join(DIR, `compras_${idx}.json`), {})?.itens || []) vendas[K(x.sku)] = Math.round(x.q || 0); } catch (e) {}
    const itens = {};
    for (const s of skus) {
      const it = { sku: s, nome: erp[s]?.nome || '', vendas: vendas[s] || 0, erp: erp[s] || null };
      for (const c of Object.keys(canais)) if (canais[c][s]) it[c] = canais[c][s];
      const todas = [it.erp, ...['ml', 'shopee', 'shein', 'amazon'].flatMap(c => it[c] || [])].filter(m => !vazia(m));
      it.diferente = todas.some((x, i) => todas.slice(i + 1).some(y => difere(x, y)));
      itens[s] = it;
    }
    P[idx] = { em: new Date().toISOString(), itens, amostraShein: st.amostraShein || null };
    gravar(arq(idx), P[idx]);
  } catch (e) { st.erro = e.message; }
  st.rodando = false; st.fase = null; st.fim = new Date().toISOString();
}

// ─── Aplicar a medida certa ────────────────────────────────────────────────
async function aplicar(idx, sku, canais, quem) {
  const D = ler(ARQ_DEC, {}), dec = D[idx]?.[sku]; if (!dec) throw new Error('escolha antes a medida certa deste SKU');
  const it = P[idx]?.itens?.[sku]; if (!it) throw new Error('SKU fora do levantamento: rode de novo');
  const res = {}, { peso, c, l, a } = dec;
  for (const canal of canais) {
    try {
      if (canal === 'erp') {
        if (!it.erp?.id) throw new Error('produto não achado no ERP');
        if (EMPS[idx].erp === 'bling') {
          const cl = require('./bling').client(idx);
          await cl.patch('/produtos/' + it.erp.id, { pesoBruto: peso / 1000, dimensoes: { largura: l, altura: a, profundidade: c, unidadeMedida: 1 } });
        } else {
          const tiny = require('./tiny'), ob = (await tiny.chamar('produto.obter.php', { id: it.erp.id })).produto;
          if (!ob) throw new Error('não li o produto no Tiny');
          // o obter devolve a embalagem em camelCase e o alterar espera snake_case; reenvia o cadastro inteiro (o alterar regrava tudo)
          const prod = { ...ob, peso_bruto: peso / 1000, tipo_embalagem: ob.tipoEmbalagem || 2, altura_embalagem: a, comprimento_embalagem: c, largura_embalagem: l, diametro_embalagem: ob.diametroEmbalagem };
          for (const k of ['id_produto_pai', 'data_criacao', 'imagens_externas', 'mapeamentos', 'preco_custo_medio', 'tipoEmbalagem', 'alturaEmbalagem', 'comprimentoEmbalagem', 'larguraEmbalagem', 'diametroEmbalagem']) delete prod[k];
          const r = await tiny.chamar('produto.alterar.php', { produto: JSON.stringify({ produtos: [{ produto: { sequencia: '1', ...prod } }] }) });
          const s = r.registros?.[0]?.registro || r.registros?.registro; if (s?.status && s.status !== 'OK') throw new Error('Tiny recusou: ' + JSON.stringify(s.erros || s).slice(0, 200));
          const dep = (await tiny.chamar('produto.obter.php', { id: it.erp.id })).produto || {};
          if (String(dep.descricao_complementar || '') !== String(ob.descricao_complementar || '') || (dep.anexos || []).length !== (ob.anexos || []).length) console.warn('[medidas] ATENÇÃO Tiny ' + sku + ': descrição/anexos mudaram ao gravar a medida');
        }
      } else if (canal === 'ml') {
        const { mlPut } = FONTES; if (!mlPut) throw new Error('sem acesso de escrita ao ML');
        for (const m of it.ml || []) await mlPut(idx, '/items/' + m.id, { attributes: [
          { id: 'SELLER_PACKAGE_WEIGHT', value_name: peso + ' g' }, { id: 'SELLER_PACKAGE_LENGTH', value_name: c + ' cm' },
          { id: 'SELLER_PACKAGE_WIDTH', value_name: l + ' cm' }, { id: 'SELLER_PACKAGE_HEIGHT', value_name: a + ' cm' }] });
      } else if (canal === 'shopee') {
        const S = require('./shopee').loja(EMPS[idx].loja);
        for (const id of [...new Set((it.shopee || []).map(m => m.id))]) await S.shopeePost('/api/v2/product/update_item', { item_id: +id, weight: +(peso / 1000).toFixed(3), dimension: { package_length: Math.ceil(c), package_width: Math.ceil(l), package_height: Math.ceil(a) } });
      } else throw new Error('canal sem gravação automática: ajuste na tela do site');
      res[canal] = 'ok';
      // atualiza o levantamento com o valor novo
      const novo = medida(peso, c, l, a);
      if (canal === 'erp') it.erp = { ...it.erp, ...novo }; else it[canal] = (it[canal] || []).map(m => ({ ...m, ...novo }));
    } catch (e) { res[canal] = 'erro: ' + (e.response?.data ? JSON.stringify(e.response.data).slice(0, 200) : e.message); }
  }
  const todas = [it.erp, ...['ml', 'shopee', 'shein', 'amazon'].flatMap(c => it[c] || [])].filter(m => !vazia(m));
  it.diferente = todas.some((x, i) => todas.slice(i + 1).some(y => difere(x, y)));
  gravar(arq(idx), P[idx]);
  dec.aplicado = { ...(dec.aplicado || {}), ...Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { r: v, em: new Date().toISOString(), por: quem }])) };
  gravar(ARQ_DEC, D);
  return res;
}

module.exports = (app, fontes) => {
  FONTES = fontes || {};
  for (const i of [0, 1, 2]) P[i] = ler(arq(i), null);
  const quem = req => req.usuario?.email || 'local';
  app.get('/medidas', (req, res) => res.sendFile(path.join(__dirname, 'medidas.html')));
  app.get('/medidas/dados', (req, res) => { const i = +req.query.emp || 0; res.json({ ...(ST[i] || {}), dados: P[i], decisoes: ler(ARQ_DEC, {})[i] || {} }); });
  app.post('/medidas/rodar', require('express').json(), (req, res) => { const i = +req.body?.emp || 0; if (!EMPS[i]) return res.status(400).json({ erro: 'empresa' }); rodar(i).catch(() => {}); res.json({ ok: true }); });
  app.post('/medidas/decidir', require('express').json(), (req, res) => {
    const b = req.body || {}, i = +b.emp || 0, sku = K(b.sku); if (!EMPS[i] || !sku) return res.status(400).json({ erro: 'empresa e sku' });
    const D = ler(ARQ_DEC, {}), d = (D[i] ||= {});
    if (b.limpar) delete d[sku];
    else {
      const peso = n(b.peso), c = n(b.c), l = n(b.l), a = n(b.a);
      if (!(peso > 0 && c > 0 && l > 0 && a > 0)) return res.status(400).json({ erro: 'informe peso (g) e as 3 medidas (cm)' });
      d[sku] = { ...(d[sku] || {}), peso: Math.round(peso), c: r1(c), l: r1(l), a: r1(a), obs: String(b.obs || '').slice(0, 300), por: quem(req), em: new Date().toISOString() };
    }
    gravar(ARQ_DEC, D); res.json({ ok: true, decisao: d[sku] || null });
  });
  app.post('/medidas/aplicar', require('express').json(), async (req, res) => {
    const b = req.body || {}, i = +b.emp || 0, sku = K(b.sku);
    try { res.json({ ok: true, resultado: await aplicar(i, sku, (b.canais || []).filter(c => ['erp', 'ml', 'shopee'].includes(c)), quem(req)) }); }
    catch (e) { res.status(400).json({ erro: e.message }); }
  });
  app.post('/medidas/manual', require('express').json(), (req, res) => {
    const b = req.body || {}, i = +b.emp || 0, sku = K(b.sku), D = ler(ARQ_DEC, {}), d = D[i]?.[sku];
    if (!d) return res.status(400).json({ erro: 'escolha antes a medida certa' });
    d.manual = { ...(d.manual || {}), [String(b.canal)]: b.feito ? { por: quem(req), em: new Date().toISOString() } : undefined };
    gravar(ARQ_DEC, D); res.json({ ok: true, decisao: d });
  });
};
module.exports.difere = difere;
