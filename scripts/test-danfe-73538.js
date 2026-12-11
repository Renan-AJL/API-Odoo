/**
 * Reproduz a geracao local do DANFE para o XML autorizado da NF 00073538
 * (fatura 2321 / pedido S04451) — PDF nao chegou na fatura.
 */
const { gerarDanfePdf } = require('../services/danfe-pdf');
const fs = require('fs');

(async () => {
  const xml = fs.readFileSync(__dirname + '/NFe_00073538.xml', 'utf-8');
  try {
    const pdf = await gerarDanfePdf(xml, { saleOrderNumber: 'S04451' });
    fs.writeFileSync(__dirname + '/danfe_73538_teste.pdf', pdf);
    console.log('PDF OK — bytes:', pdf.length);
  } catch (e) {
    console.error('*** FALHA REPRODUZIDA:', e.constructor.name, '-', e.message);
    console.error(e.stack ? e.stack.split('\n').slice(0, 8).join('\n') : '');
    process.exit(1);
  }
})();
