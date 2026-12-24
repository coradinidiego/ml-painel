/**
 * ADS do Mercado Livre — "o que fazer hoje" (todas as contas), olhando 7 e 15 dias.
 *
 * Base: métricas do Product Ads por anúncio (vendas ATRIBUÍDAS ao ADS) × lucro por unidade do painel
 * (preço − custo ERP − tarifa − frete − imposto − embalagem). Margem % = ACOS de equilíbrio.
 * ACOS alvo sugerido = metade da margem (metade do lucro fica com você, metade vira ADS).
 *
 * Recomendações:
 *   remover    gastou ≥ R$ 5 em 15 dias sem nenhuma venda pelo ADS · ou margem < 5% (não comporta ADS) · ou prejuízo nos 15 e nos 7 dias
 *   acos       campanha individual com ACOS alvo acima do que a margem aguenta → baixar o ACOS alvo (= subir o ROAS)
 *   orcamento  campanha lucrativa batendo no orçamento (gasto/dia nos 7 dias ≥ 80% do orçamento) → subir 50%
 *   criar      anúncio sem ADS, com estoque, margem ≥ 12% ≥ 3 vendas orgânicas em 15 dias e sem gasto de ADS no período (não volta quem foi tirado) → campanha individual
 *   manter     dando lucro com ACOS confortável (só contagem / lista)
 *   aprendizagem  campanha criada ou alterada (ROAS/orçamento, pelo painel ou direto no ML) há menos de 7 dias: nenhuma sugestão de
 *              ajuste de ROAS, orçamento ou saída por prejuízo — o ML avisa ~7 dias de aprendizagem após cada mudança e os números
 *              de 7/15 dias ainda são de antes dela. Anúncio sem venda em campanha própria também espera a aprendizagem
 *              acabar; continua valendo tirar anúncio sem margem (ou sem venda numa campanha com outros anúncios).
 *   voltar     saiu do ADS (pelo painel ou direto no ML) e passou a quarentena (30 dias; 90 se saiu de novo pelo mesmo motivo)
 *              e o que causou a saída mudou → volta em modo teste (R$ 10/dia, ACOS alvo = 1/3 da margem)
 *                semvenda: vendas orgânicas 15d ≥ 3 e ≥ 1,5× as da saída · margem: margem ≥ 12%
 *                prejuizo: margem ≥ 12% e acima do ACOS que tinha · manual: margem ≥ 12% e ≥ 3 orgânicas
 *              Histórico de saídas/voltas: apuracao_cache/ads_saidas.json
 *              Também entra aqui (religar) anúncio pausado no ADS sem gasto há 15+ dias e sem registro de saída, com estoque,
 *              margem ≥ 12% e ≥ 3 vendas orgânicas em 15 dias
 *
 * Roda sozinho todo dia às 7h (Brasília), grava em apuracao_cache/ads_plano.json e manda o resumo no Telegram.
 *  GET  /ml/ads-plano                    último plano (?recalcular=1 refaz)
 *  POST /ml/ads-plano/:idx/campanha/:id  { budget?, acos_target?, status? }   altera uma campanha
 *  POST /ml/ads-plano/:idx/criar         { item, budget, acos_target, nome? } cria campanha individual e coloca o anúncio nela
 *  POST /ml/ads-plano/:idx/remover       { item }                              tira o anúncio do ADS
 */
const fs = require('fs');
const path = require('path');
const DATA = require('./dados');
const A = require('./ads_ml');

const CONTAS = [{ idx: 0, nome: 'Zagodini' }, { idx: 1, nome: 'Com Amor de Mãe' }, { idx: 2, nome: 'Lufe' }];
const ARQ = path.join(DATA, 'apuracao_cache', 'ads_plano.json');
const ler = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
const gravar = (f, o) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); } catch (e) {} };
const delay = ms => new Promise(r => setTimeout(r, ms));
const r2 = v => Math.round((+v || 0) * 100) / 100;
const hojeSP = () => new Date(Date.now() - 3 * 3600e3);
let P = ler(ARQ, null), rodando = false;

const ORC_PADRAO = 20;
const ORC_TESTE = 10;                                      // orçamento da volta em modo teste
const ARQ_SAIDAS = path.join(DATA, 'apuracao_cache', 'ads_saidas.json');
let SAIDAS = ler(ARQ_SAIDAS, {});                          // { "idx|MLB": [{ data, tipo: 'saida'|'volta', motivo, razao, margem, organicas, acos, custo }] }
// saída feita hoje (30/10/2026) antes deste controle existir: entra na quarentena
if (!SAIDAS['2|MLB47278842']) { SAIDAS['2|MLB47278842'] = [{ data: '2026-10-30', tipo: 'saida', razao: 'manual', motivo: 'tirado pela tarefa do dia (antes do controle de quarentena)' }]; gravar(ARQ_SAIDAS, SAIDAS); }
const ARQ_MUD = path.join(DATA, 'apuracao_cache', 'ads_mudancas.json'), ARQ_SNAP = path.join(DATA, 'apuracao_cache', 'ads_camp_snap.json');
let MUD = ler(ARQ_MUD, []), SNAP = ler(ARQ_SNAP, {});   // MUD: [{ idx, conta, campanha, nome, itens, data, tipo: 'orcamento'|'roas', de, para, origem, antes, depois?, veredito? }]
const f2 = v => (v < 0 ? '-' : '+') + 'R$ ' + Math.abs(v).toFixed(2).replace('.', ',');
const metr7 = (k7, luc, lt, pm) => k7 ? { gastoDia: r2(k7.custo / 7), vendasDia: r2(k7.vendas / 7), lucroDia: luc == null ? null : r2(luc / 7), lucroTotalDia: lt == null ? null : r2(lt / 7), roas: k7.custo > 0 ? Math.round(k7.vendas / k7.custo * 10) / 10 : null, precoMedio: pm ?? null } : null;
// primeira vez: usa a última análise salva como "antes" (pega as mudanças feitas hoje direto no ML)
if (!Object.keys(SNAP).length && P?.contas) {
  for (const c of P.contas) for (const r of [...(c.recs || []), ...(c.manter || [])]) {
    if (!r.campanha?.id || (r.campanha.individual === false && r.tipo !== 'orcamento')) continue;
    const s7 = r.s; SNAP[c.idx + '|' + r.campanha.id] = { orcamento: r.campanha.orcamento ?? null, roas: r.campanha.acosAlvo ? Math.round(1000 / r.campanha.acosAlvo) / 10 : null,
      m7: s7 ? { gastoDia: Math.round(s7.custo / 7 * 100) / 100, vendasDia: Math.round(s7.vendas / 7 * 100) / 100, lucroDia: s7.lucro == null ? null : Math.round(s7.lucro / 7 * 100) / 100, roas: s7.custo > 0 ? Math.round(s7.vendas / s7.custo * 10) / 10 : null } : null, em: (P.em || '').slice(0, 10) };
  }
  if (Object.keys(SNAP).length) gravar(ARQ_SNAP, SNAP);
}
function registrarMudanca(o) {
  // mesma campanha e mesmo tipo no mesmo dia: atualiza em vez de duplicar
  const u = MUD.find(x => x.idx === o.idx && String(x.campanha) === String(o.campanha) && x.tipo === o.tipo && x.data === o.data);
  if (u) Object.assign(u, { para: o.para, origem: u.origem === 'painel' ? 'painel' : o.origem }); else MUD.push(o);
  MUD = MUD.filter(x => diasDesde(x.data) <= 60); gravar(ARQ_MUD, MUD);
}
/** Compara com a análise anterior: orçamento ou ROAS objetivo diferente = alguém mudou (no painel ou no ML) */
function detectarMudancas(c, Q, camp7, lucCamp, itensCamp, lucTotCamp, contaLT, precoCamp = {}) {
  const contaAnt = SNAP['conta|' + c.idx]?.lt ?? null;   // lucro total/dia da conta na análise anterior (controle da sazonalidade)
  for (const k of Q.campanhas) {
    const key = c.idx + '|' + k.id, ant = SNAP[key], roasK = k.acosAlvo ? Math.round(1000 / k.acosAlvo) / 10 : null;
    if (ant) {
      const base = { idx: c.idx, conta: c.nome, campanha: k.id, nome: k.nome, itens: itensCamp[k.id] || [], data: diaSP(), origem: 'detectada', antes: ant.m7 ? { ...ant.m7, contaLT: contaAnt } : ant.m7 };
      if (ant.orcamento != null && k.orcamento != null && Math.abs(ant.orcamento - k.orcamento) >= 0.5) registrarMudanca({ ...base, tipo: 'orcamento', de: ant.orcamento, para: k.orcamento });
      if (ant.roas != null && roasK != null && Math.abs(ant.roas - roasK) >= 0.2) registrarMudanca({ ...base, tipo: 'roas', de: ant.roas, para: roasK });
    }
    SNAP[key] = { orcamento: k.orcamento ?? null, roas: roasK, m7: metr7(camp7[String(k.id)], lucCamp[k.id], lucTotCamp[k.id], precoCamp[k.id]), em: diaSP(), desde: ant ? (ant.desde || null) : (Object.keys(SNAP).some(z => z.startsWith(c.idx + '|')) ? diaSP() : null) };
  }
  SNAP['conta|' + c.idx] = { lt: contaLT, em: diaSP() };
  gravar(ARQ_SNAP, SNAP);
}
/** Resultado das mudanças com 14 a 45 dias: antes (7 dias anteriores à mudança) × depois (últimos 7 dias).
 *  Mede pelo LUCRO TOTAL do anúncio (orgânico + ADS − gasto), descontando o que a conta inteira variou no período (sazonalidade, Black Friday).
 *  Mudanças antigas, sem o lucro total gravado, seguem pelo lucro do ADS. */
