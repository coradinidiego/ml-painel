const https = require('https');
const axios = require('axios');
const fs = require('fs');

const TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT_IDS = (process.env.TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean);
const BASE_ML = 'https://api.mercadolibre.com';

const CONTAS = [
  { nome: 'Zagodini', idx: 0 },
  { nome: 'Com Amor de Mae', idx: 1 },
  { nome: 'Magazine Lufe', idx: 2 }
];

// Avisos já enviados: { ml: { perguntaId: {em, lembretes} }, shp: { conversaId: {msg, em, lembretes} } }
// em = último envio (ms). Lembrete a cada 30 min enquanto não for respondida, até LEMBRETES_MAX vezes.
const LEMBRETE_MIN = 30, LEMBRETES_MAX = 3;
let avisos = { ml: {}, shp: {} };
try {
  const v = JSON.parse(fs.readFileSync('notificadas.json'));
  if (Array.isArray(v)) v.forEach(id => avisos.ml[id] = { em: Date.now(), lembretes: 0 });   // formato antigo
  else avisos = { ml: v.ml || {}, shp: v.shp || {}, lembretes: v.lembretes || {} };
} catch (e) {}
function salvarNotificadas() {
  try { fs.writeFileSync('notificadas.json', JSON.stringify(avisos)); } catch (e) {}
}
const esc = t => String(t ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const minutos = ms => Math.round((Date.now() - ms) / 60000);
function precisaLembrete(a) { return a && a.lembretes < LEMBRETES_MAX && Date.now() - a.em >= LEMBRETE_MIN * 60000; }

// "&" solto (ex.: "Lufe Casa & Decoração") quebra o HTML do Telegram e a mensagem inteira é recusada
const ampSolto = t => String(t ?? '').replace(/&(?!(amp|lt|gt|quot|#\d+|#x[0-9a-f]+);)/gi, '&amp;');
async function sendTelegramTo(chatId, msg, replyMarkup) {
  let r = await enviarTo(chatId, ampSolto(msg), replyMarkup, true);
  // falha passageira (rede, limite de envio 429, erro 5xx do Telegram): tenta de novo até 3 vezes para o aviso não se perder
  for (let t = 0; t < 3 && !r.ok && (r.erro || r.raw || r.error_code === 429 || r.error_code >= 500); t++) {
    await new Promise(z => setTimeout(z, Math.min(30, (r.parameters?.retry_after || 2 * (t + 1))) * 1000));
    r = await enviarTo(chatId, ampSolto(msg), replyMarkup, true);
  }
  // HTML inválido mesmo assim (ex.: "<" solto): manda como texto simples para o aviso não se perder
  if (!r.ok && /parse entities|can't parse/i.test(r.description || '')) { console.warn('[telegram] HTML inválido, enviando como texto:', r.description); return enviarTo(chatId, String(msg).replace(/<\/?(b|i|u|s|code|pre|a)( [^>]*)?>/g, ''), replyMarkup, false); }
  if (!r.ok) console.warn('[telegram] falhou:', r.description || r.erro || r.raw);
  return r;
}
function enviarTo(chatId, msg, replyMarkup, html) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      chat_id: chatId,
      text: msg,
      ...(html ? { parse_mode: 'HTML' } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });
    const req = https.request({
      hostname: 'api.telegram.org',
      path: '/bot'+TOKEN+'/sendMessage',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let b = ''; res.on('data', d => b+=d);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve({ ok: false, raw: b }); } });
    });
    req.on('error', e => resolve({ ok: false, erro: e.message })); // falha de rede não derruba o servidor
    req.write(body); req.end();
  });
}

function sendTelegram(msg, replyMarkup) {
  return Promise.all(CHAT_IDS.map(id => sendTelegramTo(id, msg, replyMarkup)));
}

function getToken(idx) {
  const tokens = JSON.parse(fs.readFileSync('tokens.json'));
  return tokens[CONTAS[idx].nome === 'Zagodini' ? 'Zagodini' : CONTAS[idx].nome === 'Com Amor de Mae' ? 'Mae' : 'Lufe'].token;
}

