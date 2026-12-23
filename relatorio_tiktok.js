/**
 * Relatório da Participação TikTok (variável da Rafaela) em PDF — para mandar antes do pagamento.
 *
 * Mesmos números da tela Apuração → Participação TikTok (apuracao_mkt.resultado com canal TikTok,
 * ADS digitado no mês e faixas progressivas), com:
 *  - variável, margem, faturamento, pedidos e comparação com o mês anterior
 *  - como a margem foi formada (faturamento − custo − impostos − taxas TikTok − ADS)
 *  - cálculo por faixa, resultado por empresa, vendas por dia (gráfico)
 *  - produtos que mais venderam / com margem negativa e a lista de pedidos com a situação do repasse
 *
 *  GET /relatorio/tiktok.pdf?mes=AAAA-MM[&emp=mae|zagodini|lufe]   (padrão: mês atual, três empresas)
 */
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const DATA = require('./dados');

const ARQ_PART = path.join(DATA, 'participacao_tiktok.json');
const FAIXAS_PADRAO = [[0, 10000, 0.10], [10000, 20000, 0.125], [20000, 40000, 0.15], [40000, 70000, 0.175], [70000, null, 0.20]];
const MES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const pad = n => String(n).padStart(2, '0');
const hojeSP = () => new Date(Date.now() - 3 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10);
const brl = v => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = v => (v == null || !isFinite(v)) ? '—' : (Math.round(v * 1000) / 10).toLocaleString('pt-BR') + '%';
const dmy = s => s.slice(8, 10) + '/' + s.slice(5, 7);
const nomeMes = m => MES[Number(m.slice(5)) - 1] + ' de ' + m.slice(0, 4);
const lerPart = () => { try { return JSON.parse(fs.readFileSync(ARQ_PART)); } catch (e) { return {}; } };
const variavel = (mc, F) => F.reduce((s, [de, ate, p]) => s + Math.max(0, Math.min(mc, ate == null ? Infinity : ate) - de) * p, 0);
const situacao = o => /repasse real/.test(o || '') ? 'liq' : /estimativa do TikTok/.test(o || '') ? 'est' : 'sem';

// ─── Dados ───────────────────────────────────────────────────────────────────
const NOME_EMP = { todas: 'Zagodini · Com Amor de Mãe · Lufe', zagodini: 'Zagodini', mae: 'Com Amor de Mãe', lufe: 'Lufe' };
async function mesDados(m, cfg, emp = 'todas') {
  const A = require('./apuracao_mkt');
  const [y, mm] = m.split('-').map(Number), ult = new Date(Date.UTC(y, mm, 0)).getUTCDate();
  const hoje = ymd(hojeSP()), fimMes = `${m}-${pad(ult)}`, fim = fimMes < hoje ? fimMes : hoje, ini = `${m}-01`;
  if (ini > fim) return null;
  const r = await A.resultado({ emp, ini, fim, canal: 'TikTok' });
  const L = (r.linhas || []).filter(l => l.canal === 'TikTok');
  const T = { fat: 0, cmv: 0, imp: 0, tx: 0, qtd: 0 }, E = {}, P = {}, prod = {}, dia = {};
  for (const l of L) {
    const fat = (l.receita || 0) - (l.devolucao || 0), cmv = l.cmv || 0, imp = l.imposto || 0, tx = (l.comissao || 0) + (l.taxa || 0) + (l.frete || 0);
    const e = E[l.empresa] ||= { fat: 0, cmv: 0, imp: 0, tx: 0, ped: new Set() };
    for (const g of [T, e]) { g.fat += fat; g.cmv += cmv; g.imp += imp; g.tx += tx; }
    e.ped.add(l.pedido); T.qtd += l.qtd || 0;
    const k = l.empresa + '|' + l.pedido, p = P[k] ||= { data: l.data, ped: l.pedidoCanal || String(l.pedido), emp: l.empresa, fat: 0, cmv: 0, imp: 0, tx: 0, sit: situacao(l.origemTaxa), itens: [] };
    p.fat += fat; p.cmv += cmv; p.imp += imp; p.tx += tx; p.itens.push((l.qtd || 1) + 'x ' + (l.descricao || l.sku));
    const kp = l.empresa + '|' + l.sku, pr = prod[kp] ||= { sku: l.sku, desc: l.descricao, emp: l.empresa, q: 0, fat: 0, mg: 0 };
    pr.q += l.qtd || 0; pr.fat += fat; pr.mg += fat - cmv - imp - tx;
    const d = dia[l.data] ||= { fat: 0, mg: 0 }; d.fat += fat; d.mg += fat - cmv - imp - tx;
  }
  const ads = cfg.ads?.[m] || 0, F = cfg.faixas || FAIXAS_PADRAO;
  const mc = T.fat - T.cmv - T.imp - T.tx - ads, vr = variavel(mc, F);
  const pedidos = Object.values(P).sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : 0);
  return { m, emp, ini, fim, fechado: fimMes < hoje, ult, T, E, ads, F, mc, vr, pedidos, prod: Object.values(prod), dia, pendentes: r.pendentes || [],
    nLiq: pedidos.filter(p => p.sit === 'liq').length, nEst: pedidos.filter(p => p.sit === 'est').length, nSem: pedidos.filter(p => p.sit === 'sem').length };
}