/** Datas do ML em que a comparação antes × depois não vale (demanda e preço fora do normal) */
const EVENTOS = [['2026-11-23', '2026-11-30', 'Black Friday'], ['2026-12-10', '2026-12-13', '12.12'], ['2026-12-18', '2026-12-24', 'Natal']];
const eventoEm = (ini, fim) => (EVENTOS.find(([a, b]) => ini <= b && fim >= a) || [])[2] || null;
const somaDias = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
function avaliarMudancas(c, Q, camp7, lucCamp, lucTotCamp, contaLT, precoCamp = {}) {
  const out = [], empate = {};
  // Uma mudança por campanha: só a MAIS RECENTE é julgada (as anteriores foram substituídas por ela e já não existem no ML).
  // Mudar várias vezes e julgar cada uma contra os mesmos 7 dias de hoje gerava 3 "voltar" para a mesma campanha.
  const ultima = {};
  for (const m of MUD.filter(x => x.idx === c.idx)) { const k = String(m.campanha); if (!ultima[k] || m.data > ultima[k].data) ultima[k] = m; }
  const anterioresDe = m => MUD.filter(x => x.idx === c.idx && String(x.campanha) === String(m.campanha) && x !== m && diasDesde(x.data) <= 60).sort((a, b) => a.data < b.data ? -1 : 1)
    .map(x => ({ data: x.data, tipo: x.tipo, de: x.de, para: x.para }));
  for (const x of Q.itens) if (x.campanha && x.margem?.pct > 0) empate[x.campanha.id] = Math.max(empate[x.campanha.id] || 0, 100 / x.margem.pct);
  for (const m of Object.values(ultima)) {
    const d = diasDesde(m.data); if (d < ESPERA || d > 45 || !m.antes) continue;
    const k = Q.campanhas.find(k => String(k.id) === String(m.campanha));
    const dep = metr7(camp7[String(m.campanha)], lucCamp[m.campanha], lucTotCamp[m.campanha], precoCamp[m.campanha]); if (!dep) continue;
    const A = m.antes, dl = (dep.lucroDia ?? 0) - (A.lucroDia ?? 0), dv = dep.vendasDia - A.vendasDia, emp = empate[m.campanha];
    let ver, acao = null;
    const anteriores = anterioresDe(m), hoje = diaSP();
    // confundidores: comparar 7 dias normais com 7 dias de Black Friday, ou com o preço do anúncio diferente, não diz nada sobre a mudança
    const evAntes = eventoEm(somaDias(m.data, -7), somaDias(m.data, -1)), evDepois = eventoEm(somaDias(hoje, -7), somaDias(hoje, -1));
    const pA = A.precoMedio, pD = dep.precoMedio, precoMudou = pA > 0 && pD > 0 && Math.abs(pD - pA) / pA > 0.05;
    const fatorCru = A.contaLT > 0 && contaLT > 0 ? contaLT / A.contaLT : 1;
    if (precoMudou) ver = { ok: null, txt: `inconclusivo: o preço médio vendido mudou de R$ ${pA.toFixed(2)} para R$ ${pD.toFixed(2)} entre o antes e o depois — a diferença de resultado é do preço, não da mudança de ${m.tipo === 'orcamento' ? 'orçamento' : 'ROAS'}` };
    else if (evDepois && !evAntes || evAntes && !evDepois) ver = { ok: null, txt: `inconclusivo: ${evDepois || evAntes} caiu dentro de um dos períodos comparados — esperar 7 dias normais para julgar` };
    else if (fatorCru > 2 || fatorCru < 0.5) ver = { ok: null, txt: `inconclusivo: a conta inteira variou ${Math.round((fatorCru - 1) * 100)}% no período (sazonalidade) — não dá para isolar o efeito da mudança` };
    else if (A.lucroTotalDia != null && dep.lucroTotalDia != null) {
      if ((A.gastoDia || 0) < 1 && (dep.gastoDia || 0) < 1) ver = { ok: null, txt: 'gasto abaixo de R$ 1/dia antes e depois — sem efeito mensurável' };
      else {
        const fator = A.contaLT > 0 && contaLT > 0 ? Math.max(0.5, Math.min(2, contaLT / A.contaLT)) : 1;
        const esperado = A.lucroTotalDia * fator, dif = dep.lucroTotalDia - esperado, tol = Math.max(1, Math.abs(esperado) * 0.1);
        const ctx = `lucro total do anúncio (orgânico + ADS) R$ ${A.lucroTotalDia.toFixed(2)} → R$ ${dep.lucroTotalDia.toFixed(2)}/dia` + (fator !== 1 ? `; a conta variou ${fator >= 1 ? '+' : ''}${Math.round((fator - 1) * 100)}% no período, o esperado era R$ ${esperado.toFixed(2)}/dia` : '');
        if (dif > tol) ver = { ok: true, txt: `funcionou: ${f2(dif)}/dia acima do esperado — ${ctx}` };
        else if (dif < -tol) { ver = { ok: false, txt: `piorou: ${f2(dif)}/dia abaixo do esperado — ${ctx}` + (m.de != null ? ' — voltar ao que era' : '') }; if (m.de != null) acao = m.tipo === 'orcamento' ? { budget: m.de } : { acos_target: r2(100 / m.de), roas: m.de }; }
        else ver = { ok: null, txt: `sem diferença relevante — ${ctx}` };
      }
    } else if (m.tipo === 'orcamento') {
      if (dl >= 0) ver = { ok: true, txt: `funcionou: lucro ${f2(dl)}/dia e vendas ${f2(dv)}/dia` };
      else if (m.para > m.de && ((dep.lucroDia ?? 0) < 0 || (emp && dep.roas != null && dep.roas < emp))) { ver = { ok: false, txt: `piorou: lucro ${f2(dl)}/dia e ROAS real ${A.roas ?? '—'}x → ${dep.roas ?? '—'}x` + (emp ? ` (empate ${Math.round(emp * 10) / 10}x)` : '') + ' — voltar o orçamento' }; acao = { budget: m.de }; }
      else ver = { ok: null, txt: `lucro ${f2(dl)}/dia, ROAS real ${A.roas ?? '—'}x → ${dep.roas ?? '—'}x — acompanhar` };
    } else {
      if (dl >= 0) ver = { ok: true, txt: `funcionou: lucro ${f2(dl)}/dia (ROAS real ${A.roas ?? '—'}x → ${dep.roas ?? '—'}x)` };
      else if (m.para > m.de && A.vendasDia > 0 && dep.vendasDia < A.vendasDia * 0.5) ver = { ok: false, txt: `ROAS objetivo alto travou as entregas: vendas pelo ADS caíram ${Math.round((1 - dep.vendasDia / A.vendasDia) * 100)}% e o lucro mudou ${f2(dl)}/dia — considerar voltar um pouco` };
      else ver = { ok: null, txt: `lucro ${f2(dl)}/dia, ROAS real ${A.roas ?? '—'}x → ${dep.roas ?? '—'}x — acompanhar` };
    }
    if (acao && anteriores.length) acao.sequencia = anteriores.length + 1;
    out.push({ ...m, dias: d, depois: dep, veredito: ver, acao, anteriores, atual: k ? { orcamento: k.orcamento, roas: k.acosAlvo ? Math.round(1000 / k.acosAlvo) / 10 : null } : null });
  }
  return out.sort((a, b) => (a.veredito.ok === false ? 0 : a.veredito.ok == null ? 1 : 2) - (b.veredito.ok === false ? 0 : b.veredito.ok == null ? 1 : 2));
}
const ESPERA = 14;                                         // dias até julgar uma mudança
const APRENDIZ = 7;                                        // campanha nova ou alterada fica ~7 dias em aprendizagem no ML: não se mexe nela nesse período
const diaSP = () => hojeSP().toISOString().slice(0, 10);
const diasDesde = d => Math.floor((Date.parse(diaSP()) - Date.parse(d)) / 864e5);
const razaoDe = (motivo, x) => /sem nenhuma venda/.test(motivo || '') ? 'semvenda' : /margem de .* não comporta/.test(motivo || '') ? 'margem' : /prejuízo/.test(motivo || '') ? 'prejuizo'
  : x ? (!x.unidadesAds ? 'semvenda' : (x.margem?.pct ?? 99) < 5 ? 'margem' : (x.lucroAds ?? 0) < 0 ? 'prejuizo' : 'manual') : 'manual';
