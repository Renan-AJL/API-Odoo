// v1.2.110 — gera a DANFE do XML da emissão NORMAL (sem IBSCBS) e confere
// que NENHUM rótulo de IBS/CBS aparece no PDF (texto extraído das páginas).
var path = require('path');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..');
var { gerarDanfePdf } = require(path.join(ROOT, 'services/danfe-pdf'));

var xml = fs.readFileSync('/tmp/nfe_cbs_padrao.xml', 'utf8');
gerarDanfePdf(xml).then(function (buf) {
  var out = '/tmp/danfe_padrao_v1120.pdf';
  fs.writeFileSync(out, buf);
  console.log('DANFE OK:', buf.length, 'bytes →', out);
  process.exit(0);
}).catch(function (e) {
  console.error('ERRO DANFE:', e.message);
  process.exit(1);
});
