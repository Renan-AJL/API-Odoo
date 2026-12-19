/**
 * gera_danfe_teste.js — pré-visualização do DANFE com o novo bloco IBS/CBS
 * usando o XML da premissa ajl2027 (1000 / ICMS 120 / CBS 92,40 / vNFTot 1093,28).
 * Execução: node scripts/gera_danfe_teste.js
 */
var path = require('path');
var fs = require('fs');
var ROOT = path.resolve(__dirname, '..');
var { gerarDanfePdf } = require(path.join(ROOT, 'services/danfe-pdf'));

(async function () {
  var xml = fs.readFileSync('/tmp/nfe_cbs_ajl2027.xml', 'utf8');
  var buf = await gerarDanfePdf(xml, { saleOrderNumber: 'TESTE-PREMISA' });
  fs.writeFileSync('/home/z/my-project/download/DANFE-preview-novo-layout.pdf', buf);
  console.log('DANFE OK:', buf.length, 'bytes → /home/z/my-project/download/DANFE-preview-novo-layout.pdf');
})().catch(function (e) { console.error('FALHOU:', e.message); process.exit(1); });