function registrarSaida(idx, item, motivo, x) {
  const L = SAIDAS[idx + '|' + item] ||= [], u = L[L.length - 1];
  if (u && u.tipo === 'saida' && diasDesde(u.data) < 15) { if (u.pendente && u.data !== diaSP()) { delete u.pendente; gravar(ARQ_SAIDAS, SAIDAS); } return; }   // já registrada (2º dia fora: confirma)
  // Saída detectada (não pedida pelo painel): o ML pausa o anúncio por instantes ao mudar preço/estoque, então só vale se continuar fora no dia seguinte
  L.push({ ...(motivo ? {} : { pendente: true }), data: diaSP(), tipo: 'saida', razao: razaoDe(motivo, x), motivo: motivo || 'saiu do ADS', margem: x?.margem?.pct ?? null, organicas: x?.organicas ?? null, acos: x?.acos ?? null, custo: x?.custo ?? null });
  gravar(ARQ_SAIDAS, SAIDAS);
}
function registrarVolta(idx, item) { const L = SAIDAS[idx + '|' + item]; if (L) { L.push({ data: diaSP(), tipo: 'volta' }); gravar(ARQ_SAIDAS, SAIDAS); } }
const NOME_RAZAO = { semvenda: 'gastou sem vender', margem: 'margem baixa', prejuizo: 'prejuízo', manual: 'tirado manualmente' };
/** Situação de quem já saiu do ADS: null (nunca saiu / voltou), { quarentena } ou { pode, motivo } */
function avaliarVolta(idx, x) {
  const L = SAIDAS[idx + '|' + x.id]; if (!L?.length) return null;
  const u = L[L.length - 1]; if (u.tipo !== 'saida' || u.pendente) return null;
  const mesmas = L.filter(e => e.tipo === 'saida' && e.razao === u.razao).length;
  const prazo = mesmas >= 2 ? 90 : 30, passou = diasDesde(u.data);
  if (passou < prazo) return { quarentena: true, faltam: prazo - passou, prazo, saida: u };
  const m = x.margem?.pct, org = x.organicas || 0;
  let ok = false, mudou = '';
  if (m == null || (x.estoque ?? 1) <= 0) ok = false;
  else if (u.razao === 'semvenda') { ok = m >= 12 && org >= 3 && org >= 1.5 * (u.organicas || 0); mudou = `vendas orgânicas ${u.organicas ?? '?'} → ${org} em 15 dias`; }
  else if (u.razao === 'margem') { ok = m >= 12; mudou = `margem ${u.margem ?? '?'}% → ${m}%`; }
  else if (u.razao === 'prejuizo') { ok = m >= 12 && m > (u.acos || 0); mudou = `margem ${m}% agora comporta o ROAS de ${roas(u.acos)} que tinha`; }
  else { ok = m >= 12 && org >= 3; mudou = `margem ${m}% · ${org} venda(s) orgânica(s) em 15 dias`; }
  return ok ? { pode: true, saida: u, motivo: `saiu em ${u.data.split('-').reverse().join('/')} (${NOME_RAZAO[u.razao]})${mesmas >= 2 ? ' pela ' + mesmas + 'ª vez' : ''} · ${mudou} → testar de novo` } : { aguardando: true, saida: u };
}                                     // orçamento diário sugerido para campanha nova
const roas = a => a > 0 ? String(Math.round(1000 / a) / 10).replace('.', ',') + 'x' : '—';   // ACOS % → ROAS (100 ÷ ACOS)
const ACOS_MIN = 100 / 35;                                 // ROAS objetivo máximo aceito pelo ML: 35x
const acosAlvo = m => Math.max(ACOS_MIN, Math.min(30, Math.floor(m / 2)));   // metade da margem → ROAS entre 3,3x e 35x

