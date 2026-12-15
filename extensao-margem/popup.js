const $ = i => document.getElementById(i);
const aba = async m => { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); return chrome.tabs.sendMessage(t.id, m); };
chrome.storage.local.get(['promos', 'vendas']).then(c => { for (const k of ['promos', 'vendas']) { $(k).checked = c[k] !== false; $(k).onchange = () => chrome.storage.local.set({ [k]: $(k).checked }); } });
aba({ tipo: 'estado' }).then(s => { $('st').textContent = s.erro === 'login' ? 'Entre no painel neste Chrome para ver a margem.' : s.erro ? s.erro : `Nesta tela: ${s.achados} ${s.modo === 'vendas' ? 'venda(s)' : 'anúncio(s)'} encontrados.`; }).catch(() => {});
$('diag').onclick = async () => { try { await navigator.clipboard.writeText((await aba({ tipo: 'diag' })).texto); $('diag').textContent = 'Copiado. Cole no chat com o Claude.'; } catch (e) { $('diag').textContent = 'Abra uma tela do ML e recarregue a página.'; } };