async function verificarPerguntas() {
  for (const conta of CONTAS) {
    try {
      const token = getToken(conta.idx);
      const r = await axios.get(BASE_ML+'/users/me', { headers: { Authorization: 'Bearer '+token } });
      const uid = r.data.id;
      const perg = await axios.get(BASE_ML+'/questions/search?seller_id='+uid+'&status=UNANSWERED&limit=50', { headers: { Authorization: 'Bearer '+token } });
      const qs = perg.data.questions || [];
      const abertas = new Set(qs.map(q => String(q.id)));
      // perguntas desta conta que já foram respondidas (no ML ou pelo Telegram) saem da lista de avisos
      for (const [id, a] of Object.entries(avisos.ml)) if (a.idx === conta.idx && !abertas.has(id)) delete avisos.ml[id];

      for (const q of qs) {
        const id = String(q.id);
        const a = avisos.ml[id];
        if (a && !precisaLembrete(a)) continue;

        let titulo = q.item_id;
        try {
          const item = await axios.get(BASE_ML+'/items/'+q.item_id+'?attributes=title', { headers: { Authorization: 'Bearer '+token } });
          titulo = item.data.title;
        } catch(e) {}

        const lembrete = !!a;
        const desde = new Date(q.date_created).getTime();
        const msg = (lembrete ? '⏰ <b>Lembrete: pergunta sem resposta há '+minutos(desde)+' min - '+conta.nome+'</b>' : '❓ <b>Nova pergunta - '+conta.nome+'</b>')+'\n\n'+
          '📦 <b>Produto:</b> '+esc(titulo)+'\n'+
          '🆔 <b>ID:</b> '+q.item_id+'\n'+
          '❓ <b>Pergunta:</b> '+esc(q.text)+'\n\n'+
          '💬 <i>Responda esta mensagem com sua resposta para postar no ML automaticamente!</i>\n'+
          '🔑 <code>QID:'+q.id+'|IDX:'+conta.idx+'</code>';

        await sendTelegram(msg);
        avisos.ml[id] = { idx: conta.idx, em: Date.now(), lembretes: lembrete ? a.lembretes + 1 : 0 };
        salvarNotificadas();
        console.log((lembrete ? 'Lembrete' : 'Pergunta notificada')+': '+q.id);
      }
    } catch(e) {
      console.log('Erro verificar perguntas '+conta.nome+': '+e.message);
    }
  }
}

// Contexto da conversa da Shopee para o aviso: últimas mensagens, produto e pedido citados no chat
const STATUS_SHP = { UNPAID: 'aguardando pagamento', READY_TO_SHIP: 'a enviar', PROCESSED: 'processado (a enviar)', SHIPPED: 'enviado', TO_CONFIRM_RECEIVE: 'entregue (aguardando confirmação)', COMPLETED: 'concluído', IN_CANCEL: 'em cancelamento', CANCELLED: 'cancelado', TO_RETURN: 'em devolução', INVOICE_PENDING: 'aguardando NF' };
const corta = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const hhmm = ms => new Date(ms).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const TIPO_SHP = { image_with_text: '[imagem com texto]', image: '[imagem]', video: '[vídeo]', sticker: '[figurinha]', bundle_message: '[mensagens agrupadas]', faq_liveagent: '[pediu para falar com o vendedor]' };
const cacheItemShp = {}, cachePedShp = {};
// pedidos dos últimos 15 dias da loja (cache de 10 min), para achar o pedido do cliente quando o chat não traz o cartão
async function pedidosLojaShp(sp) {
  const c = cachePedShp[sp.CHAVE];
  if (c && Date.now() - c.em < 10 * 60000) return c.lista;
  const lista = await sp.listarPedidos(15);
  cachePedShp[sp.CHAVE] = { em: Date.now(), lista };
  return lista;
}
async function contextoChatShopee(sp, c) {
  let msgs = [];
  try { msgs = await sp.mensagens(c.id, 50); } catch (e) {}
  const partes = [];
  // pedido e produto mais recentes citados na conversa (cartões que a Shopee anexa)
  let pedido = [...msgs].reverse().find(m => m.pedido)?.pedido;
  // a API da Shopee não devolve o histórico de algumas conversas: procura o pedido mais recente do cliente
  if (!pedido) {
    try {
      const ped = (await pedidosLojaShp(sp)).find(o => String(o.buyer_user_id) === String(c.cliente_id) || (o.buyer_username && o.buyer_username === c.cliente));
      if (ped) pedido = ped.order_sn;
    } catch (e) {}
  }
  const itemId = [...msgs].reverse().find(m => m.item)?.item;
  if (pedido) {
    try {
      const d = await sp.shopeeGet('/api/v2/order/get_order_detail', { order_sn_list: pedido, response_optional_fields: 'item_list,order_status,total_amount' });
      const o = d.response?.order_list?.[0];
      if (o) {
        const itens = (o.item_list || []).map(i => (i.model_quantity_purchased || 1) + 'x ' + corta(i.item_name, 60) + (i.model_name ? ' (' + corta(i.model_name, 30) + ')' : ''));
        partes.push('🧾 <b>Pedido:</b> ' + esc(pedido) + ' — ' + esc(STATUS_SHP[o.order_status] || o.order_status || '') + (o.total_amount != null ? ' — R$ ' + Number(o.total_amount).toFixed(2).replace('.', ',') : '') +
          (itens.length ? '\n' + itens.map(t => '   • ' + esc(t)).join('\n') : ''));
      } else partes.push('🧾 <b>Pedido:</b> ' + esc(pedido));
    } catch (e) { partes.push('🧾 <b>Pedido:</b> ' + esc(pedido)); }
  }
  if (itemId) {
    let nome = cacheItemShp[sp.CHAVE + ':' + itemId];
    if (!nome) {
      try {
        const d = await sp.shopeeGet('/api/v2/product/get_item_base_info', { item_id_list: String(itemId) });
        nome = d.response?.item_list?.[0]?.item_name;
        if (nome) cacheItemShp[sp.CHAVE + ':' + itemId] = nome;
      } catch (e) {}
    }
    partes.push('📦 <b>Produto:</b> ' + esc(corta(nome || ('item ' + itemId), 90)) + (nome ? ' <i>(' + itemId + ')</i>' : ''));
  }
  // últimas mensagens de texto/imagem (ignora cartões), para entender o assunto
  const rotulo = { ...TIPO_SHP, return_refund_card: '[pedido de devolução]' };
  const hist = msgs.filter(m => m.texto || rotulo[m.tipo]).slice(-8);
  if (!msgs.length) partes.push('<i>(a Shopee não liberou o histórico deste chat — abra no app para ver as mensagens)</i>');
  else if (hist.length) {
    partes.push('🗨️ <b>Conversa:</b>\n' + hist.map(m => {
      const quem = String(m.de) === String(c.cliente_id) ? '👤' : '🏪';
      return quem + ' <i>' + hhmm(m.quando) + '</i> ' + esc(corta(m.texto || rotulo[m.tipo], 200));
    }).join('\n'));
  }
  return partes.join('\n\n');
}