/** % do lucro das vendas do ADS que o próprio ADS consumiu: gasto ÷ (lucro depois do ADS + gasto) */
const pctAds = L => { const g = L.reduce((a, x) => a + (x.lucroAds != null ? x.custo : 0), 0), l = L.reduce((a, x) => a + (x.lucroAds || 0), 0); return g + l > 0 ? Math.round(g / (g + l) * 100) : null; };

/** Uma ação por campanha. Regras (boa prática de PPC: uma mudança de cada vez, julgada depois do prazo):
 *  1. "Resultado da mudança" que piorou e tem o que reverter MANDA sobre as outras sugestões da mesma campanha:
 *     - se antes da mudança a campanha dava lucro, a ação é VOLTAR ao que era (rec 'reverter'), não tirar do ADS nem mexer em outra coisa;
 *     - se antes também dava prejuízo, voltar não resolve: fica a sugestão de tirar e o resultado perde o botão.
 *  2. Duas sugestões de ajuste (ROAS/orçamento) para a mesma campanha: fica só a de maior prioridade. */
function consolidar(recs, resultados, ok) {
  const campDe = r => r.campanha?.id != null ? String(r.campanha.id) : null;
  for (const m of resultados) {
    if (!m.acao) continue;
    const k = String(m.campanha), daCamp = recs.filter(r => campDe(r) === k);
    if (!daCamp.length) continue;
    const antesLucro = (m.antes?.lucroTotalDia ?? m.antes?.lucroDia ?? 0) > 0;
    const val = m.tipo === 'orcamento' ? `orçamento R$ ${m.de} → R$ ${m.para}/dia` : `ROAS ${String(m.de).replace('.', ',')}x → ${String(m.para).replace('.', ',')}x`;
    const seq = m.anteriores?.length ? ` (${m.anteriores.length + 1}ª mudança seguida desde ${m.anteriores[0].data.split('-').reverse().slice(0, 2).join('/')})` : '';
    if (antesLucro) {
      const base = daCamp[0], i = recs.indexOf(base);
      const sug = m.acao.budget ? { budget: m.acao.budget } : { acos_target: m.acao.acos_target, roas: m.acao.roas };
      recs[i] = { ...base, tipo: 'reverter', peso: 1e6, sugestao: sug, mudanca: { tipo: m.tipo, de: m.de, para: m.para, data: m.data },
        motivo: `a mudança de ${m.data.split('-').reverse().slice(0, 2).join('/')} (${val})${seq} piorou: lucro ${m.antes.lucroTotalDia != null ? 'total' : 'do ADS'} R$ ${(m.antes.lucroTotalDia ?? m.antes.lucroDia).toFixed(2)} → R$ ${(m.depois.lucroTotalDia ?? m.depois.lucroDia).toFixed(2)}/dia — antes dela dava lucro, então voltar ao que era vem antes de tirar ou ajustar outra coisa` + (daCamp.some(r => r.tipo === 'remover') ? ' (sugestão de tirar do ADS retirada)' : '') };
      for (const r of daCamp.slice(1)) recs.splice(recs.indexOf(r), 1);
      m.acao = null; m.veredito.txt += ' → ação em "Voltar a mudança"';
    } else {
      m.acao = null; m.veredito.txt += ' — voltar não resolve: antes da mudança também não dava lucro; a ação está nas sugestões da campanha';
    }
  }
  // uma sugestão de ajuste por campanha
  const vistos = {};
  for (const r of [...recs].sort((a, b) => ({ reverter: 0, acos: 1, apertar: 2, orcamento: 3 }[a.tipo] ?? 9) - ({ reverter: 0, acos: 1, apertar: 2, orcamento: 3 }[b.tipo] ?? 9))) {
    if (!['reverter', 'acos', 'apertar', 'orcamento'].includes(r.tipo)) continue;
    const k = campDe(r); if (!k) continue;
    if (vistos[k]) recs.splice(recs.indexOf(r), 1); else vistos[k] = r.tipo;
  }
  // "religar"/"criar" de anúncios que estavam na MESMA campanha (ex.: anúncio normal + catálogo do mesmo produto): uma sugestão só
  // por campanha (Diego, 14/12: o aviso do Telegram vinha duplicado). Fica a de maior peso; os outros anúncios vão junto (itens)
  // e entram na campanha nova quando ele clicar.
  const porCamp = {};
  for (const r of [...recs].sort((a, b) => b.peso - a.peso)) {
    if (!['voltar', 'criar'].includes(r.tipo)) continue;
    const k = campDe(r); if (!k) continue;
    const b = porCamp[k];
    if (!b) { porCamp[k] = r; r.itens = [r.item]; continue; }
    if (!b.itens.includes(r.item)) { b.itens.push(r.item); b.peso += r.peso || 0; b.motivo += ` · junto: ${r.item} (mesma campanha)`; }
    recs.splice(recs.indexOf(r), 1);
  }
  // "remover" de um item cuja campanha já tem ajuste/reversão: o ajuste vale para a campanha inteira — remover fica para depois do prazo
  for (const r of [...recs]) if (r.tipo === 'remover' && vistos[campDe(r)] && vistos[campDe(r)] !== 'remover') { recs.splice(recs.indexOf(r), 1); ok.push({ ...r, tipo: 'manter', peso: 0, nota: `${r.motivo} — a campanha já tem uma ação sugerida (${vistos[campDe(r)]}); reavaliar depois dela` }); }
}

async function pronto(idx, dias, forcar) {
  let e = A.estado(idx, dias);
  // "Analisar agora" (manual) sempre busca de novo no ML: pausas/ajustes feitos agora há pouco têm que aparecer
  if (forcar || !e || e.status !== 'pronto' || Date.now() - Date.parse(e.em || 0) > 3 * 3600e3) e = await A.carregar(idx, dias);
  if (e.status !== 'pronto') throw new Error(e.erro || 'ADS não carregou');
  return e;
}

