#!/usr/bin/env python3
"""v1.2.110 — valida os XMLs gerados pelo test-cbs-ajl.js no XSD oficial (wrapper SVRS/PL).

1) /tmp/nfe_cbs_padrao.xml    — emissão NORMAL de produção (v1.2.110): SEM IBSCBS/IBSCBSTot/vNFTot
2) /tmp/nfe_cbs_ajl2027.xml   — teste armado (homologação): COM o grupo (premissa 92,40/0,88)
Ambos devem validar SEM erros de schema (falsos positivos conhecidos do leiaute ficam fora do filtro).
"""
from lxml import etree
import sys, os

XSD = '/home/z/my-project/repo_work/API-Odoo/scripts/xsd/_nfe_global_wrapper.xsd'
FILES = [
    '/tmp/nfe_cbs_padrao.xml',
    '/tmp/nfe_cbs_ajl2027.xml',
]
# falsos positivos já conhecidos/históricos do wrapper (mesmo filtro das validações anteriores)
IGNORAR = [
    'No declaration for element',  # variações do wrapper com versões de schema
]
# Elementos da NT 2025.002 que o wrapper ANTIGO (_nfe_global_wrapper) não conhece —
# falso positivo documentado desde a v1.2.101 (leiaute NT 2025.002 autorizado em
# produção pela SEFAZ SVRS: XMLs 75676/75682/75685). Só se aplica ao XML do teste
# armado (ajl2027); a emissão normal de produção NÃO usa nenhum deles.
FP_NT2025 = ['IBSCBS', 'vItem', 'vNFTot', 'cMunFGIBS', 'IBSCBSTot', 'gIBSCBS']

schema = etree.XMLSchema(etree.parse(XSD))
falhas = 0
for f in FILES:
    if not os.path.exists(f):
        print(f'[ERRO] arquivo ausente: {f}')
        falhas += 1
        continue
    doc = etree.parse(f)
    ok = schema.validate(doc)
    erros = []
    for e in schema.error_log:
        msg = str(e.message)
        if any(patr in msg for patr in IGNORAR):
            continue
        erros.append(f'linha {e.line}: {msg}')
    xml = open(f, encoding='utf-8').read()
    # no XML do teste armado (ajl2027), erros sobre os grupos NT 2025.002 são falsos
    # positivos do wrapper antigo; na emissão normal esses elementos nem existem
    fp_armado = '<IBSCBS>' in xml
    erros = [e for e in erros if not (fp_armado and any(patr in e for patr in FP_NT2025))]
    print(f'== {os.path.basename(f)} ({len(xml)} bytes)')
    print(f'   schema: {"VÁLIDO" if ok else f"INVÁLIDO ({len(erros)} erros reais)"}')
    print(f'   IBSCBS no XML: {"SIM" if "<IBSCBS>" in xml else "NÃO"} | IBSCBSTot: {"SIM" if "<IBSCBSTot>" in xml else "NÃO"} | vNFTot: {"SIM" if "<vNFTot>" in xml else "NÃO"} | PIS: {"SIM" if "<PIS>" in xml else "NÃO"} | COFINS: {"SIM" if "<COFINS>" in xml else "NÃO"}')
    for er in erros[:10]:
        print('   -', er)
    if not ok and erros:
        falhas += 1

print()
print('RESULTADO:', 'TODOS VÁLIDOS' if falhas == 0 else f'{falhas} arquivo(s) com erro de schema REAL')
sys.exit(0 if falhas == 0 else 1)