// Chat da Shopee (todas as lojas conectadas): avisa conversas em que o cliente escreveu e ainda não respondemos
async function verificarChatShopee() {
  let shopee;
  try { shopee = require('./shopee'); } catch (e) { return; }
  for (const k of Object.keys(shopee.LOJAS)) {
    const sp = shopee.loja(k);
    if (!sp.getTokens().access_token) continue;
    try {
      const conv = await sp.listarConversas(2, 100);
      const pend = conv.filter(c => c.pendente);
      const abertas = new Set(pend.map(c => k + ':' + c.id));
      for (const id of Object.keys(avisos.shp)) if (id.startsWith(k + ':') && !abertas.has(id)) delete avisos.shp[id];
      for (const c of pend) {
        const chave = k + ':' + c.id;
        const a = avisos.shp[chave];
        const novaMsg = !a || a.msg !== c.ultimaMsgId;          // cliente mandou outra mensagem → avisa de novo
        if (!novaMsg && !precisaLembrete(a)) continue;
        const lembrete = !novaMsg;
        const ctx = await contextoChatShopee(sp, c);
        const msg = (lembrete ? '⏰ <b>Lembrete: chat Shopee sem resposta há '+minutos(c.quando)+' min - '+esc(sp.nome)+'</b>' : '🛍️ <b>Nova mensagem no chat Shopee - '+esc(sp.nome)+'</b>')+'\n\n'+
          '👤 <b>Cliente:</b> '+esc(c.cliente)+'\n'+
          '💬 <b>Mensagem:</b> '+esc(c.texto || TIPO_SHP[c.tipo] || '['+c.tipo+']')+'\n\n'+
          (ctx ? ctx+'\n\n' : '')+
          '<i>Responda esta mensagem para enviar a resposta ao cliente na Shopee.</i>\n'+
          '🔑 <code>SCHAT:'+k+':'+c.id+'|TO:'+c.cliente_id+'</code>';
        await sendTelegram(msg);
        avisos.shp[chave] = { msg: c.ultimaMsgId, em: Date.now(), lembretes: lembrete ? a.lembretes + 1 : 0 };
        salvarNotificadas();
      }
    } catch (e) { console.log('Erro chat Shopee ' + k + ' (Telegram): ' + e.message); }
  }
}

