/**
 * E2E local da anexarBoletosPdf (services/credix.js v1.2.74) com Odoo REAL.
 * Fatura de teste (rascunho R$ 1,00) + PDF servido em 127.0.0.1:8777.
 * Roda 2x: 1ª anexa, 2ª deve ser idempotente (ja_anexado).
 * No fim: apaga mensagem/anexos/fatura de teste (zero poluição).
 */
process.env.ODOO_URL = 'https://ajlferroeaco.odoo.com';
process.env.ODOO_DB = 'ajlferroeaco';
process.env.ODOO_USERNAME = 'marcus@nytro.com.br';
process.env.ODOO_API_KEY = '9db0183f7ee80fb0017840de76959e9537a5bc26';
const axios = require('axios');
const credix = require('../services/credix');

const URL = 'https://ajlferroeaco.odoo.com';
const DB = 'ajlferroeaco';
const USER = 'marcus@nytro.com.br';
const KEY = '9db0183f7ee80fb0017840de76959e9537a5bc26';

async function jrpc(service, method, args) {
  for (let t = 0; t < 5; t++) {
    try {
      const r = await axios.post(URL + '/jsonrpc', {
        jsonrpc: '2.0', method: 'call',
        params: { service: service, method: method, args: args }, id: Date.now(),
      }, { timeout: 120000 });
      if (r.data.error) throw new Error(JSON.stringify(r.data.error).slice(0, 300));
      return r.data.result;
    } catch (e) {
      const m = e.message || '';
      if (t === 4) throw e;
      if (m.includes('429') || m.includes('Too Many') || m.includes('status code 429')) {
        console.log('  429 — aguardando 35s (retry ' + (t + 1) + '/4)');
        await new Promise(res => setTimeout(res, 35000));
        continue;
      }
      if (m.includes('unlink') || m.includes('timeout')) {
        console.log('  falha transiente — aguardando 8s (retry ' + (t + 1) + '/4)');
        await new Promise(res => setTimeout(res, 8000));
        continue;
      }
      throw e;
    }
  }
}

(async () => {
  const uid = await jrpc('common', 'authenticate', [DB, USER, KEY, {}]);
  console.log('uid:', uid);
  const odooExec = async (model, method, args, kwargs) =>
    jrpc('object', 'execute_kw', [DB, uid, KEY, model, method, args || [], kwargs || {}]);

  // fatura de teste
  const invRaw = await odooExec('account.move', 'create', [{
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_line_ids: [[0, 0, {
      name: 'TESTE ANEXO BOLETO CREDIPAY — fatura temporária (será apagada)',
      quantity: 1, price_unit: 1.00,
    }]],
  }]);
  let invId = invRaw;
  if (Array.isArray(invId)) invId = invId[0];
  const inv = await odooExec('account.move', 'read', [[invId]], { fields: ['name', 'state'] });
  console.log('fatura teste:', invId, inv[0].name, inv[0].state);

  const orderFake = {
    id: '7f20dc54-3d66-44d9-be67-35e74881cedd',
    repayments: [{
      dueDate: '2027-01-15',
      totalAmountCents: 288000,
      status: 'Open',
      paymentCode: '20899169200002880000001010000086862205118410',
      pdfUrl: 'http://127.0.0.1:8777/boleto-credipay-75491.pdf',
    }],
  };

  console.log('\n--- 1ª chamada (deve ANEXAR) ---');
  const r1 = await credix.anexarBoletosPdf(odooExec, { id: invId, name: inv[0].name }, orderFake);
  console.log(JSON.stringify(r1, null, 1));

  console.log('\n--- 2ª chamada (deve ser JÁ_ANEXADO) ---');
  const r2 = await credix.anexarBoletosPdf(odooExec, { id: invId, name: inv[0].name }, orderFake);
  console.log(JSON.stringify(r2, null, 1));

  // conferência no Odoo
  const atts = await odooExec('ir.attachment', 'search_read',
    [[['res_model', '=', 'account.move'], ['res_id', '=', invId]]],
    { fields: ['id', 'name', 'file_size'], order: 'id asc' });
  console.log('\nanexos da fatura teste:', JSON.stringify(atts));
  const msgs = await odooExec('mail.message', 'search_read',
    [[['model', '=', 'account.move'], ['res_id', '=', invId]]],
    { fields: ['id', 'body'], order: 'id asc' });
  console.log('mensagens:', msgs.length, '| com "PDF anexado":', msgs.filter(m => (m.body || '').includes('PDF) anexado')).length);

  const ok = r1[0].status === 'anexado' && r2[0].status === 'ja_anexado'
    && atts.filter(a => a.name.startsWith('Boleto_CrediPay_')).length === 1
    && msgs.filter(m => (m.body || '').includes('PDF) anexado')).length === 1;
  console.log('\nRESULTADO E2E:', ok ? 'PASS' : 'FAIL');

  // limpeza total
  const toDel = msgs.map(m => m.id);
  if (toDel.length) await odooExec('mail.message', 'unlink', [toDel]);
  const attIds = atts.map(a => a.id);
  if (attIds.length) await odooExec('ir.attachment', 'unlink', [attIds]);
  await odooExec('account.move', 'unlink', [[invId]]);
  console.log('limpeza: fatura teste + anexos + mensagens apagados');
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('ERRO:', e.message); process.exit(1); });