function planoConta(c, Q, S, L60) {   // Q = 15 dias, S = 7 dias, L60 = { dias, itens } gasto/unidades do período longo (cauda)
  const s7 = Object.fromEntries(S.itens.map(x => [x.id, x]));
  const camp15 = Object.fromEntries(Q.campanhas.map(k => [String(k.id), k])), camp7 = Object.fromEntries(S.campanhas.map(k => [String(k.id), k]));
  const naCamp = {};                       // campanha → anúncios ativos/pausados nela
  for (const x of Q.itens) if (x.campanha && ['active', 'paused'].includes(x.status)) (naCamp[x.campanha.id] ||= []).push(x);
  const recs = [], ok = [], quarentena = [], aprendendo = {};
  // Aprendizagem (boa prática do Mercado Ads): campanha criada ou alterada (ROAS/orçamento) há menos de 7 dias não recebe
  // nova sugestão de ajuste — o algoritmo ainda está se acomodando e os números de 7/15 dias são quase todos de ANTES da mudança.
  // Vale também para a mudança feita direto no ML depois da última análise (comparada aqui com a foto anterior, antes de sugerir).
  const emAprendizagem = (k, dias = APRENDIZ) => {
    if (!k?.id) return null;
    const key = c.idx + '|' + k.id, ant = SNAP[key], atual = camp15[String(k.id)];
    let data = null, o = null;
    for (const u of MUD) if (u.idx === c.idx && String(u.campanha) === String(k.id) && (!data || u.data > data)) { data = u.data; o = u.tipo === 'orcamento' ? 'orçamento alterado' : 'ROAS alterado'; }
    if (ant && atual) {
      const rk = atual.acosAlvo ? Math.round(1000 / atual.acosAlvo) / 10 : null;
      if ((ant.roas != null && rk != null && Math.abs(ant.roas - rk) >= 0.2) || (ant.orcamento != null && atual.orcamento != null && Math.abs(ant.orcamento - atual.orcamento) >= 0.5)) { data = diaSP(); o = 'alterada no ML'; }
      if (ant.desde && (!data || ant.desde > data)) { data = ant.desde; o = 'campanha nova'; }
    } else if (!ant && atual && Object.keys(SNAP).some(z => z.startsWith(c.idx + '|'))) { data = diaSP(); o = 'campanha nova'; }
    if (!data || diasDesde(data) >= dias) return null;
    const ate = new Date(Date.parse(data) + dias * 864e5).toISOString().slice(0, 10);
    return (aprendendo[k.id] = { campanha: k.id, nome: atual?.nome || k.nome, data, oque: o, ate, faltam: dias - diasDesde(data), itens: (naCamp[k.id] || []).map(x => x.id) });
  };
  const base = x => ({ conta: c.nome, idx: c.idx, item: x.id, titulo: x.titulo, sku: x.sku, thumb: x.thumb, link: x.link, preco: x.preco, margem: x.margem?.pct ?? null, lucroUn: x.margem?.lucro ?? null,
    campanha: x.campanha ? { id: x.campanha.id, nome: camp15[String(x.campanha.id)]?.nome || x.campanha.nome, orcamento: camp15[String(x.campanha.id)]?.orcamento ?? null, acosAlvo: camp15[String(x.campanha.id)]?.acosAlvo ?? null, individual: (naCamp[x.campanha.id] || []).length <= 1 } : null,
    q: { custo: x.custo, un: x.unidadesAds, vendas: x.vendasAds, acos: x.acos, lucro: x.lucroAds, organicas: x.organicas },
    s: s7[x.id] ? { custo: s7[x.id].custo, un: s7[x.id].unidadesAds, vendas: s7[x.id].vendasAds, acos: s7[x.id].acos, lucro: s7[x.id].lucroAds } : null });
  for (const x of Q.itens) {
    const m = x.margem?.pct, ativo = x.campanha && x.status === 'active', b = base(x), y = b.s || {};
    if (ativo) {
      // voltou ao ADS (pelo painel ou direto no ML, ex.: campanha própria criada): sai da quarentena
      { const L = SAIDAS[c.idx + '|' + x.id], u = L?.[L.length - 1];
        if (u?.tipo === 'saida') { if (u.pendente || (u.data === diaSP() && !/painel|tarefa/.test(u.motivo || ''))) { L.pop(); if (!L.length) delete SAIDAS[c.idx + '|' + x.id]; gravar(ARQ_SAIDAS, SAIDAS); } else registrarVolta(c.idx, x.id); } }   // pausa de instantes do ML: não era saída
      // campanha própria em aprendizagem (criada/alterada há menos de 7 dias): o gasto sem venda é de antes do ajuste ou do próprio
      // aprendizado — não manda tirar; espera o ML estabilizar (aparece em "Campanhas novas ou alteradas")
      const aprendSemVenda = !x.unidadesAds && b.campanha?.individual ? emAprendizagem(b.campanha) : null;
      if (x.custo >= 5 && !x.unidadesAds) { if (aprendSemVenda) continue; recs.push({ ...b, tipo: 'remover', peso: x.custo, motivo: `R$ ${x.custo.toFixed(2)} em 15 dias sem nenhuma venda pelo ADS` }); continue; }
      if (m != null && m < 5 && x.custo >= 3 && (x.lucroAds ?? 0) <= 0) { recs.push({ ...b, tipo: 'remover', peso: x.custo, motivo: `margem de ${m}% não comporta ADS (R$ ${x.custo.toFixed(2)} gastos em 15 dias)` }); continue; }
      // cauda: gastou no período longo (60 dias) mais que o lucro de 1 unidade e não vendeu nada pelo ADS
      { const z = L60?.itens?.[x.id], lim = Math.max(2, x.margem?.lucro > 0 ? x.margem.lucro : 3);
        if (z && !z.un && !x.unidadesAds && z.custo >= lim && aprendSemVenda) continue;
        if (z && !z.un && !x.unidadesAds && z.custo >= lim) { recs.push({ ...b, tipo: 'remover', peso: z.custo, motivo: `R$ ${z.custo.toFixed(2)} em ${L60.dias} dias sem nenhuma venda pelo ADS — já gastou mais que o lucro de 1 unidade (R$ ${lim.toFixed(2)})` }); continue; } }
      // ACOS bem abaixo da margem mas "prejuízo": o preço que vendeu não bate com o de hoje (variação/kit) — não recomenda no escuro
      const incoerente = x.acos != null && m != null && x.acos < m * 0.7;
      if (x.lucroAds != null && x.lucroAds < -5 && (y.lucro ?? 0) <= 0 && !incoerente && emAprendizagem(b.campanha)) continue;   // acabou de ser ajustada: espera o efeito
      if (x.lucroAds != null && x.lucroAds < -5 && (y.lucro ?? 0) <= 0 && !incoerente) {
        // O lucro do ADS é calculado no preço que REALMENTE vendeu; a margem e o "empate" do anúncio são no preço de hoje.
        // Quando o preço mudou (promoção que acabou ou começou), os dois contam histórias diferentes — explica e projeta no preço de hoje.
        const pm = x.precoMedioAds, precoMudou = pm > 0 && x.preco > 0 && x.dirU >= 3 && Math.abs(pm - x.preco) / x.preco > 0.05;
        const lucroHoje = x.margem?.lucro != null ? r2(x.unidadesAds * x.margem.lucro - x.custo) : null;   // mesmas vendas, no preço de hoje
        const realTxt = pm > 0 ? ` — vendeu a R$ ${pm.toFixed(2)} em média (margem real ${x.margemReal ?? '?'}%, empate ${roas(x.margemReal)})` : '';
        if (precoMudou && lucroHoje != null && lucroHoje > 0) {
          // no preço de hoje as mesmas vendas dariam lucro: não tira — espera 7 dias de vendas no preço novo (mesma regra da aprendizagem)
          ok.push({ ...b, tipo: 'manter', peso: 0, nota: `prejuízo de R$ ${(-x.lucroAds).toFixed(2)} em 15 dias${realTxt}; desde a troca de preço vende a R$ ${x.preco.toFixed(2)} (margem ${m}%, empate ${roas(m)}) e o ROAS real de ${roas(x.acos)} cobre: as mesmas vendas dariam R$ ${lucroHoje.toFixed(2)} → manter e reavaliar em 7 dias` });
          continue;
        }
        const alvo = m != null ? acosAlvo(m) : null;
        if (b.campanha?.individual && alvo && m >= 8 && (b.campanha.acosAlvo == null || b.campanha.acosAlvo > alvo)) recs.push({ ...b, tipo: 'acos', peso: -x.lucroAds, sugestao: { acos_target: alvo }, motivo: `prejuízo de R$ ${(-x.lucroAds).toFixed(2)} em 15 dias (ROAS ${roas(x.acos)} · precisa de ${roas(m)} só para empatar com a margem de ${m}%)` });
        else recs.push({ ...b, tipo: 'remover', peso: -x.lucroAds, motivo: `prejuízo de R$ ${(-x.lucroAds).toFixed(2)} em 15 dias (ROAS ${roas(x.acos)}${precoMudou ? realTxt + `; no preço de hoje, R$ ${x.preco.toFixed(2)}, o empate é ${roas(m)} e as mesmas vendas ainda dariam R$ ${(lucroHoje ?? 0).toFixed(2)}` : ` · empate em ${roas(m)}`})` + (b.campanha && !b.campanha.individual ? ' — está numa campanha com outros anúncios, não dá para ajustar só ele' : '') });
        continue;
      }
      if (b.campanha?.individual && m != null && b.campanha.acosAlvo != null && b.campanha.acosAlvo > m && x.custo >= 1) {
        if (emAprendizagem(b.campanha)) { if (x.lucroAds > 0) ok.push({ ...b, tipo: 'manter', peso: x.lucroAds }); continue; }
        if (acosAlvo(m) >= b.campanha.acosAlvo - 0.01) {   // já está no máximo (35x): não tem o que subir
          if (m < ACOS_MIN && ((y.lucro ?? 0) < 0 || (x.lucroAds ?? 0) < 0)) { recs.push({ ...b, tipo: 'remover', peso: x.custo, motivo: `margem de ${m}% precisa de ROAS ${roas(m)} para empatar, acima do máximo de 35x do ML — com prejuízo no ADS` }); continue; }
          if (x.lucroAds > 0) ok.push({ ...b, tipo: 'manter', peso: x.lucroAds });
          continue;
        }
        recs.push({ ...b, tipo: 'acos', peso: x.custo, sugestao: { acos_target: acosAlvo(m) }, motivo: `ROAS objetivo da campanha (${roas(b.campanha.acosAlvo)}) está abaixo do mínimo para empatar com a margem de ${m}% (${roas(m)})` }); continue;
      }
      // dá lucro, mas o ADS fica com mais da metade do lucro das vendas dele → subir o ROAS objetivo 1 degrau (não pausa: continua vendendo)
      { const antes = (x.lucroAds ?? 0) + x.custo, parte = antes > 0 ? x.custo / antes : null, rAtual = b.campanha?.acosAlvo ? 100 / b.campanha.acosAlvo : null;
        const aprend = b.campanha ? emAprendizagem(b.campanha) : null;
        const recente = b.campanha && (!!aprend || MUD.some(u => u.idx === c.idx && String(u.campanha) === String(b.campanha.id) && u.tipo === 'roas' && diasDesde(u.data) < ESPERA));
        if (b.campanha?.individual && x.lucroAds > 0 && x.custo >= 10 && parte > 0.5 && rAtual && rAtual < 34.5 && !recente) {
          const prox = rAtual < 24.5 ? 25 : rAtual < 29.5 ? 30 : 35;
          recs.push({ ...b, tipo: 'apertar', peso: x.custo, pctAds: Math.round(parte * 100), sugestao: { acos_target: prox === 35 ? ACOS_MIN : r2(100 / prox) },
            motivo: `dá lucro, mas o ADS fica com ${Math.round(parte * 100)}% do lucro das vendas dele (gastou R$ ${x.custo.toFixed(2)} para sobrar R$ ${x.lucroAds.toFixed(2)}) · ROAS real ${roas(x.acos)}, empate ${roas(m)} · ${x.organicas || 0} venda(s) orgânica(s) em 15 dias` });
          continue;
        } }
      if (x.lucroAds > 0) ok.push({ ...b, tipo: 'manter', peso: x.lucroAds });
    } else if (x.status !== 'hold' && (!x.campanha || x.status !== 'active')) {
      // gastou nos 15 dias e não está mais ativo = saiu do ADS (pelo painel ou direto no ML): registra para a quarentena
      if (x.custo > 0) registrarSaida(c.idx, x.id, null, x);
      const v = avaliarVolta(c.idx, x);
      if (v?.quarentena) { quarentena.push({ ...b, tipo: 'quarentena', faltam: v.faltam, prazo: v.prazo, saida: v.saida }); continue; }
      if (v?.pode) { recs.push({ ...b, tipo: 'voltar', peso: (x.organicas || 0) * (x.margem?.lucro || 0), sugestao: { budget: ORC_TESTE, acos_target: Math.max(ACOS_MIN, Math.floor(m / 3)) }, motivo: v.motivo, saida: v.saida }); continue; }
      if (v || x.custo > 0) continue;   // saiu e ainda não mudou nada · ou acabou de sair
      // religar: anúncio pausado no ADS há tempo (sem gasto nos 15 dias e sem registro de saída no painel — pausado antes do controle
      // de quarentena ou direto no ML) que hoje tem margem e vendas orgânicas → volta em teste (R$ 10/dia), igual ao "voltar" (pedido do Diego 10/12)
      if (x.campanha && x.status === 'paused' && (x.estoque ?? 1) > 0 && m != null && m >= 12 && (x.organicas || 0) >= 3) {
        recs.push({ ...b, tipo: 'voltar', religar: true, peso: (x.organicas || 0) * (x.margem?.lucro || 0), sugestao: { budget: ORC_TESTE, acos_target: Math.max(ACOS_MIN, Math.floor(m / 3)) },
          motivo: `pausado no ADS (sem gasto há mais de 15 dias) · ${x.organicas || 0} venda(s) ${x.organicasPedidos ? 'nos pedidos do ML' : 'orgânica(s)'} em 15 dias · margem ${m}% → religar em teste` });
        continue;
      }
      if (!((!x.campanha || x.status === 'idle' || x.status === 'deleted') && (x.estoque ?? 1) > 0 && m != null && m >= 12 && (x.organicas || 0) >= 3)) continue;
      // (custo > 0 nos 15 dias = esteve no ADS e foi tirado: não sugere voltar)
      recs.push({ ...b, tipo: 'criar', peso: (x.organicas || 0) * (x.margem?.lucro || 0) + (x.recomendado ? 5 : 0), sugestao: { budget: ORC_PADRAO, acos_target: acosAlvo(m) },
        motivo: `sem ADS · ${x.organicas || 0} venda(s) ${x.organicasPedidos ? 'nos pedidos do ML' : 'orgânica(s)'} em 15 dias${x.recomendado ? ' · recomendado pelo ML' : ''} · margem ${m}%` });
    }
  }
  // campanhas lucrativas batendo no orçamento
  for (const k of Q.campanhas) {
    const k7 = camp7[String(k.id)]; if (k.status !== 'active' || !k.orcamento || !k7) continue;
    const gDia = k7.custo / 7, its = naCamp[k.id] || [], luc = its.reduce((a, x) => a + (s7[x.id]?.lucroAds || 0), 0);
    if (gDia >= 0.8 * k.orcamento && luc > 0 && !emAprendizagem(k)) {
      const novo = Math.ceil(k.orcamento * 1.5 / 5) * 5;
      recs.push({ conta: c.nome, idx: c.idx, tipo: 'orcamento', peso: luc, campanha: { id: k.id, nome: k.nome, orcamento: k.orcamento, acosAlvo: k.acosAlvo, individual: its.length <= 1 },
        titulo: k.nome, item: its.length === 1 ? its[0].id : null, itens: its.map(x => x.id), thumb: its[0]?.thumb, link: its.length === 1 ? its[0].link : null,
        s: { custo: k7.custo, vendas: k7.vendas, acos: k7.acos, lucro: r2(luc) }, sugestao: { budget: novo },
        motivo: `gastando R$ ${gDia.toFixed(2)}/dia de R$ ${k.orcamento} (7 dias) com lucro de R$ ${luc.toFixed(2)} depois do ADS` });
    }
  }
  const lucCamp = {}, itensCamp = {}, lucTotCamp = {};
  for (const [id, its] of Object.entries(naCamp)) { lucCamp[id] = its.reduce((a, x) => a + (s7[x.id]?.lucroAds || 0), 0); lucTotCamp[id] = its.reduce((a, x) => a + (s7[x.id]?.lucroTotal || 0), 0); itensCamp[id] = its.map(x => x.id); }
  const contaLT = r2(S.itens.reduce((a, x) => a + (x.lucroTotal || 0), 0) / 7);   // lucro total/dia da conta (7 dias): controle da sazonalidade
  const precoCamp = {};   // preço médio realmente vendido pelo ADS na campanha (7 dias) — para saber se o antes × depois compara o mesmo preço
  for (const [id, its] of Object.entries(naCamp)) { const u = its.reduce((a, x) => a + (s7[x.id]?.dirU || 0), 0), v = its.reduce((a, x) => a + (s7[x.id]?.dirV || 0), 0); if (u >= 3) precoCamp[id] = r2(v / u); }
  const resultados = avaliarMudancas(c, Q, camp7, lucCamp, lucTotCamp, contaLT, precoCamp);
  detectarMudancas(c, Q, camp7, lucCamp, itensCamp, lucTotCamp, contaLT, precoCamp);
  consolidar(recs, resultados, ok);
  const acompanhando = MUD.filter(x => x.idx === c.idx && diasDesde(x.data) < ESPERA).map(x => ({ ...x, faltam: ESPERA - diasDesde(x.data) }));
  const ord = { reverter: 0, remover: 1, acos: 2, apertar: 3, orcamento: 4, criar: 5, voltar: 6 };
  recs.sort((a, b) => ord[a.tipo] - ord[b.tipo] || b.peso - a.peso);
  const soma = (L, f) => r2(L.reduce((a, x) => a + (f(x) || 0), 0));
  const atv = Q.itens.filter(x => x.campanha && x.status === 'active');
  return {
    conta: c.nome, idx: c.idx, recs, observar: ok.filter(r => r.nota), manter: ok.filter(r => !r.nota).sort((a, b) => b.peso - a.peso).slice(0, 30), quarentena: quarentena.sort((a, b) => a.faltam - b.faltam), resultados, acompanhando, aprendizagem: Object.values(aprendendo).sort((a, b) => a.faltam - b.faltam),
    resumo: { custo15: soma(Q.itens, x => x.custo), vendas15: soma(Q.itens, x => x.vendasAds), lucro15: soma(Q.itens.filter(x => x.lucroAds != null), x => x.lucroAds),
      custo7: soma(S.itens, x => x.custo), vendas7: soma(S.itens, x => x.vendasAds), lucro7: soma(S.itens.filter(x => x.lucroAds != null), x => x.lucroAds),
      lucroTotal15: soma(Q.itens, x => x.lucroTotal), lucroTotal7: soma(S.itens, x => x.lucroTotal),
      pctAds15: pctAds(Q.itens), pctAds7: pctAds(S.itens), cauda: L60 ? L60.dias : null,
      anunciosAtivos: atv.length, campanhas: Q.campanhas.filter(k => k.status === 'active').length,
      desperdicio15: soma(recs.filter(r => r.tipo === 'remover'), r => r.q?.custo) },
  };
}

