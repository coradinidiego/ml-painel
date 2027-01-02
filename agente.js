/**
 * Assistente do painel (Claude pela API da Anthropic) — consulta + ações de ATUALIZAÇÃO do painel (não altera sites nem ERP).
 *
 *  - Liga sozinho quando existe ANTHROPIC_API_KEY nas variáveis de ambiente (sem a chave, a aba não aparece).
 *  - O modelo recebe duas ferramentas de LEITURA sobre as rotas GET do próprio painel (lista fechada em ROTAS):
 *      estrutura(rota)  → formato do JSON (para descobrir os campos)
 *      consultar(rota…) → filtra/ordena/conta uma lista do JSON e devolve só os campos pedidos
 *    As chamadas vão para o próprio servidor com o cookie de quem perguntou → valem as permissões do usuário.
 *  - Nada aqui grava: só GET, só rotas da lista, só parâmetros da lista.
 *  - Teto de gasto por dia (AGENTE_TETO_DIA, em dólar; padrão 5) e registro em DATA_DIR/agente_log.json.
 *
 *  Variáveis: ANTHROPIC_API_KEY · AGENTE_MODELO (padrão claude-sonnet-5-6) · AGENTE_TETO_DIA
 *  Telegram: /consulta <pergunta> no chat dos alertas (telegram.js chama agente.telegram) — acesso de administrador.
 *  Resumo diário: 9h de Brasília no Telegram (fatos calculados aqui, Claude só redige). AGENTE_RESUMO=0 desliga; AGENTE_RESUMO_HORA muda a hora.
 *  Rotas: GET /agente/status · POST /agente/perguntar { mensagens:[{role,content}] } · GET /agente/ui.js · GET /agente/log
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const DATA = require('./dados');

const MODELO = process.env.AGENTE_MODELO || 'claude-sonnet-5-6';
const TETO_DIA = +process.env.AGENTE_TETO_DIA || 5;
const MAX_RODADAS = 10;
const ARQ_USO = path.join(DATA, 'agente_uso.json'), ARQ_LOG = path.join(DATA, 'agente_log.json');
// US$ por milhão de tokens: [entrada, saída, gravação de cache, leitura de cache]
const PRECO = { 'claude-sonnet-5-6': [2, 10, 2.5, 0.2], 'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.01], 'claude-opus-5-6': [4, 20, 5, 0.4] };
const ativo = () => !!process.env.ANTHROPIC_API_KEY;
const lerJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
const hoje = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);   // dia no horário de Brasília

// ─── Rotas do painel que o assistente pode LER ──────────────────────────────
const ROTAS = [
  [/^\/ml\/promos\/[012]$/, 'Promoções do Mercado Livre por anúncio (0 Zagodini, 1 Com Amor de Mãe, 2 Lufe). lista "itens": id, titulo, sku, precoAtual, semPromo (true = anúncio sem promoção; é o ÚNICO critério para "sem promoção" — não deduza pela lista opcoes, que pode estar incompleta), emPromo, atual{preco,custo,tarifa,frete,imposto,lucro,pct=margem %}, ativa{nome,tipo,fim}, catalogo{status winning|competing, ptw=preço para ganhar}, opcoes[]{tipo,nome,status candidate|started|pending,preco,faixa,meliPct,m{lucro,pct}}'],
  [/^\/precificacao\/dados$/, 'Precificação por canal. Parâmetro emp=0|1|2. lista "abas" (cada aba tem aba=nome do canal e linhas[]); para as linhas de um canal use lista "abas.linhas" com filtro aba — cada linha: sku, nome, custo, preco, promo, noSite'],
  [/^\/queima-full$/, 'Queima do estoque antigo do Full. lista "itens": idx, id, nome, sku, full (unidades antigas), limite, catalogo, situacao, pergunta, acabou, piso'],
  [/^\/ml\/ads-plano$/, 'Plano diário de ADS do Mercado Livre (falar sempre em ROAS). plano.contas[] por conta; use estrutura para ver os campos'],
  [/^\/full\/plano$/, 'Plano de envio ao Full (ruptura, sugestão de envio). plano.contas[]; use estrutura'],
  [/^\/resumo$/, 'Resumo geral das três empresas'],
  [/^\/inicio$/, 'Tela inicial: números do dia por empresa'],
  [/^\/inicio\/estoque$/, 'Estoque (valor/saldo) da tela inicial'],
  [/^\/dados\/[012]$/, 'Dados do Mercado Livre da conta: perdendo/ganhando catálogo, sem promoção, perguntas'],
  [/^\/dashboard\/[012]$/, 'Dashboard de vendas do Mercado Livre da conta'],
  [/^\/estoque\/[012]$/, 'Estoque ERP x Mercado Livre da conta'],
  [/^\/ml\/reserva\/[012]$/, 'Campanha do vendedor de reserva do mês (Mercado Livre)'],
  [/^\/tv\/dados$/, 'Painel da TV: pedidos a expedir por canal e empresa'],
  [/^\/shopee\/dados$/, 'Shopee: pedidos, produtos, sem promoção, avaliações'],
  [/^\/shopee\/relampago\/dados$/, 'Ofertas relâmpago automáticas da Shopee'],
  [/^\/amazon\/dados$/, 'Amazon: visão geral das lojas'],
  [/^\/amazon\/anuncios$/, 'Amazon: anúncios (parâmetro loja=zagodini|mae|lufe)'],
  [/^\/amazon\/problemas$/, 'Amazon: anúncios com erro/aviso (loja=zagodini|mae|lufe, sev=ERROR|WARNING)'],
  [/^\/amazon\/oferta$/, 'Amazon: um anúncio (loja=, sku=) com preço, status e problemas'],
  [/^\/debug\/custo\/[012]$/, 'Custo de um SKU no ERP (parâmetro sku=)'],
  [/^\/compras\/dados$/, 'Compras / sugestão de reposição'],
  [/^\/precificacao\/historico$/, 'Histórico de alterações da precificação (emp=)'],
  [/^\/apuracao-mkt\/resultado$/, 'Apuração Amazon/SHEIN/TikTok por pedido (emp=zagodini|mae|lufe, ini=AAAA-MM-DD, fim=, canal=Amazon|Shein|TikTok). Só administrador'],
  [/^\/apuracao-mkt\/participacao-tiktok$/, 'Participação TikTok por mês. Só administrador'],
  [/^\/apuracao-tiny\/resultado$/, 'Apuração da Lufe (Tiny) do período já carregado. Só administrador'],
];
const PARAMS_OK = new Set(['emp', 'loja', 'sev', 'sku', 'ini', 'fim', 'canal', 'mes']);

function validarRota(rota) {
  const u = new URL(String(rota || ''), 'http://x');
  if (!ROTAS.some(([re]) => re.test(u.pathname))) throw new Error('rota não liberada para o assistente: ' + u.pathname);
  for (const k of u.searchParams.keys()) if (!PARAMS_OK.has(k)) throw new Error('parâmetro não liberado: ' + k);
  return u.pathname + u.search;
}
// leitura no próprio servidor, com o cookie de quem perguntou (cache de 90 s por usuário+rota: as respostas são grandes)
const _cache = new Map();
async function ler(req, rota) {
  const r = validarRota(rota), ch = (req.usuario?.email || '-') + '|' + r, c = _cache.get(ch);
  if (c && Date.now() - c.em < 90e3) return c.dados;
  const resp = await axios.get('http://127.0.0.1:' + (process.env.PORT || 3000) + r, { headers: req.interno ? { 'x-painel-interno': require('./auth').INTERNO, accept: 'application/json' } : { cookie: req.headers.cookie || '', accept: 'application/json' }, timeout: 60e3, validateStatus: () => true, maxContentLength: 80e6, responseType: 'text', transformResponse: x => x });
  if (resp.status >= 400) throw new Error('o painel respondeu ' + resp.status + ' em ' + r + (resp.status === 403 ? ' (sem permissão para este usuário)' : ''));
  let dados; try { dados = JSON.parse(resp.data); } catch (e) { throw new Error('a rota ' + r + ' não devolve dados (JSON)'); }
  _cache.set(ch, { em: Date.now(), dados });
  if (_cache.size > 40) _cache.delete(_cache.keys().next().value);
  return dados;
}

// ─── Consulta genérica sobre o JSON ─────────────────────────────────────────
// caminho com pontos; ao passar por uma lista, espalha (flatMap) e guarda os campos simples do pai com prefixo "_pai."
function pegar(o, caminho) {
  let v = o;
  for (const k of String(caminho || '').split('.').filter(Boolean)) { if (v == null) return undefined; v = Array.isArray(v) && !/^\d+$/.test(k) ? v.map(x => x?.[k]) : v[k]; }
  return v;
}
function lista(dados, caminho) {
  let cur = [dados];
  for (const k of String(caminho || '').split('.').filter(Boolean)) {
    const prox = [];
    for (const o of cur) {
      const v = o?.[k]; if (v == null) continue;
      if (Array.isArray(v)) for (const x of v) { if (x && typeof x === 'object' && !Array.isArray(x)) { const pai = {}; for (const [a, b] of Object.entries(o)) if (b === null || typeof b !== 'object') pai[a] = b; prox.push(Object.assign(Object.create({ _pai: pai }), x)); } else prox.push(x); }
      else prox.push(v);
    }
    cur = prox;
  }
  if (cur.length === 1 && Array.isArray(cur[0])) cur = cur[0];
  return cur;
}
const valor = (x, campo) => campo.startsWith('_pai.') ? Object.getPrototypeOf(x)?._pai?.[campo.slice(5)] : pegar(x, campo);
const num = v => typeof v === 'number' ? v : (v != null && v !== '' && isFinite(+v) ? +v : NaN);
const semAcento = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function passa(x, f) {
  const v = valor(x, String(f.campo || '')), alvo = f.valor;
  switch (f.op) {
    case '=': return typeof alvo === 'number' ? num(v) === alvo : semAcento(v) === semAcento(alvo);
    case '!=': return typeof alvo === 'number' ? num(v) !== alvo : semAcento(v) !== semAcento(alvo);
    case '<': return num(v) < num(alvo); case '<=': return num(v) <= num(alvo);
    case '>': return num(v) > num(alvo); case '>=': return num(v) >= num(alvo);
    case 'contem': return (Array.isArray(v) ? v.map(semAcento).join(' | ') : semAcento(typeof v === 'object' && v ? JSON.stringify(v) : v)).includes(semAcento(alvo));
    case 'existe': return v != null && v !== '' && v !== false && !(Array.isArray(v) && !v.length);
    case 'vazio': return v == null || v === '' || v === false || (Array.isArray(v) && !v.length);
    default: throw new Error('operador desconhecido: ' + f.op);
  }
}
const corta = (v, n = 160) => typeof v === 'string' && v.length > n ? v.slice(0, n) + '…' : v;
function enxuga(v, prof = 2) {
  if (v === null || typeof v !== 'object') return corta(v);
  if (Array.isArray(v)) return prof <= 0 ? '[' + v.length + ' itens]' : v.slice(0, 8).map(x => enxuga(x, prof - 1)).concat(v.length > 8 ? ['… +' + (v.length - 8)] : []);
  if (prof <= 0) return '{…}';
  const o = {}; for (const [k, b] of Object.entries(v)) if (!/^(thumb|link|foto|imagem|img)$/i.test(k)) o[k] = enxuga(b, prof - 1); return o;
}
function forma(v, prof) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'lista[' + v.length + ']' + (v.length && prof > 0 ? ' de ' + forma(v.find(x => x != null), prof - 1) : '');
  if (typeof v === 'object') { const ks = Object.keys(v); return prof <= 0 ? '{' + ks.length + ' campos}' : '{' + ks.slice(0, 45).map(k => k + ': ' + forma(v[k], prof - 1)).join(', ') + (ks.length > 45 ? ', …' : '') + '}'; }
  return typeof v === 'string' ? 'texto' : typeof v === 'number' ? 'número' : typeof v;
}

// ─── Ações de ATUALIZAÇÃO (lista fechada): só mandam o painel reler os dados nos sites/ERP. Não mudam preço, promoção,
// estoque nem cadastro em lugar nenhum — é o mesmo que clicar nos botões "Atualizar" das abas.
const TRES = p => [0, 1, 2].map(i => p.replace('{i}', i)), LOJAS3 = p => ['zagodini', 'mae', 'lufe'].map(l => p.replace('{l}', l));
const ATUALIZAR = {
  mercado_livre: { desc: 'anúncios, catálogo e perguntas do Mercado Livre (3 contas)', chamadas: TRES('GET /recarregar/{i}') },
  promocoes: { desc: 'promoções e margens do Mercado Livre (3 contas; leva alguns minutos)', chamadas: TRES('POST /ml/promos/{i}/recarregar') },
  vendas: { desc: 'dashboard de vendas do Mercado Livre (3 contas)', chamadas: TRES('POST /dashboard/{i}/atualizar') },
  shopee: { desc: 'Shopee (3 lojas)', chamadas: LOJAS3('GET /shopee/recarregar?loja={l}') },
  amazon: { desc: 'anúncios da Amazon (3 lojas)', chamadas: LOJAS3('POST /amazon/anuncios/atualizar?loja={l}') },
  ads: { desc: 'plano de ADS do Mercado Livre', chamadas: ['GET /ml/ads-plano?recalcular=1'] },
  full: { desc: 'plano de envio ao Full', chamadas: ['POST /full/plano/rodar'] },
  estoque: { desc: 'comparação de estoque ERP x sites', chamadas: ['POST /inicio/estoque/atualizar'] },
  notas: { desc: 'NF-e para cancelar, rejeitadas e notas de Shopee/SHEIN', chamadas: ['POST /nfcancelar/atualizar', 'POST /nfe-rejeitadas/atualizar', 'POST /nfe-shein/atualizar', 'POST /nfe-shopee/atualizar'] },
  posvenda: { desc: 'pós-venda (reclamações e devoluções)', chamadas: ['POST /posvenda/atualizar'] },
  queima_full: { desc: 'rodar agora a rotina da queima do Full (a mesma que roda sozinha a cada 30 min, com as regras já definidas)', chamadas: ['POST /queima-full/rodar'] },
};
const _ultAtual = {};   // parte -> quando foi disparada (evita disparar a mesma atualização várias vezes seguidas)
async function atualizarPainel(req, partes) {
  let L = [].concat(partes || []).map(x => String(x).toLowerCase());
  if (!L.length || L.includes('tudo')) L = Object.keys(ATUALIZAR).filter(k => k !== 'queima_full');
  const cab = req.interno ? { 'x-painel-interno': require('./auth').INTERNO } : { cookie: req.headers.cookie || '' }, out = [];
  for (const k of L) {
    const A = ATUALIZAR[k]; if (!A) { out.push({ parte: k, erro: 'parte desconhecida; use: tudo, ' + Object.keys(ATUALIZAR).join(', ') }); continue; }
    if (_ultAtual[k] && Date.now() - _ultAtual[k] < 3 * 60e3) { out.push({ parte: k, situacao: 'já disparada há menos de 3 minutos — ainda carregando' }); continue; }
    const falhas = [];
    for (const c of A.chamadas) {
      const [m, rota] = c.split(' ');
      try { const r = await axios({ method: m, url: 'http://127.0.0.1:' + (process.env.PORT || 3000) + rota, headers: { ...cab, accept: 'application/json' }, timeout: 30e3, validateStatus: () => true });
        if (r.status >= 400) falhas.push(rota + ' → ' + r.status + (r.status === 403 ? ' (só administrador)' : '')); }
      catch (e) { falhas.push(rota + ' → ' + e.message); }
    }
    if (falhas.length < A.chamadas.length) _ultAtual[k] = Date.now();
    out.push({ parte: k, oQue: A.desc, situacao: !falhas.length ? 'atualização disparada' : falhas.length < A.chamadas.length ? 'disparada em parte' : 'não disparou', falhas: falhas.length ? falhas : undefined });
  }
  _cache.clear();
  return JSON.stringify({ resultado: out, observacao: 'As atualizações rodam em segundo plano no servidor e levam de 1 a 10 minutos; os dados novos aparecem no painel e nas próximas consultas quando terminarem.' });
}

async function ferramenta(req, nome, a) {
  if (nome === 'atualizar_painel') return atualizarPainel(req, a.partes);
  if (nome === 'estrutura') {
    const d = await ler(req, a.rota), alvo = a.caminho ? lista(d, a.caminho) : d;
    const ex = Array.isArray(alvo) ? alvo.find(x => x != null) : alvo;
    return JSON.stringify({ formato: forma(alvo, 3), exemplo: enxuga(ex, 3) }).slice(0, 7000);
  }
  if (nome === 'consultar') {
    const d = await ler(req, a.rota);
    let L = lista(d, a.lista || '');
    if (!Array.isArray(L)) L = [L];
    const total = L.length;
    for (const f of a.filtros || []) L = L.filter(x => { try { return passa(x, f); } catch (e) { if (/operador/.test(e.message)) throw e; return false; } });
    const out = { total_na_lista: total, encontrados: L.length };
    if (a.contar_por) { const c = {}; for (const x of L) { const k = String(valor(x, a.contar_por) ?? '(vazio)'); c[k] = (c[k] || 0) + 1; } out.contagem = Object.fromEntries(Object.entries(c).sort((x, y) => y[1] - x[1]).slice(0, 60)); }
    if (a.somar) { out.soma = {}; for (const c of [].concat(a.somar)) out.soma[c] = Math.round(L.reduce((s, x) => s + (num(valor(x, c)) || 0), 0) * 100) / 100; }
    if (a.ordenar) { const sg = a.decrescente ? -1 : 1; L = [...L].sort((x, y) => { const p = valor(x, a.ordenar), q = valor(y, a.ordenar), np = num(p), nq = num(q); return sg * (!isNaN(np) && !isNaN(nq) ? np - nq : String(p ?? '').localeCompare(String(q ?? ''))); }); }
    const lim = Math.max(0, Math.min(+a.limite || 25, 100));
    if (!a.so_contar) {
      out.itens = L.slice(0, lim).map(x => { if (!a.campos?.length) return enxuga(x, 1); const o = {}; for (const c of a.campos) o[c] = enxuga(valor(x, c), 1); return o; });
      if (L.length > lim) out.aviso = 'mostrando ' + lim + ' de ' + L.length + ' — refine o filtro ou aumente o limite (máx. 100)';
    }
    let s = JSON.stringify(out);
    if (s.length > 14000) s = s.slice(0, 14000) + '… [cortado: peça menos campos ou menos itens]';
    return s;
  }
  throw new Error('ferramenta desconhecida: ' + nome);
}

const FERRAMENTAS = [
  { name: 'atualizar_painel', description: 'Manda o painel reler os dados nos marketplaces e no ERP (o mesmo que os botões "Atualizar"). Não altera preço, promoção, estoque nem cadastro. Use quando o usuário pedir para atualizar/recarregar o painel ou uma parte dele. Partes: tudo, ' + Object.entries(ATUALIZAR).map(([k, v]) => k + ' (' + v.desc + ')').join('; ') + '. "tudo" não inclui queima_full.',
    input_schema: { type: 'object', properties: { partes: { type: 'array', items: { type: 'string', enum: ['tudo', ...Object.keys(ATUALIZAR)] } } }, required: ['partes'] } },
  { name: 'estrutura', description: 'Mostra o formato (campos e tipos) e um exemplo do JSON de uma rota de leitura do painel. Use antes de consultar uma rota cujos campos você ainda não conhece. "caminho" opcional aponta para uma lista interna (ex.: "plano.contas").',
    input_schema: { type: 'object', properties: { rota: { type: 'string', description: 'Rota do painel com parâmetros, ex.: /ml/promos/1 ou /precificacao/dados?emp=2' }, caminho: { type: 'string' } }, required: ['rota'] } },
  { name: 'consultar', description: 'Lê uma lista do JSON de uma rota do painel e devolve só o que interessa: filtra, ordena, conta, soma e escolhe campos. Caminhos usam ponto (ex.: "atual.pct"). Ao descer por listas aninhadas em "lista" (ex.: "abas.linhas"), os campos simples do nível de cima ficam disponíveis como "_pai.campo". Filtro "contem" ignora acentos e maiúsculas. Sempre peça só os campos necessários e um limite pequeno.',
    input_schema: { type: 'object', properties: {
      rota: { type: 'string' }, lista: { type: 'string', description: 'Caminho até a lista, ex.: "itens", "abas.linhas", "plano.contas"' },
      campos: { type: 'array', items: { type: 'string' } },
      filtros: { type: 'array', items: { type: 'object', properties: { campo: { type: 'string' }, op: { type: 'string', enum: ['=', '!=', '<', '<=', '>', '>=', 'contem', 'existe', 'vazio'] }, valor: {} }, required: ['campo', 'op'] } },
      ordenar: { type: 'string' }, decrescente: { type: 'boolean' }, limite: { type: 'integer' },
      contar_por: { type: 'string', description: 'Campo para agrupar e contar' }, somar: { type: 'array', items: { type: 'string' } }, so_contar: { type: 'boolean', description: 'true = devolve só totais/contagem/soma, sem itens' },
    }, required: ['rota', 'lista'] }, cache_control: { type: 'ephemeral' } },
];

const REGRAS = `Você é o Assistente do painel de marketplaces do Diego. Responde em português do Brasil, curto e direto, com números em R$ e tabelas pequenas quando ajudar.

EMPRESAS E CONTAS
- 0 = Zagodini (ERP Bling, imposto 11%) · 1 = Com Amor de Mãe (ERP Bling, imposto 8%) · 2 = Lufe (ERP Tiny, imposto 5%). Todas do Simples Nacional.
- Canais: Mercado Livre, Shopee, Amazon, SHEIN, TikTok Shop. Nas rotas da Amazon/Shopee/SHEIN a loja é zagodini, mae ou lufe.

O QUE VOCÊ PODE FAZER
- CONSULTAR os dados do painel pelas ferramentas "estrutura" e "consultar".
- ATUALIZAR o painel pela ferramenta "atualizar_painel" quando pedirem ("atualiza o painel", "recarrega as promoções", "roda a queima"): dispare, diga em uma lista curta o que foi disparado e que leva alguns minutos. Não consulte os dados logo em seguida esperando vê-los novos.
- Você NÃO altera preço, promoção, estoque, ADS nem cadastro em nenhum site ou ERP. Se pedirem uma alteração dessas, diga que ainda não faz isso, mostre o que encontrou e o que seria feito, e oriente a fazer na aba correspondente do painel ou pedir na conversa com o Claude.
- Nunca invente número: tudo vem das ferramentas. Se a rota não trouxer o dado, diga que não encontrou. Se a ferramenta devolver erro de permissão, diga que o usuário não tem acesso a essa parte.
- Os dados são um retrato do último carregamento do painel (cada rota tem a sua data); cite a data quando for relevante.
- Para perguntas sobre "todas as empresas", consulte as três contas.

REGRAS DA EMPRESA (use para avaliar e alertar)
- ADS do Mercado Livre: falar sempre em ROAS, nunca em ACOS. Campanha criada ou alterada há menos de 7 dias está em aprendizagem: não julgar nem sugerir ajuste.
- Margem = lucro ÷ preço de venda, sem contar o Flex (o Flex é um ganho extra).
- Mercado Livre e Shopee: preço cheio com 40% de margem; campanhas com margem final de 15% a 20%; campanha do vendedor de reserva com 20%. Nenhum anúncio fica sem promoção. Desconto próprio (PRICE_DISCOUNT) e campanha do vendedor (ex.: "Dezembro Janeiro") são a mesma coisa: anúncio com desconto próprio ativo já está coberto, não é pendência.
- Shopee da Com Amor de Mãe: margem na promoção de no mínimo 10% (exceto itens em queima proposital).
- Amazon: preço direto no preço final, meta de 15% de margem. SHEIN: 20% de margem; campanhas de marketing só com mais de 15% de margem final.
- Preço cheio dos anúncios só o Diego altera; para baixar preço usa-se promoção.
- Full com anúncio de catálogo: precisa ganhar o catálogo sem prejuízo (margem baixa é aceitável); se só ganhar com prejuízo, o Diego decide.
- Custo de kit = soma da composição no ERP.

ROTAS DE LEITURA DISPONÍVEIS
` + ROTAS.map(([re, d]) => '- ' + re.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/').replace('[012]', '{0|1|2}') + ' — ' + d).join('\n');

// ─── Gasto ──────────────────────────────────────────────────────────────────
function custo(u) { const p = PRECO[MODELO] || PRECO['claude-sonnet-5-6']; return ((u.input_tokens || 0) * p[0] + (u.output_tokens || 0) * p[1] + (u.cache_creation_input_tokens || 0) * p[2] + (u.cache_read_input_tokens || 0) * p[3]) / 1e6; }
function somarUso(usd, tok) { const U = lerJ(ARQ_USO, {}), d = hoje(); U[d] = U[d] || { usd: 0, perguntas: 0, tokens: 0 }; U[d].usd = Math.round((U[d].usd + usd) * 1e5) / 1e5; U[d].perguntas++; U[d].tokens += tok; const ks = Object.keys(U).sort(); while (ks.length > 120) delete U[ks.shift()]; try { fs.writeFileSync(ARQ_USO, JSON.stringify(U)); } catch (e) {} return U[d]; }
const gastoHoje = () => lerJ(ARQ_USO, {})[hoje()]?.usd || 0;

async function perguntar(req, mensagens, extra) {
  if (!ativo()) throw new Error('assistente desligado (falta a chave de API no servidor)');
  if (gastoHoje() >= TETO_DIA) throw new Error('o teto de gasto de hoje do assistente (US$ ' + TETO_DIA.toFixed(2) + ') foi atingido — volta amanhã ou aumente AGENTE_TETO_DIA');
  const msgs = (mensagens || []).filter(m => ['user', 'assistant'].includes(m?.role) && typeof m.content === 'string' && m.content.trim()).slice(-12).map(m => ({ role: m.role, content: m.content.slice(0, 6000) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw new Error('envie uma pergunta');
  while (msgs[0].role !== 'user') msgs.shift();
  const system = [{ type: 'text', text: REGRAS, cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Hoje é ' + hoje() + ' (horário de Brasília). Usuário: ' + (req.usuario?.nome || req.usuario?.email || 'local') + '.' + (extra ? '\n' + extra : '') }];
  const uso = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, passos = [];
  let texto = '';
  for (let r = 0; r < MAX_RODADAS; r++) {
    const resp = await axios.post('https://api.anthropic.com/v1/messages', { model: MODELO, max_tokens: 6000, system, tools: FERRAMENTAS, messages: msgs },
      { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, timeout: 120e3, validateStatus: () => true });
    if (resp.status >= 400) throw new Error('a API do Claude respondeu ' + resp.status + ': ' + (resp.data?.error?.message || JSON.stringify(resp.data).slice(0, 200)));
    for (const k of Object.keys(uso)) uso[k] += resp.data.usage?.[k] || 0;
    const blocos = resp.data.content || [];
    texto = blocos.filter(b => b.type === 'text').map(b => b.text).join('\n').trim() || texto;
    const usos = blocos.filter(b => b.type === 'tool_use');
    if (resp.data.stop_reason !== 'tool_use' || !usos.length) break;
    msgs.push({ role: 'assistant', content: blocos });
    const res = [];
    for (const u of usos) {
      let out, erro = false;
      try { out = await ferramenta(req, u.name, u.input || {}); } catch (e) { out = 'ERRO: ' + e.message; erro = true; }
      passos.push({ f: u.name, rota: u.input?.rota, lista: u.input?.lista, erro: erro ? out : undefined });
      res.push({ type: 'tool_result', tool_use_id: u.id, content: out, is_error: erro || undefined });
    }
    if (r === MAX_RODADAS - 2) res.push({ type: 'text', text: 'Limite de consultas atingido: responda agora com o que já tem.' });
    msgs.push({ role: 'user', content: res });
  }
  const usd = custo(uso), dia = somarUso(usd, uso.input_tokens + uso.output_tokens + uso.cache_read_input_tokens + uso.cache_creation_input_tokens);
  try { const L = lerJ(ARQ_LOG, []); L.push({ em: new Date().toISOString(), usuario: req.usuario?.email || 'local', pergunta: String(mensagens[mensagens.length - 1]?.content || '').slice(0, 500), consultas: passos, usd: Math.round(usd * 1e4) / 1e4 }); fs.writeFileSync(ARQ_LOG, JSON.stringify(L.slice(-500))); } catch (e) {}
  return { resposta: texto || 'Não consegui montar uma resposta — tente reformular a pergunta.', consultas: passos.length, usd: Math.round(usd * 1e4) / 1e4, hoje: dia };
}

// ─── Tela: botão flutuante + gaveta de conversa (entra em qualquer aba do painel) ──
const UI = String.raw`(function(){
fetch('/agente/status').then(function(r){return r.json()}).then(function(s){ if(!s.ativo) return; montar(s); }).catch(function(){});
var H=[], ocupado=false;
function esc(t){return String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function md(t){ // markdown mínimo: tabelas, negrito, código, listas
  var L=esc(t).split('\n'), o=[], i=0;
  while(i<L.length){
    if(/^\s*\|.*\|\s*$/.test(L[i])&&i+1<L.length&&/^\s*\|[\s:|-]+\|\s*$/.test(L[i+1])){
      var cel=function(x){return x.trim().replace(/^\||\|$/g,'').split('|').map(function(c){return c.trim()});};
      var h=cel(L[i]); i+=2; var rows=[]; while(i<L.length&&/^\s*\|.*\|\s*$/.test(L[i])){rows.push(cel(L[i]));i++;}
      o.push('<div style="overflow-x:auto"><table style="border-collapse:collapse;font-size:12px;margin:6px 0"><tr>'+h.map(function(c){return '<th style="border:1px solid #cfd8dc;padding:3px 6px;background:#eceff1;text-align:left">'+c+'</th>'}).join('')+'</tr>'+rows.map(function(r){return '<tr>'+r.map(function(c){return '<td style="border:1px solid #cfd8dc;padding:3px 6px">'+c+'</td>'}).join('')+'</tr>'}).join('')+'</table></div>');
      continue;
    }
    var x=L[i]; if(/^\s*[-*] /.test(x)) x='• '+x.replace(/^\s*[-*] /,''); x=x.replace(/^#{1,4} (.*)$/,'<b>$1</b>');
    o.push(x); i++;
  }
  return o.join('<br>').replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>').replace(/(<\/div>)<br>/g,'$1');
}
function montar(s){
  var b=document.createElement('button'); b.id='ag-btn'; b.textContent='🤖 Assistente';
  b.style.cssText='position:fixed;right:18px;bottom:18px;z-index:9998;background:#1b2d45;color:#ffd60a;border:0;border-radius:22px;padding:10px 16px;font:600 13px -apple-system,sans-serif;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.3)';
  var g=document.createElement('div'); g.id='ag-gaveta';
  g.style.cssText='position:fixed;right:18px;bottom:18px;z-index:9999;width:min(480px,calc(100vw - 36px));height:min(640px,calc(100vh - 36px));background:#fff;border-radius:12px;box-shadow:0 6px 28px rgba(0,0,0,.35);display:none;flex-direction:column;font:13px -apple-system,sans-serif;color:#263238;overflow:hidden';
  g.innerHTML='<div style="background:#1b2d45;color:#fff;padding:10px 14px;display:flex;align-items:center;gap:8px"><b style="flex:1">🤖 Assistente <span style="font-weight:400;color:#b0bec5;font-size:11px">consulta e atualização</span></b><a id="ag-novo" style="color:#ffd60a;cursor:pointer;font-size:12px">nova conversa</a><a id="ag-x" style="color:#fff;cursor:pointer;font-size:18px;line-height:1">×</a></div>'+
    '<div id="ag-msgs" style="flex:1;overflow-y:auto;padding:12px;background:#f5f7f9"></div>'+
    '<div id="ag-rod" style="padding:2px 12px;font-size:10.5px;color:#90a4ae;background:#f5f7f9"></div>'+
    '<div style="display:flex;gap:6px;padding:10px;border-top:1px solid #e0e0e0"><textarea id="ag-in" rows="2" placeholder="Pergunte sobre promoções, margens, Full, ADS, precificação…" style="flex:1;resize:none;border:1px solid #cfd8dc;border-radius:8px;padding:7px;font:13px -apple-system,sans-serif"></textarea><button id="ag-env" style="background:#1b2d45;color:#fff;border:0;border-radius:8px;padding:0 14px;cursor:pointer;font-weight:600">Enviar</button></div>';
  document.body.appendChild(b); document.body.appendChild(g);
  var M=g.querySelector('#ag-msgs'), I=g.querySelector('#ag-in'), R=g.querySelector('#ag-rod');
  function bolha(quem,html){ var d=document.createElement('div'); d.style.cssText='margin:0 0 10px;display:flex;'+(quem==='user'?'justify-content:flex-end':''); d.innerHTML='<div style="max-width:92%;padding:8px 11px;border-radius:10px;line-height:1.45;'+(quem==='user'?'background:#1b2d45;color:#fff':'background:#fff;border:1px solid #e0e0e0')+'">'+html+'</div>'; M.appendChild(d); M.scrollTop=M.scrollHeight; return d; }
  function inicio(){ M.innerHTML=''; H=[]; bolha('assistant','Olá! Consulto os dados do painel e mando atualizar quando você pedir. Exemplos:<br>• Quais anúncios da Com Amor de Mãe estão com margem abaixo de 15% no Mercado Livre?<br>• Como está a queima do Full?<br>• Quantos anúncios sem promoção em cada conta?<br>• Qual o preço e o custo do SKU 1288 na Amazon?<br>• Atualiza todo o painel.'); }
  inicio();
  b.onclick=function(){ g.style.display='flex'; b.style.display='none'; I.focus(); };
  g.querySelector('#ag-x').onclick=function(){ g.style.display='none'; b.style.display=''; };
  g.querySelector('#ag-novo').onclick=function(){ if(!ocupado) inicio(); };
  function enviar(){
    var t=I.value.trim(); if(!t||ocupado) return; ocupado=true; I.value='';
    bolha('user',esc(t).replace(/\n/g,'<br>')); H.push({role:'user',content:t});
    var esp=bolha('assistant','<span style="color:#90a4ae">consultando o painel…</span>');
    fetch('/agente/perguntar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mensagens:H})}).then(function(r){return r.json()}).then(function(j){
      esp.remove();
      if(j.erro){ bolha('assistant','<span style="color:#c62828">'+esc(j.erro)+'</span>'); H.pop(); }
      else { bolha('assistant',md(j.resposta)); H.push({role:'assistant',content:j.resposta}); R.textContent=j.consultas+' consulta(s) · US$ '+j.usd.toFixed(3)+' nesta pergunta · US$ '+(j.hoje&&j.hoje.usd||0).toFixed(2)+' hoje'; }
    }).catch(function(e){ esp.remove(); bolha('assistant','<span style="color:#c62828">Falha de comunicação: '+esc(e.message)+'</span>'); H.pop(); }).then(function(){ ocupado=false; I.focus(); });
  }
  g.querySelector('#ag-env').onclick=enviar;
  I.addEventListener('keydown',function(e){ if(e.key==='Enter'&&!e.shiftKey){ e.preventDefault(); enviar(); } });
}
})();`;

// ─── Telegram: /consulta <pergunta> no chat dos alertas (acesso total; não depende de computador ligado) ──
// guarda a conversa de cada chat por 30 min; "/consulta nova" recomeça
const _tg = new Map();
const FORMATO_TG = 'A resposta vai para o Telegram: NÃO use tabelas nem títulos com #. Use frases curtas e listas com "- "; negrito só com **texto**. No máximo ~2.500 caracteres.';
function htmlTg(t) { return String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/^#{1,4} (.*)$/gm, '<b>$1</b>').replace(/^\s*[-*] /gm, '• '); }
async function telegram(chatId, texto, enviar) {
  const t = String(texto || '').trim();
  if (!ativo()) return enviar('🤖 Assistente desligado (falta a chave de API no servidor).');
  if (!t) return enviar('🤖 Mande a pergunta junto: <code>/consulta quais anúncios da Lufe estão abaixo de 15% de margem?</code>\n<code>/consulta nova</code> recomeça a conversa.');
  if (/^nova$/i.test(t)) { _tg.delete(String(chatId)); return enviar('🤖 Conversa reiniciada.'); }
  let c = _tg.get(String(chatId)); if (!c || Date.now() - c.em > 30 * 60e3) c = { h: [] };
  if (c.ocupado) return enviar('🤖 Ainda estou respondendo a pergunta anterior — aguarde um instante.');
  c.ocupado = true; c.em = Date.now(); _tg.set(String(chatId), c);
  c.h.push({ role: 'user', content: t });
  try {
    await enviar('🤖 <i>consultando o painel…</i>');
    const r = await perguntar({ interno: true, headers: {}, usuario: { email: 'telegram:' + chatId, nome: 'Telegram', admin: true } }, c.h, FORMATO_TG);
    c.h.push({ role: 'assistant', content: r.resposta }); c.h = c.h.slice(-10);
    const corpo = htmlTg(r.resposta), rod = '\n\n<i>' + r.consultas + ' consulta(s) · US$ ' + r.usd.toFixed(3) + ' · US$ ' + (r.hoje?.usd || 0).toFixed(2) + ' hoje</i>';
    const partes = []; let resto = corpo;
    while (resto.length > 3800) { let k = resto.lastIndexOf('\n', 3800); if (k < 1500) k = 3800; partes.push(resto.slice(0, k)); resto = resto.slice(k); }
    partes.push(resto + rod);
    for (const p of partes) await enviar('🤖 ' + p);
  } catch (e) { c.h.pop(); await enviar('🤖 ❌ ' + String(e.message).replace(/[&<>]/g, '')); }
  finally { c.ocupado = false; c.em = Date.now(); }
}

// ─── Resumo diário automático (Telegram, 9h de Brasília) ────────────────────
// Os FATOS são calculados aqui, com critério fixo; o Claude só redige e prioriza (não decide o que é problema).
const ARQ_RES = path.join(DATA, 'agente_resumo.json');
const HORA_RESUMO = +process.env.AGENTE_RESUMO_HORA || 9;
const INT = { interno: true, headers: {}, usuario: { email: 'resumo-diario', nome: 'Resumo diário', admin: true } };
const r2 = n => Math.round((+n || 0) * 100) / 100;
const tenta = async (f, d = null) => { try { return await f(); } catch (e) { return d ?? { erro: e.message }; } };
async function fatos() {
  const F = { data: hoje(), contas: [] }, NOMES = ['Zagodini', 'Com Amor de Mãe', 'Lufe'], LOJA = ['zagodini', 'mae', 'lufe'];
  const q = await tenta(() => ler(INT, '/queima-full'), {}), emQueima = new Set((q.itens || []).filter(x => !x.acabou).map(x => x.id));
  F.queimaFull = q.itens ? { emQueima: (q.itens || []).filter(x => !x.acabou).length, unidadesAntigas: (q.itens || []).filter(x => !x.acabou).reduce((s, x) => s + (+x.full || 0), 0),
    aguardandoOk: (q.itens || []).filter(x => x.pergunta && !x.acabou).map(x => ({ conta: NOMES[x.idx], nome: x.nome, unidades: x.full, situacao: corta(x.situacao, 140) })) } : q;
  const full = await tenta(() => ler(INT, '/full/plano'), {}), ads = await tenta(() => ler(INT, '/ml/ads-plano'), {});
  const amzAntes = lerJ(path.join(DATA, 'agente_amz.json'), null), amzAgora = {};
  for (const idx of [0, 1, 2]) {
    const C = { conta: NOMES[idx] };
    // Mercado Livre: margem e promoções
    C.mercadoLivre = await tenta(async () => {
      const p = await ler(INT, '/ml/promos/' + idx), its = p.itens || [];
      if (p.status !== 'pronto' || !its.length) return { aviso: 'lista de promoções ainda carregando' };
      const linha = x => ({ sku: x.sku, titulo: corta(x.titulo, 50), preco: x.precoAtual, margemPct: x.atual?.pct, lucro: x.atual?.lucro, promocao: x.ativa?.nome || null });
      const comCusto = its.filter(x => x.atual?.custo > 0 && !emQueima.has(x.id));
      const neg = comCusto.filter(x => x.atual.lucro < 0).sort((a, b) => a.atual.lucro - b.atual.lucro);
      const baixa = comCusto.filter(x => x.atual.lucro >= 0 && x.atual.pct < 15).sort((a, b) => a.atual.pct - b.atual.pct);
      const lim = Date.now() + 3 * 86400e3, vence = its.filter(x => x.saida?.fim && !x.saida.depoisCom && new Date(x.saida.fim).getTime() < lim);
      const sem = its.filter(x => x.semPromo);
      return { dadosDe: p.em, anuncios: its.length, semPromocao: { total: sem.length, exemplos: sem.slice(0, 8).map(linha) },
        comPrejuizo: { total: neg.length, piores: neg.slice(0, 6).map(linha) }, margemAbaixoDe15: { total: baixa.length, menores: baixa.slice(0, 6).map(linha) },
        promocaoVenceEm3DiasSemOutraDepois: { total: vence.length, exemplos: vence.slice(0, 6).map(x => ({ ...linha(x), fim: String(x.saida.fim).slice(0, 10), precoDepois: x.saida.precoDepois })) } };
    });
    // Full: ruptura (cobertura < 7 dias, com estoque no depósito para enviar)
    C.full = await tenta(async () => {
      const c = (full.plano?.contas || []).find(y => y.idx === idx); if (!c) return { aviso: 'sem plano do Full para esta conta' };
      const dias = Math.max(1, Math.round((new Date(c.periodo.fim) - new Date(c.periodo.ini)) / 86400e3) || 30);
      const rup = (c.reposicao || []).filter(x => x.q > 0 && x.geral > 0).map(x => ({ sku: x.sku, nome: corta(x.nome, 45), noFull: (+x.full || 0) + (+x.transf || 0), vendasPeriodo: x.q, estoqueGeral: x.geral, coberturaDias: Math.round(((+x.full || 0) + (+x.transf || 0)) / (x.q / dias)) })).filter(x => x.coberturaDias < 7).sort((a, b) => b.vendasPeriodo - a.vendasPeriodo);
      return { periodoDias: dias, coberturaMenorQue7Dias: { total: rup.length, zerados: rup.filter(x => !x.noFull).length, maisVendidos: rup.slice(0, 8) } };
    });
    // ADS (sempre em ROAS)
    C.ads = await tenta(async () => {
      const c = (ads.plano?.contas || []).find(y => y.idx === idx); if (!c) return { aviso: 'sem plano de ADS para esta conta' };
      const r = c.resumo || {}, tipos = {}; for (const x of c.recs || []) tipos[x.tipo] = (tipos[x.tipo] || 0) + 1;
      return { planoDe: ads.plano.em, ultimos7dias: { gasto: r2(r.custo7), vendas: r2(r.vendas7), roas: r.custo7 > 0 ? r2(r.vendas7 / r.custo7) : null, lucro: r2(r.lucro7) }, desperdicio15dias: r2(r.desperdicio15), campanhasEmAprendizagem: (c.aprendizagem || []).length,
        acoesSugeridas: { total: (c.recs || []).length, porTipo: tipos, principais: (c.recs || []).slice(0, 5).map(x => ({ sku: x.sku, titulo: corta(x.titulo, 45), tipo: x.tipo, motivo: corta(x.motivo, 160) })) } };
    });
    // Amazon: erros novos em relação ao resumo anterior
    C.amazon = await tenta(async () => {
      const a = await ler(INT, '/amazon/problemas?loja=' + LOJA[idx] + '&sev=ERROR'), cur = {};
      for (const it of a.items || []) for (const i of (it.issues || []).filter(i => i.severity === 'ERROR')) cur[it.sku + '|' + i.code] = corta(i.message, 110);
      amzAgora[LOJA[idx]] = cur;
      const antes = amzAntes?.[LOJA[idx]];
      const novos = antes ? Object.keys(cur).filter(k => !(k in antes)) : [];
      return { anunciosComErro: new Set(Object.keys(cur).map(k => k.split('|')[0])).size, errosNovosDesdeOntem: antes ? novos.map(k => ({ sku: k.split('|')[0], codigo: k.split('|')[1], mensagem: cur[k] })).slice(0, 8) : 'primeira leitura (sem comparação)' };
    });
    // Vendas do Mercado Livre
    C.vendasMercadoLivre = await tenta(async () => {
      const d = await ler(INT, '/dashboard/' + idx), h = d.hoje || {};
      return { ontem: { pedidos: h.ontemDia?.n, faturamento: r2(h.ontemDia?.fat) }, hojeAte: h.ateHora, hoje: { pedidos: h.n, faturamento: r2(h.fat) }, variacaoFaturamentoContraOntemMesmaHoraPct: h.varFat };
    });
    F.contas.push(C);
  }
  F._amz = amzAgora;
  return F;
}
const INSTR_RESUMO = `Você escreve o RESUMO DIÁRIO do painel para o Diego e a esposa lerem no Telegram, de manhã.
Receberá um JSON de FATOS já calculados pelo painel com critério fixo. Use SOMENTE esses fatos: não invente número, não recalcule critérios e não crie alerta que não esteja nos fatos.
Formato: sem tabelas e sem títulos com #; frases curtas; listas com "- "; negrito só com **texto**; no máximo ~2.800 caracteres.
Estrutura:
1. Primeira linha: "**Resumo de <data>**" e, em uma frase, o que mais pede atenção hoje (ou "nada urgente").
2. "**Precisa de ação**": só itens que exigem decisão ou correção, do mais importante ao menos (queima do Full aguardando OK, anúncio com prejuízo, sem promoção, promoção vencendo sem outra depois, ruptura no Full dos mais vendidos, erro novo na Amazon, ação de ADS). Cite conta, SKU e número. Se um bloco vier com "erro" ou "aviso", diga em uma linha que aquele dado não estava disponível.
3. "**Vendas no Mercado Livre**": ontem e hoje até a hora informada, por conta, e o total.
4. "**ADS**": ROAS dos últimos 7 dias por conta (sempre ROAS, nunca ACOS) e quantas ações o plano sugere.
Regras: margem abaixo de 15% só entra como contagem por conta, sem listar, salvo prejuízo. Não repita o mesmo item em dois blocos. Itens da queima do Full com prejuízo aprovado não são alerta. Desconto próprio conta como campanha do vendedor. Termine com: "Para detalhar: /consulta <pergunta>".`;
async function resumoDiario(enviar) {
  if (!ativo()) throw new Error('assistente desligado (falta a chave de API)');
  const F = await fatos(), amz = F._amz; delete F._amz;
  const resp = await axios.post('https://api.anthropic.com/v1/messages', { model: MODELO, max_tokens: 8000, system: REGRAS.split('\nO QUE VOCÊ PODE FAZER')[0] + '\n' + INSTR_RESUMO, messages: [{ role: 'user', content: 'FATOS:\n' + JSON.stringify(F) }] },
    { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, timeout: 120e3, validateStatus: () => true });
  if (resp.status >= 400) throw new Error('a API do Claude respondeu ' + resp.status + ': ' + (resp.data?.error?.message || ''));
  const texto = (resp.data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim(), usd = custo(resp.data.usage || {});
  if (resp.data.stop_reason === 'max_tokens' || texto.length < 200) throw new Error('resumo incompleto (' + resp.data.stop_reason + ')');
  somarUso(usd, (resp.data.usage?.input_tokens || 0) + (resp.data.usage?.output_tokens || 0));
  if (enviar) {
    const corpo = htmlTg(texto), partes = []; let resto = corpo;
    while (resto.length > 3800) { let k = resto.lastIndexOf('\n', 3800); if (k < 1500) k = 3800; partes.push(resto.slice(0, k)); resto = resto.slice(k); }
    partes.push(resto);
    for (const p of partes) await require('./telegram').sendTelegram('🤖 ' + p);
    try { fs.writeFileSync(path.join(DATA, 'agente_amz.json'), JSON.stringify(amz)); fs.writeFileSync(ARQ_RES, JSON.stringify({ ultimo: hoje(), em: new Date().toISOString(), usd: r2(usd * 100) / 100, texto })); } catch (e) {}
  }
  return { texto, usd: Math.round(usd * 1e4) / 1e4, fatos: F, enviado: !!enviar, parou: resp.data.stop_reason, uso: resp.data.usage, blocos: (resp.data.content || []).map(b => b.type) };
}
// agenda: confere a cada 5 min; envia uma vez por dia a partir da hora marcada (até 3 h depois, para não mandar à tarde se o servidor subiu tarde)
function agendarResumo() {
  if (!process.env.DATA_DIR) return;   // só na nuvem
  let rodando = false;
  setInterval(async () => {
    if (rodando || !ativo() || process.env.AGENTE_RESUMO === '0') return;
    const agora = new Date(Date.now() - 3 * 3600e3), h = agora.getUTCHours();
    if (h < HORA_RESUMO || h >= HORA_RESUMO + 3 || lerJ(ARQ_RES, {}).ultimo === hoje()) return;
    rodando = true;
    try { await resumoDiario(true); } catch (e) { console.warn('[agente/resumo]', e.message); try { fs.writeFileSync(ARQ_RES, JSON.stringify({ ...lerJ(ARQ_RES, {}), erro: e.message, erroEm: new Date().toISOString() })); } catch (x) {} }
    finally { rodando = false; }
  }, 5 * 60e3).unref?.();
}

function rotas(app) {
  agendarResumo();
  const soAdmin = (req, res) => { if (require('./auth').ativo() && !req.usuario?.admin) { res.status(403).json({ erro: 'só admin' }); return false; } return true; };
  // admin: gera o resumo agora (?enviar=1 manda no Telegram; sem isso só mostra)
  app.post('/agente/resumo', async (req, res) => { if (!soAdmin(req, res)) return; try { res.json(await resumoDiario(req.query.enviar === '1')); } catch (e) { res.status(400).json({ erro: e.message }); } });
  app.get('/agente/resumo', (req, res) => { if (!soAdmin(req, res)) return; res.json({ hora: HORA_RESUMO, ...lerJ(ARQ_RES, {}) }); });
  app.get('/agente/status', (req, res) => res.json({ ativo: ativo(), modelo: ativo() ? MODELO : null, tetoDia: TETO_DIA, hoje: lerJ(ARQ_USO, {})[hoje()] || { usd: 0, perguntas: 0 } }));
  app.get('/agente/ui.js', (req, res) => res.type('application/javascript').set('Cache-Control', 'no-cache').send(UI));
  app.get('/agente/log', (req, res) => { if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' }); res.json({ uso: lerJ(ARQ_USO, {}), log: lerJ(ARQ_LOG, []).slice(-100).reverse() }); });
  app.post('/agente/perguntar', require('express').json({ limit: '300kb' }), async (req, res) => {
    if (req.body?.interno && (!require('./auth').ativo() || req.usuario?.admin)) req.interno = true;   // admin: testa o caminho usado pelo Telegram
    try { res.json(await perguntar(req, req.body?.mensagens, req.body?.interno ? FORMATO_TG : undefined)); } catch (e) { res.status(400).json({ erro: e.message }); }
  });
}
module.exports = { rotas, ferramenta, lista, validarRota, REGRAS, telegram, htmlTg };