let offset = 0;
async function processarRespostas() {
  try {
    const r = await axios.get('https://api.telegram.org/bot'+TOKEN+'/getUpdates?offset='+offset+'&timeout=30');
    const updates = r.data.result || [];
    
    for (const update of updates) {
      offset = update.update_id + 1;
      // botões ✅ Reservar / ❌ Não da Coleta do Full (só do chat autorizado)
      const cq = update.callback_query;
      if (cq) {
        const fm = String(cq.data || '').match(/^FULLRES:(\d+):(sim|nao)$/);
        let resp = 'Ok';
        if (fm && CHAT_IDS.map(x => String(x).trim()).includes(String(cq.message?.chat?.id))) {
          try { resp = await require('./full_agenda').responder(fm[1], fm[2]); } catch (e) { resp = 'Erro: ' + e.message; }
          await sendTelegram(esc(resp));
        }
        // botões ✅ Baixar / ❌ Não da queima do Full (baixar com prejuízo para ganhar o catálogo)
        const qf = String(cq.data || '').match(/^QF:(MLB\d+):(\d+):(sim|nao)$/);
        if (qf && CHAT_IDS.map(x => String(x).trim()).includes(String(cq.message?.chat?.id))) {
          try { resp = await require('./queima_full').responder(qf[1], +qf[2] / 100, qf[3]); } catch (e) { resp = 'Erro: ' + e.message; }
          await sendTelegram(esc(resp));
        }
        try { await axios.post('https://api.telegram.org/bot' + TOKEN + '/answerCallbackQuery', { callback_query_id: cq.id, text: resp.slice(0, 190) }); } catch (e) {}
        continue;
      }
      const msg = update.message;
      // /consulta <pergunta> → Assistente (Claude) responde no mesmo chat; só chats autorizados; não trava a leitura das outras respostas
      const cm = msg?.text && String(msg.text).match(/^\/consulta(?:@\w+)?(?:\s+([\s\S]*))?$/i);
      if (cm) {
        if (CHAT_IDS.map(x => String(x).trim()).includes(String(msg.chat?.id))) require('./agente').telegram(msg.chat.id, cm[1] || '', t => sendTelegramTo(msg.chat.id, t)).catch(e => console.warn('[agente/telegram]', e.message));
        continue;
      }
      if (!msg || !msg.reply_to_message) continue;
      
      const texto = msg.reply_to_message.text || '';
      // resposta em texto ("sim"/"não") à pergunta da Coleta do Full
      const fr = texto.match(/FULLRES:(\d+)/);
      if (fr && msg.text && CHAT_IDS.map(x => String(x).trim()).includes(String(msg.chat?.id))) {
        const sim = /^\s*(sim|s|ok|pode|reserva|reservar)\b/i.test(msg.text), nao = /^\s*(n[aã]o|n)\b/i.test(msg.text);
        if (sim || nao) { try { await sendTelegram(esc(await require('./full_agenda').responder(fr[1], sim ? 'sim' : 'nao'))); } catch (e) {} }
        continue;
      }
      // resposta em texto ("sim"/"não") à pergunta da queima do Full
      const qr = texto.match(/QF:(MLB\d+):(\d+)/);
      if (qr && msg.text && CHAT_IDS.map(x => String(x).trim()).includes(String(msg.chat?.id))) {
        const sim = /^\s*(sim|s|ok|pode|baixa|baixar)\b/i.test(msg.text), nao = /^\s*(n[aã]o|n)\b/i.test(msg.text);
        if (sim || nao) { try { await sendTelegram(esc(await require('./queima_full').responder(qr[1], +qr[2] / 100, sim ? 'sim' : 'nao'))); } catch (e) {} }
        continue;
      }
      // Resposta a um chat da Shopee
      const sm = texto.match(/SCHAT:(?:([a-z]+):)?(\d+)\|TO:(\d+)/);
      if (sm && msg.text) {
        const lj = sm[1] || 'zagodini';
        try {
          await require('./shopee').loja(lj).enviarMensagem(sm[3], msg.text);
          delete avisos.shp[lj + ':' + sm[2]]; delete avisos.shp[sm[2]]; salvarNotificadas();
          await sendTelegram('✅ <b>Mensagem enviada ao cliente na Shopee!</b>\n\n<i>'+esc(msg.text)+'</i>');
        } catch (e) { await sendTelegram('❌ Erro ao enviar na Shopee: '+esc(e.message)); }
        continue;
      }
      // Verificar se é resposta a uma pergunta do ML
      const match = texto.match(/QID:(\d+)\|IDX:(\d+)/);
      if (!match) continue;
      
      const qid = match[1];
      const idx = parseInt(match[2]);
      const resposta = msg.text;
      
      if (!resposta) continue;
      
      try {
        const token = getToken(idx);
        await axios.post(BASE_ML+'/answers', {
          question_id: parseInt(qid),
          text: resposta
        }, { headers: { Authorization: 'Bearer '+token, 'Content-Type': 'application/json' } });
        
        await sendTelegram('✅ <b>Resposta enviada com sucesso!</b>\n\n<i>'+esc(resposta)+'</i>');
        delete avisos.ml[qid];
        salvarNotificadas();
        console.log('Resposta enviada para pergunta '+qid);
      } catch(e) {
        await sendTelegram('❌ Erro ao enviar resposta: '+esc(e.response?.data?.message || e.message));
      }
    }
  } catch(e) {
    console.log('Erro processar respostas: '+e.message);
  }
  
  setTimeout(processarRespostas, 2000);
}