// ─── PDF ─────────────────────────────────────────────────────────────────────
const C = { roxo: '#5B2C6F', roxo2: '#8E44AD', cinza: '#666666', claro: '#F3EEF6', linha: '#DDDDDD', verde: '#2E7D32', verm: '#C62828', laranja: '#E65100', fundo: '#FAFAFA' };

function gerarPDF(R, ant) {
  return new Promise(resolve => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true, info: { Title: 'Participação TikTok — ' + nomeMes(R.m) } });
    const bufs = []; doc.on('data', b => bufs.push(b)); doc.on('end', () => resolve(Buffer.concat(bufs)));
    const W = doc.page.width - 72, X0 = 36, LIM = doc.page.height - 50;
    let y = 0;
    const cabe = h => { if (y + h > LIM) { doc.addPage(); y = 40; return false; } return true; };
    const cor = v => v >= 0 ? C.verde : C.verm;
    const var_ = (a, b) => (b == null || !b) ? null : (a - b) / Math.abs(b);
    const vtxt = (a, b) => { const v = var_(a, b); return v == null ? '' : (v >= 0 ? '+' : '') + pct(v) + ' vs ' + MES[Number(ant.m.slice(5)) - 1]; };

    // cabeçalho
    doc.rect(0, 0, doc.page.width, 78).fill(C.roxo);
    doc.fill('#FFF').font('Helvetica-Bold').fontSize(20).text('Participação TikTok Shop', X0, 18);
    doc.font('Helvetica').fontSize(11).text(nomeMes(R.m).replace(/^./, c => c.toUpperCase()) + '  ·  vendas de 01 a ' + dmy(R.fim) + (R.fechado ? ' (mês fechado)' : ' (mês em andamento — parcial)'), X0, 44);
    doc.fontSize(8.5).fillOpacity(0.8).text((R.emp !== 'todas' ? 'Somente ' : '') + NOME_EMP[R.emp] + '   ·   gerado em ' + hojeSP().toISOString().slice(0, 16).replace(/(\d+)-(\d+)-(\d+)T/, '$3/$2/$1 às '), X0, 60).fillOpacity(1);
    y = 92;

    // situação do valor
    const definitivo = R.fechado && !R.nEst && !R.nSem && !R.pendentes.length;
    const aviso = definitivo ? ['VALOR DEFINITIVO', 'Mês fechado e todos os ' + R.pedidos.length + ' pedidos já liquidados pelo TikTok.', C.verde]
      : ['PRÉVIA — O VALOR AINDA PODE MUDAR', [!R.fechado ? 'o mês ainda não terminou' : null, R.nEst ? R.nEst + ' pedido(s) com estimativa do TikTok (aguardando liquidação)' : null,
        R.nSem ? R.nSem + ' pedido(s) sem repasse do TikTok (taxa estimada)' : null, R.pendentes.length ? 'vendas não baixadas de: ' + R.pendentes.join(', ') : null].filter(Boolean).join(' · ') + '.', C.laranja];
    doc.roundedRect(X0, y, W, 30, 5).fill(aviso[2]);
    doc.fill('#FFF').font('Helvetica-Bold').fontSize(9.5).text(aviso[0], X0 + 10, y + 5, { width: W - 20 });
    doc.font('Helvetica').fontSize(8).text(aviso[1], X0 + 10, y + 17, { width: W - 20, height: 10, ellipsis: true });
    y += 42;

    // cartões
    const card = (x, w, h, titulo, valor, linhas, destaque) => {
      doc.roundedRect(x, y, w, h, 6).fill(destaque ? C.roxo : C.claro);
      doc.fill(destaque ? '#FFF' : C.roxo).font('Helvetica-Bold').fontSize(8.5).text(titulo.toUpperCase(), x + 10, y + 9, { width: w - 20 });
      doc.fill(destaque ? '#FFF' : '#111').font('Helvetica-Bold').fontSize(destaque ? 24 : 14).text(valor, x + 10, y + 24, { width: w - 20, lineBreak: false });
      let yy = y + (destaque ? 54 : 44);
      for (const [t, c] of linhas) { doc.fill(destaque ? '#EEE' : (c || '#444')).font('Helvetica').fontSize(7.5).text(t, x + 10, yy, { width: w - 20, height: 9, ellipsis: true }); yy += 11; }
    };
    const T = R.T, nPed = R.pedidos.length, a = ant || null;
    card(X0, W * 0.38, 92, 'Variável da Rafaela', brl(R.vr), [[R.mc > 0 ? pct(R.vr / R.mc) + ' da margem (efetivo)' : 'sem margem positiva no mês'], [a ? 'mês anterior: ' + brl(a.vr) : '']], true);
    const cw = (W * 0.62 - 16) / 3;
    let x = X0 + W * 0.38 + 8;
    card(x, cw, 92, 'Margem', brl(R.mc), [[T.fat ? pct(R.mc / T.fat) + ' do faturamento' : ''], [a ? vtxt(R.mc, a.mc) : '', a ? cor(R.mc - a.mc) : null]]); x += cw + 8;
    card(x, cw, 92, 'Faturamento', brl(T.fat), [[nPed + ' pedidos · ' + Math.round(T.qtd) + ' un.'], [a ? vtxt(T.fat, a.T.fat) : '', a ? cor(T.fat - a.T.fat) : null]]); x += cw + 8;
    card(x, cw, 92, 'Ticket médio', brl(nPed ? T.fat / nPed : 0), [['margem/pedido ' + brl(nPed ? R.mc / nPed : 0)], [a && a.pedidos.length ? 'mês anterior ' + brl(a.T.fat / a.pedidos.length) : '']]);
    y += 106;

    // tabela genérica
    const tabela = (titulo, cols, linhas, opts = {}) => {
      const tw = cols.reduce((t, c) => t + c.w, 0), esc = (opts.w || W) / tw, fs = opts.fs || 8, X = opts.x || X0, WW = opts.w || W;
      const cab = () => { let xx = X; doc.rect(X, y, WW, 16).fill(C.roxo); for (const c of cols) { doc.fill('#FFF').font('Helvetica-Bold').fontSize(fs).text(c.t, xx + 3, y + 4, { width: c.w * esc - 6, height: 9, align: c.a || 'left', ellipsis: true }); xx += c.w * esc; } y += 16; };
      cabe(16 + 16 + 30);
      doc.fill(C.roxo).font('Helvetica-Bold').fontSize(11).text(titulo, X, y); y += 15;
      if (opts.sub) { doc.fill(C.cinza).font('Helvetica').fontSize(7.5).text(opts.sub, X, y - 1, { width: WW }); y = doc.y + 4; }
      cab();
      linhas.forEach((L, i) => {
        const h = L._det ? 24 : 15, tot = L._total;
        if (!cabe(h)) cab();
        if (tot) doc.rect(X, y, WW, h).fill(C.claro); else if (i % 2) doc.rect(X, y, WW, h).fill(C.fundo);
        let xx = X;
        cols.forEach((c, j) => {
          const v = L[j], t = v && typeof v === 'object' ? v.t : v;
          doc.fill((v && typeof v === 'object' && v.c) || (L._cor) || '#222').font(tot || (v && typeof v === 'object' && v.b) ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs)
            .text(String(t ?? ''), xx + 3, y + 4, { width: c.w * esc - 6, height: 9, align: c.a || 'left', ellipsis: true });
          xx += c.w * esc;
        });
        if (L._det) doc.fill('#777').font('Helvetica').fontSize(6.8).text(L._det, X + 3, y + 14, { width: WW - 6, height: 8, ellipsis: true });
        y += h;
      });
      doc.moveTo(X, y).lineTo(X + WW, y).strokeColor(C.linha).lineWidth(0.5).stroke();
      y += opts.gap ?? 16;
    };

    // como a margem foi formada  +  faixas (lado a lado)
    const yTop = y, wL = W * 0.48, wR = W * 0.48;
    const neg = v => ({ t: '- ' + brl(v), c: C.verm });
    tabela('Como a margem foi formada', [{ t: '', w: 160 }, { t: 'R$', w: 90, a: 'right' }, { t: '% fat.', w: 50, a: 'right' }], [
      ['Faturamento líquido', brl(T.fat), '100%'],
      ['Custo dos produtos', neg(T.cmv), pct(T.fat ? T.cmv / T.fat : null)],
      ['Impostos', neg(T.imp), pct(T.fat ? T.imp / T.fat : null)],
      ['Comissões, taxas, afiliado e frete', neg(T.tx), pct(T.fat ? T.tx / T.fat : null)],
      ['ADS do TikTok no mês', neg(R.ads), pct(T.fat ? R.ads / T.fat : null)],
      Object.assign(['Margem de contribuição', { t: brl(R.mc), c: cor(R.mc) }, pct(T.fat ? R.mc / T.fat : null)], { _total: true }),
    ], { x: X0, w: wL, gap: 0 });
    const yFimL = y; y = yTop;
    tabela('Cálculo por faixa', [{ t: 'Faixa de margem', w: 130 }, { t: '%', w: 40, a: 'right' }, { t: 'Na faixa', w: 70, a: 'right' }, { t: 'Variável', w: 66, a: 'right' }],
      [...R.F.map(([de, ate, p]) => { const b = Math.max(0, Math.min(R.mc, ate == null ? Infinity : ate) - de); return Object.assign([ate == null ? 'acima de ' + brl(de).replace(',00', '') : brl(de).replace(',00', '') + ' a ' + brl(ate).replace(',00', ''), pct(p), brl(b), brl(b * p)], b > 0 ? {} : { _cor: '#AAAAAA' }); }),
        Object.assign(['Total', R.mc > 0 ? pct(R.vr / R.mc) : '—', brl(Math.max(0, R.mc)), { t: brl(R.vr), c: C.roxo2 }], { _total: true })],
      { x: X0 + W - wR, w: wR, gap: 0, sub: 'Progressivo: cada faixa paga o seu % só sobre a parte da margem dentro dela.' });
    y = Math.max(y, yFimL) + 16;

    // por empresa
    const emp = Object.entries(R.E).sort((p, q) => q[1].fat - p[1].fat).map(([n, g]) => { const m = g.fat - g.cmv - g.imp - g.tx; return [n, g.ped.size, brl(g.fat), brl(g.cmv), brl(g.imp), brl(g.tx), { t: brl(m), c: cor(m) }, pct(g.fat ? m / g.fat : null)]; });
    if (emp.length) tabela('Por empresa', [{ t: 'Empresa', w: 110 }, { t: 'Pedidos', w: 45, a: 'right' }, { t: 'Faturamento', w: 75, a: 'right' }, { t: 'Custo', w: 70, a: 'right' }, { t: 'Impostos', w: 60, a: 'right' }, { t: 'Taxas TikTok', w: 70, a: 'right' }, { t: 'Margem*', w: 70, a: 'right' }, { t: '%', w: 40, a: 'right' }],
      emp, { sub: '* margem antes do ADS (o ADS entra só no total do mês).' });

    // vendas por dia (gráfico de barras: faturamento, com a margem do dia por cima)
    cabe(150);
    doc.fill(C.roxo).font('Helvetica-Bold').fontSize(11).text('Vendas por dia', X0, y); y += 16;
    const gh = 100, gy = y, dias = [];
    for (let d = 1; d <= R.ult; d++) dias.push(`${R.m}-${pad(d)}`);
    const mx = Math.max(1, ...dias.map(d => R.dia[d]?.fat || 0)), bw = W / dias.length;
    doc.moveTo(X0, gy + gh).lineTo(X0 + W, gy + gh).strokeColor(C.linha).lineWidth(0.5).stroke();
    dias.forEach((d, i) => {
      const v = R.dia[d], bx = X0 + i * bw + 1.5;
      if (v && v.fat > 0) {
        const h = v.fat / mx * (gh - 12); doc.rect(bx, gy + gh - h, bw - 3, h).fill('#D7BDE2');
        const hm = Math.max(0, v.mg) / mx * (gh - 12); if (hm > 0) doc.rect(bx, gy + gh - hm, bw - 3, hm).fill(C.roxo2);
      }
      if (d > R.fim) doc.rect(bx, gy + gh - 2, bw - 3, 2).fill('#EEEEEE');
      doc.fill(C.cinza).font('Helvetica').fontSize(5.5).text(String(i + 1), bx - 2, gy + gh + 2, { width: bw + 1, align: 'center' });
    });
    doc.fill(C.cinza).fontSize(6.5).text('maior dia: ' + brl(mx), X0, gy - 2, { width: W, align: 'right' });
    y = gy + gh + 12;
    doc.rect(X0, y, 8, 6).fill('#D7BDE2'); doc.fill(C.cinza).fontSize(7).text('faturamento', X0 + 11, y - 1);
    doc.rect(X0 + 70, y, 8, 6).fill(C.roxo2); doc.fill(C.cinza).fontSize(7).text('margem (antes do ADS)', X0 + 81, y - 1);
    y += 20;

    // produtos
    const P = R.prod.filter(p => p.q > 0);
    const top = [...P].sort((p, q) => q.fat - p.fat).slice(0, 15);
    if (top.length) tabela('Produtos que mais venderam', [{ t: 'SKU', w: 75 }, { t: 'Produto', w: 210 }, { t: 'Empresa', w: 75 }, { t: 'Un.', w: 30, a: 'right' }, { t: 'Faturamento', w: 70, a: 'right' }, { t: 'Margem*', w: 65, a: 'right' }, { t: '%', w: 40, a: 'right' }],
      top.map(p => [p.sku, p.desc, p.emp, Math.round(p.q), brl(p.fat), { t: brl(p.mg), c: cor(p.mg) }, pct(p.fat ? p.mg / p.fat : null)]), { sub: '* margem antes do ADS.' });
    const ruins = P.filter(p => p.mg < 0).sort((p, q) => p.mg - q.mg).slice(0, 10);
    if (ruins.length) tabela('Produtos com margem negativa', [{ t: 'SKU', w: 75 }, { t: 'Produto', w: 240 }, { t: 'Empresa', w: 75 }, { t: 'Un.', w: 30, a: 'right' }, { t: 'Faturamento', w: 70, a: 'right' }, { t: 'Margem', w: 75, a: 'right' }],
      ruins.map(p => [p.sku, p.desc, p.emp, Math.round(p.q), brl(p.fat), { t: brl(p.mg), c: C.verm }]), { sub: 'Vale revisar preço, promoção ou comissão de afiliado destes itens.' });

    // pedidos
    const sitTxt = { liq: { t: 'Liquidado', c: C.verde }, est: { t: 'Estimativa TikTok', c: C.laranja }, sem: { t: 'Sem repasse', c: C.verm } };
    if (R.pedidos.length) tabela('Pedidos do mês (' + R.pedidos.length + ')', [{ t: 'Data', w: 38 }, { t: 'Pedido TikTok', w: 105 }, { t: 'Empresa', w: 85 }, { t: 'Venda', w: 65, a: 'right' }, { t: 'Custo', w: 60, a: 'right' }, { t: 'Imposto', w: 52, a: 'right' }, { t: 'Taxas', w: 60, a: 'right' }, { t: 'Margem', w: 65, a: 'right' }, { t: 'Repasse', w: 75 }],
      R.pedidos.map(p => { const m = p.fat - p.cmv - p.imp - p.tx; return Object.assign([dmy(p.data), p.ped, p.emp, brl(p.fat), brl(p.cmv), brl(p.imp), brl(p.tx), { t: brl(m), c: cor(m) }, sitTxt[p.sit]], { _det: p.itens.join(' · ') }); }),
      { fs: 7.5, sub: R.nLiq + ' liquidado(s) · ' + R.nEst + ' com estimativa do TikTok · ' + R.nSem + ' sem repasse. "Liquidado" = valor confirmado pelo TikTok em Finanças → Demonstrativos.' });

    // como é calculado
    cabe(70);
    doc.fill(C.roxo).font('Helvetica-Bold').fontSize(10).text('Como é calculado', X0, y); y += 14;
    doc.fill('#444').font('Helvetica').fontSize(8).text(
      'Margem = venda líquida do TikTok - custo dos produtos (custo do ERP na data da venda) - impostos - taxas do TikTok (comissão, taxa de serviço, afiliado e frete) - ADS do TikTok do mês. ' +
      'As vendas contam pelo mês em que foram feitas; venda e taxas vêm do repasse do TikTok (Finanças → Demonstrativos). Embalagem não entra. ' +
      'A variável é progressiva por faixa de margem: ' + R.F.map(([de, ate, p]) => pct(p) + (ate == null ? ' acima de ' + brl(de).replace(',00', '') : ' até ' + brl(ate).replace(',00', ''))).join(', ') + '.', X0, y, { width: W, lineGap: 1.5 });

    // rodapé com páginas
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i); doc.page.margins.bottom = 0;
      doc.fill('#999').font('Helvetica').fontSize(7).text('Participação TikTok · ' + nomeMes(R.m) + '   ·   página ' + (i + 1) + ' de ' + range.count, X0, doc.page.height - 30, { width: W, align: 'center', lineBreak: false });
    }
    doc.end();
  });
}