async function calcular(motivo) {
  if (rodando) return P; rodando = true;
  const out = { em: new Date().toISOString(), motivo, contas: [] };
  try {
    for (const c of CONTAS) {
      try { const f = motivo === 'manual', Q = await pronto(c.idx, 15, f), S = await pronto(c.idx, 7, f), L60 = await A.metricasPeriodo(c.idx, 60).catch(() => null);
        // anúncio fora do ADS: as métricas do ADS não trazem as vendas orgânicas dele (vinham zeradas) → conta pelos pedidos do ML
        try { const V = await A.vendasPorItem(c.idx, 15); for (const x of Q.itens) if (!(x.campanha && x.status === 'active') && V[x.id] > (x.organicas || 0)) { x.organicas = V[x.id]; x.organicasPedidos = true; } } catch (e) { console.warn('[ads-plano] vendas por pedido', c.nome, e.message); }
        out.contas.push(planoConta(c, Q, S, L60)); }
      catch (e) { out.contas.push({ conta: c.nome, idx: c.idx, erro: e.message, recs: [], manter: [] }); }
    }
    P = out; gravar(ARQ, P);
  } finally { rodando = false; }
  return P;
}

function textoTelegram(p) {
  const n = (L, t) => L.filter(r => r.tipo === t).length, brl = v => 'R$ ' + Math.round(v).toLocaleString('pt-BR');
  const linhas = ['📣 <b>ADS ML — o que fazer hoje</b>'];
  for (const c of p.contas) {
    if (c.erro) { linhas.push(`\n<b>${c.conta}</b>: erro (${c.erro})`); continue; }
    const R = c.resumo, L = c.recs;
    linhas.push(`\n<b>${c.conta}</b> · 7 dias: ADS ${brl(R.custo7)} → vendas ${brl(R.vendas7)} · lucro depois do ADS ${brl(R.lucro7)}`);
    linhas.push(`   lucro total dos anúncios (orgânico + ADS): ${brl(R.lucroTotal7)}` + (R.pctAds7 != null ? ` · o ADS ficou com ${R.pctAds7}% do lucro das vendas dele` : ''));
    const t = [['⛔ tirar do ADS', 'remover'], ['🎯 subir ROAS objetivo', 'acos'], ['📐 apertar ROAS (ADS leva +50% do lucro)', 'apertar'], ['💰 subir orçamento', 'orcamento'], ['➕ criar campanha', 'criar'], ['🔁 religar no ADS (teste)', 'voltar']].filter(([, k]) => n(L, k)).map(([r, k]) => `${r}: ${n(L, k)}`);
    linhas.push(t.length ? t.join(' · ') : '✅ nada a fazer');
    for (const r of L.filter(r => r.tipo === 'remover').slice(0, 3)) linhas.push(`   • ${(r.titulo || r.item || '').slice(0, 40)} — ${r.motivo}`);
    if (c.aprendizagem?.length) linhas.push(`   🎓 ${c.aprendizagem.length} campanha(s) em aprendizagem (criada ou alterada há menos de ${APRENDIZ} dias): não mexer`);
  }
  linhas.push('\nDetalhes e botões: painel → ADS → "O que fazer hoje"');
  return linhas.join('\n');
}

