// Única ponte com o painel. Usa o login do painel que já está aberto neste Chrome (a extensão não guarda senha).
const SRV = 'https://zagodini-gestao.up.railway.app';
const ROTAS = ['/ext/promos', '/ext/margem', '/ext/vendas'];
chrome.runtime.onMessage.addListener((m, quem, responder) => {
  if (m?.tipo !== 'api' || !ROTAS.includes(m.rota)) return;
  fetch(SRV + m.rota, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(m.corpo || {}) })
    .then(async r => {
      if (r.status === 401) return { erro: 'login' };
      const j = await r.json().catch(() => null);
      return j || { erro: 'o painel não respondeu (' + r.status + ')' };
    })
    .catch(() => ({ erro: 'sem conexão com o painel' }))
    .then(responder);
  return true;
});