async function gerar(m, emp = 'todas') {
  if (!NOME_EMP[emp]) emp = 'todas';
  const cfg = lerPart(); cfg.faixas ||= FAIXAS_PADRAO;
  const [y, mm] = m.split('-').map(Number), pm = mm === 1 ? `${y - 1}-12` : `${y}-${pad(mm - 1)}`;
  const R = await mesDados(m, cfg, emp);
  if (!R) throw new Error('mês sem vendas ainda');
  let ant = null; try { ant = await mesDados(pm, cfg, emp); } catch (e) {}
  return gerarPDF(R, ant);
}

module.exports = function (app) {
  app.get('/relatorio/tiktok.pdf', async (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    const h = hojeSP(), m = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : `${h.getUTCFullYear()}-${pad(h.getUTCMonth() + 1)}`;
    try {
      const emp = String(req.query.emp || 'todas'), pdf = await gerar(m, emp);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="Participacao TikTok ${m}${NOME_EMP[emp] && emp !== 'todas' ? ' ' + emp : ''}.pdf"`);
      res.send(pdf);
    } catch (e) { res.status(500).send('Erro ao gerar o relatório: ' + e.message); }
  });
  // manda o PDF no Telegram do Diego: POST /relatorio/tiktok/enviar?mes=AAAA-MM
  app.post('/relatorio/tiktok/enviar', async (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    const m = String(req.query.mes || ''); if (!/^\d{4}-\d{2}$/.test(m)) return res.status(400).json({ erro: 'mes=AAAA-MM' });
    try { const emp = NOME_EMP[req.query.emp] ? String(req.query.emp) : 'todas', so = emp !== 'todas' ? ' — ' + NOME_EMP[emp] : ''; const pdf = await gerar(m, emp); res.json({ ok: true, r: await require('./telegram').sendTelegramDocument(pdf, `Participacao TikTok ${m}${so}.pdf`, 'Participação TikTok — ' + nomeMes(m) + so) }); }
    catch (e) { res.status(500).json({ erro: e.message }); }
  });
};
module.exports.gerar = gerar;
module.exports._pdf = gerarPDF;