function rotas(app) {
  const admin = (req, res) => { if (require('./auth').ativo() && !req.usuario?.admin) { res.status(403).json({ erro: 'só admin' }); return false; } return true; };
  const J = require('express').json();
  app.get('/ml/ads-plano', async (req, res) => {
    if (req.query.recalcular && !rodando) calcular('manual').catch(() => {});
    res.json({ rodando, plano: P });
  });
  const tira = (idx, item) => { if (!P) return; for (const c of P.contas) if (c.idx === idx) c.recs = c.recs.filter(r => r.item !== item || r.tipo === 'orcamento'); gravar(ARQ, P); };
  const erroML = e => { const d = e.response?.data; return (e.response?.status ? e.response.status + ' ' : '') + (d?.message || d?.error || e.message) + (d?.cause ? ' · ' + JSON.stringify(d.cause).slice(0, 200) : ''); };
  app.post('/ml/ads-plano/:idx/campanha/:id', J, async (req, res) => {
    if (!admin(req, res)) return;
    const idx = +req.params.idx;
    try {
      const r = await A.alterarCampanha(idx, req.params.id, req.body || {});
      try {
        const id = req.params.id, cta = CONTAS.find(c => c.idx === idx), rec = P?.contas.find(c => c.idx === idx)?.recs.find(x => String(x.campanha?.id) === String(id));
        const snap = SNAP[idx + '|' + id] || {}, base = { idx, conta: cta?.nome, campanha: id, nome: rec?.campanha?.nome || rec?.titulo || id, itens: rec?.itens || (rec?.item ? [rec.item] : []), data: diaSP(), origem: 'painel', antes: snap.m7 ? { ...snap.m7, contaLT: SNAP['conta|' + idx]?.lt ?? null } : null };
        if (req.body?.budget != null) { registrarMudanca({ ...base, tipo: 'orcamento', de: snap.orcamento ?? rec?.campanha?.orcamento ?? null, para: +req.body.budget }); if (SNAP[idx + '|' + id]) SNAP[idx + '|' + id].orcamento = +req.body.budget; }
        if (req.body?.acos_target != null) { const para = Math.min(35, Math.round(1000 / req.body.acos_target) / 10); registrarMudanca({ ...base, tipo: 'roas', de: snap.roas ?? null, para }); if (SNAP[idx + '|' + id]) SNAP[idx + '|' + id].roas = para; }
        gravar(ARQ_SNAP, SNAP);
      } catch (e) {}
      if (P) for (const c of P.contas) if (c.idx === idx) c.recs = c.recs.filter(x => String(x.campanha?.id) !== String(req.params.id) || !['acos', 'apertar', 'orcamento'].includes(x.tipo));
      gravar(ARQ, P); res.json({ ok: true, resposta: r });
    } catch (e) { res.status(400).json({ erro: erroML(e) }); }
  });
  app.post('/ml/ads-plano/:idx/criar', J, async (req, res) => {
    if (!admin(req, res)) return;
    const idx = +req.params.idx, { item, budget, acos_target, nome } = req.body || {};
    if (!/^MLB\d+$/.test(item || '') || !(budget > 0) || !(acos_target > 0)) return res.status(400).json({ erro: 'parâmetros inválidos' });
    try {
      const r = await A.criarCampanha(idx, item, { nome: nome || item, budget, acos_target }); registrarVolta(idx, item);
      // outros anúncios da mesma sugestão (estavam na mesma campanha): entram na campanha nova
      const rec = P?.contas.find(c => c.idx === idx)?.recs.find(x => x.item === item && ['voltar', 'criar'].includes(x.tipo));
      const juntos = [], falhas = [];
      for (const outro of (rec?.itens || []).filter(x => x !== item && /^MLB\d+$/.test(x))) {
        try { await A.moverAnuncio(idx, outro, { campaign_id: Number(r.id), status: 'active' }); registrarVolta(idx, outro); juntos.push(outro); }
        catch (e) { falhas.push(outro + ': ' + erroML(e)); }
      }
      tira(idx, item); res.json({ ok: true, ...r, juntos, falhas });
    }
    catch (e) { res.status(400).json({ erro: erroML(e) }); }
  });
  app.post('/ml/ads-plano/:idx/remover', J, async (req, res) => {
    if (!admin(req, res)) return;
    const idx = +req.params.idx, item = String(req.body?.item || '');
    if (!/^MLB\d+$/.test(item)) return res.status(400).json({ erro: 'item inválido' });
    const rec = P?.contas.find(c => c.idx === idx)?.recs.find(r => r.item === item && r.tipo === 'remover');
    const marcar = () => { const L = SAIDAS[idx + '|' + item] ||= []; L.push({ data: diaSP(), tipo: 'saida', razao: razaoDe(rec?.motivo), motivo: rec?.motivo || 'tirado pelo painel', margem: rec?.margem ?? null, organicas: rec?.q?.organicas ?? null, acos: rec?.q?.acos ?? null, custo: rec?.q?.custo ?? null }); gravar(ARQ_SAIDAS, SAIDAS); };
    try { const r = await A.moverAnuncio(idx, item, { campaign_id: 0 }); marcar(); tira(idx, item); res.json({ ok: true, resposta: r }); }
    catch (e) {
      try { const r = await A.moverAnuncio(idx, item, { status: 'paused' }); marcar(); tira(idx, item); res.json({ ok: true, pausado: true, resposta: r }); }
      catch (e2) { res.status(400).json({ erro: erroML(e2) }); }
    }
  });
  // todo dia às 7h (Brasília): recalcula e manda o resumo — UMA vez por dia (Diego, 14/12: chegava duplicado).
  // Antes: o cálculo leva mais de 10 min; na checagem seguinte o plano ainda era o de ontem e calcular() (ocupado)
  // devolvia o plano antigo, que era enviado de novo. Agora o dia do envio é marcado (e gravado) antes de calcular.
  const ARQ_ENVIO = path.join(DATA, 'apuracao_cache', 'ads_plano_envio.json');
  setInterval(() => {
    const h = hojeSP(), hoje = h.toISOString().slice(0, 10);
    if (h.getUTCHours() !== 7 || rodando || ler(ARQ_ENVIO, {}).dia === hoje) return;
    gravar(ARQ_ENVIO, { dia: hoje, em: new Date().toISOString() });
    calcular('diario').then(p => { if (p?.motivo !== 'diario' || !p.em || Date.now() - Date.parse(p.em) > 3 * 3600e3) return; try { require('./telegram').sendTelegram(textoTelegram(p)); } catch (e) {} }).catch(() => {});
  }, 10 * 60e3).unref?.();
}
module.exports = { rotas, calcular };