// Verificar perguntas a cada 5 minutos
verificarPerguntas();
setInterval(verificarPerguntas, 5 * 60 * 1000);
// Lembretes de pendências: enviados uma vez, no dia marcado, a partir das 9h (Brasília)
const LEMBRETES = [
  { id: 'tv-validar', dia: '2026-10-13', msg: '📺 <b>Hoje: validar o painel da TV</b>\nConfira se os números de Emitir NF / A empacotar / Empacotados batem com a expedição e revise as situações do Bling em /tv/config.' },
  { id: 'shopee-aprov-1', dia: '2026-10-15', msg: '🛍️ <b>Shopee Open Platform</b>\nVeja se chegou o e-mail de aprovação do cadastro de desenvolvedor da <b>Com Amor de Mãe</b> e da <b>Lufe</b>. Se sim, me chame para criar os apps e conectar.' },
  { id: 'shopee-aprov-2', dia: '2026-10-20', msg: '🛍️ <b>Shopee Open Platform</b>\nAinda falta conectar a Shopee da Com Amor de Mãe e/ou Lufe? Confira o status em open.shopee.com (pode precisar abrir um ticket se a análise travou).' },
  { id: 'amazon-aprov-1', dia: '2026-10-16', msg: '📦 <b>Amazon SP-API</b>\nVeja em Seller Central → Programas e aplicativos → Desenvolver aplicativos se o registro de desenvolvedor privado foi aprovado. Se sim, me chame para criar o app e conectar.' },
  { id: 'railway-plano', dia: '2026-10-19', msg: '🚂 <b>Railway</b>\nConfira em Settings → Plans quando termina o período de teste e assine o plano Hobby antes, para o painel não sair do ar.' },
  { id: 'shopee-chave-1', dia: '2026-11-19', msg: '🔑 <b>Chave da Shopee (Zagodini) vence em 26/11</b>\nEm open.shopee.com → App List → Zagodini, gere uma nova Live API Partner Key e troque SHOPEE_PARTNER_KEY no Railway.' },
  { id: 'shopee-chave-2', dia: '2026-11-25', msg: '⚠️ <b>A chave da Shopee (Zagodini) vence AMANHÃ (26/11)</b>\nSe ainda não trocou, gere a nova Live API Partner Key no open.shopee.com e atualize SHOPEE_PARTNER_KEY no Railway.' },
];
async function verificarLembretes() {
  const agora = new Date(), dia = agora.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const hora = Number(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }));
  if (hora < 9) return;
  avisos.lembretes = avisos.lembretes || {};
  for (const l of LEMBRETES) {
    if (avisos.lembretes[l.id] || l.dia > dia) continue;
    await sendTelegram('📌 <b>Lembrete de pendência</b>\n\n' + l.msg);
    avisos.lembretes[l.id] = Date.now();
    salvarNotificadas();
  }
}
setTimeout(() => { verificarLembretes(); setInterval(verificarLembretes, 15 * 60 * 1000); }, 2 * 60 * 1000);

// Chat Shopee a cada 5 minutos (começa 1 min depois, para o token da Shopee estar pronto)
setTimeout(() => { verificarChatShopee(); setInterval(verificarChatShopee, 5 * 60 * 1000); }, 60 * 1000);

// Processar respostas continuamente
processarRespostas();

console.log('Bot Telegram ativo! Verificando perguntas a cada 5 minutos.');

/** Envia um arquivo (PDF etc.) para todos os chats configurados. */
async function sendTelegramDocument(buffer, filename, caption) {
  const out = [];
  for (const chatId of CHAT_IDS) {
    try {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      if (caption) { fd.append('caption', ampSolto(caption).slice(0, 1024)); fd.append('parse_mode', 'HTML'); }
      fd.append('document', new Blob([buffer], { type: 'application/pdf' }), filename);
      const r = await fetch('https://api.telegram.org/bot' + TOKEN + '/sendDocument', { method: 'POST', body: fd });
      out.push(await r.json());
    } catch (e) { out.push({ ok: false, erro: e.message }); }
  }
  return out;
}

module.exports = { verificarPerguntas, sendTelegram, sendTelegramDocument };
