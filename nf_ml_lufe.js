/**
 * Lufe (Tiny) — envio da NF-e ao Mercado Livre direto pela API do ML, sem depender do hub da Olist.
 *
 * Quando o Tiny autoriza a nota mas os dados não chegam ao ML (venda parada em "aguardando nota fiscal"),
 * baixa o XML da nota no Tiny e anexa na venda: POST /packs/{pack_id ou order_id}/fiscal_documents.
 *
 * Regra do Diego (15/12/2026): o envio só roda de MADRUGADA (02:00–05:00 de Brasília), uma vez por noite.
 * De dia, só a simulação (lista o que seria enviado, sem anexar nada).
 *
 *   GET  /nf-ml/status          -> última rodada
 *   POST /nf-ml/simular         -> lista as vendas que seriam corrigidas (não envia)
 */
const fs = require('fs');
const path = require('path');
const DATA = require('./dados');
const tiny = require('./tiny');

const IDX = 2, UID = '2365786242';            // conta Lufe no ML
const DIAS = 10;                               // vendas pagas dos últimos N dias
const ARQ = path.join(DATA, 'apuracao_cache', 'nf_ml_lufe.json');
const delay = ms => new Promise(r => setTimeout(r, ms));
const ler = () => { try { return JSON.parse(fs.readFileSync(ARQ)); } catch (e) { return {}; } };
const gravar = o => { try { fs.mkdirSync(path.dirname(ARQ), { recursive: true }); fs.writeFileSync(ARQ, JSON.stringify(o, null, 1)); } catch (e) {} };
const agoraSP = () => { const s = new Date().toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }); return { dia: s.slice(0, 10), h: +s.slice(11, 13) }; };
const madrugada = () => { const { h } = agoraSP(); return h >= 2 && h < 5; };

let rodando = false;

async function pendentes(mlReq) {
  const get = async p => (await mlReq(IDX, 'get', p)).data;
  const desde = new Date(Date.now() - DIAS * 864e5).toISOString().slice(0, 10) + 'T00:00:00.000-03:00';
  const vistos = new Set(), out = [];
  for (let off = 0; off < 2000; off += 50) {
    const r = await get(`/orders/search?seller=${UID}&order.status=paid&sort=date_desc&limit=50&offset=${off}&order.date_created.from=${encodeURIComponent(desde)}`);
    const L = r?.results || [];
    for (const o of L) {
      const sid = o.shipping?.id; if (!sid || vistos.has(sid)) continue; vistos.add(sid);
      let sh; try { sh = await get('/shipments/' + sid); } catch (e) { continue; }
      if (sh?.logistic_type === 'fulfillment' || sh?.substatus !== 'invoice_pending') continue;
      out.push({ shipment: sid, pedido: o.id, pack: o.pack_id || null, data: o.date_created, skus: o.order_items.map(i => `${i.item.seller_sku}x${i.quantity}`).join(', ') });
    }
    if (L.length < 50) break;
  }
  return out;
}

async function notaTiny(v) {
  for (const num of [v.pack, v.pedido].filter(Boolean)) {
    const r = await tiny.chamar('pedidos.pesquisa.php', { numeroEcommerce: String(num) }); await delay(1100);
    const p = r?.pedidos?.[0]?.pedido; if (!p) continue;
    const d = (await tiny.chamar('pedido.obter.php', { id: p.id }))?.pedido; await delay(1100);
    const idNf = d?.id_nota_fiscal; if (!idNf || idNf === '0') return { pedidoTiny: p.numero, erro: 'pedido sem nota no Tiny' };
    const n = (await tiny.chamar('nota.fiscal.obter.php', { id: idNf }))?.nota_fiscal; await delay(1100);
    if (!['6', '7'].includes(String(n?.situacao))) return { pedidoTiny: p.numero, nf: n?.numero, erro: 'nota não autorizada (' + (n?.descricao_situacao || n?.situacao) + ')' };
    return { pedidoTiny: p.numero, nf: n.numero, idNf };
  }
  return { erro: 'pedido não encontrado no Tiny' };
}

async function rodada(mlReq, { enviar }) {
  if (rodando) throw new Error('já está rodando');
  if (enviar && !madrugada()) throw new Error('o envio só roda de madrugada (02:00–05:00)');
  rodando = true;
  const R = { inicio: new Date().toISOString(), enviar, itens: [] };
  try {
    for (const v of await pendentes(mlReq)) {
      const x = { ...v, ...(await notaTiny(v).catch(e => ({ erro: e.message }))) };
      if (!x.erro && enviar) {
        try {
          const xml = await tiny.xmlNota(x.idNf); await delay(1100);
          if (!xml) throw new Error('Tiny não devolveu o XML');
          const fd = new FormData();
          fd.append('fiscal_document', new Blob([xml], { type: 'text/xml' }), `NFe${x.nf}.xml`);
          await mlReq(IDX, 'post', `/packs/${v.pack || v.pedido}/fiscal_documents`, fd);
          x.enviado = true; await delay(1500);
        } catch (e) { x.erro = 'envio ao ML: ' + JSON.stringify(e.response?.data || e.message).slice(0, 200); }
      }
      R.itens.push(x);
    }
  } finally { rodando = false; }
  R.fim = new Date().toISOString();
  R.enviados = R.itens.filter(i => i.enviado).length; R.erros = R.itens.filter(i => i.erro).length;
  if (enviar) gravar({ ...ler(), ultima: R, ultimoDia: agoraSP().dia }); else gravar({ ...ler(), simulacao: R });
  console.log(`[nf-ml-lufe] ${enviar ? 'envio' : 'simulação'}: ${R.itens.length} pendentes, ${R.enviados} enviadas, ${R.erros} com erro`);
  return R;
}

module.exports = function init(app, { mlReq }) {
  const admin = (req, res) => { if (require('./auth').ativo() && !req.usuario?.admin) { res.status(403).json({ erro: 'só admin' }); return false; } return true; };
  app.get('/nf-ml/status', (req, res) => { if (admin(req, res)) res.json({ rodando, madrugada: madrugada(), ...ler() }); });
  app.post('/nf-ml/simular', async (req, res) => {
    if (!admin(req, res)) return;
    try { res.json(await rodada(mlReq, { enviar: false })); } catch (e) { res.status(500).json({ erro: e.message }); }
  });
  // teste: baixa o XML de uma nota no Tiny (não envia nada ao ML)
  app.post('/nf-ml/testar-xml', require('express').json(), async (req, res) => {
    if (!admin(req, res)) return;
    try { const x = await tiny.xmlNota(req.body?.idNf); res.json({ ok: true, tamanho: x.length, inicio: x.slice(0, 160), chave: (x.match(/Id="NFe(\d{44})"/) || [])[1] || null, protocolo: /<protNFe/.test(x) }); }
    catch (e) { res.status(500).json({ erro: e.message }); }
  });
  // uma vez por noite, entre 02:00 e 05:00 (Brasília)
  setInterval(() => {
    if (!madrugada() || rodando) return;
    if (ler().ultimoDia === agoraSP().dia) return;
    rodada(mlReq, { enviar: true }).catch(e => console.warn('[nf-ml-lufe]', e.message));
  }, 10 * 60e3).unref?.();
};
