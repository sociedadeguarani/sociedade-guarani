import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const api = readFileSync(new URL('../app/api/acordos/route.ts', import.meta.url), 'utf8');
const mensalidadesApi = readFileSync(new URL('../app/api/mensalidades/admin/route.ts', import.meta.url), 'utf8');

test('acordo quitado integralmente pela entrada marca mensalidades vinculadas como pagas', () => {
  assert.match(api, /if \(entrada >= total\)[\s\S]*?update\(\{ situacao: "pago", data_pagamento: dataEntrada \}\)/);
  assert.match(api, /if \(entrada >= total\)[\s\S]*?acordos_mensalidades_itens[\s\S]*?update\(\{ ativo: false \}\)/);
});

test('última parcela recebida marca mensalidades originais como pagas sem duplicar movimento', () => {
  assert.match(api, /As parcelas do acordo já geraram as entradas financeiras/);
  assert.match(api, /update\(\{ situacao: "pago", data_pagamento: data \}\)[\s\S]*?\.in\("id", idsMensalidades\)/);
  assert.match(api, /if \(\(count \|\| 0\) === 0\)[\s\S]*?acordos_mensalidades_itens[\s\S]*?update\(\{ ativo: false \}\)/);
});

test('histórico dos acordos mantém os vínculos antigos, mas só vínculos ativos bloqueiam mensalidades', () => {
  assert.match(api, /acordos_mensalidades_itens"\)\.select\("id,mensalidade_id,acordo_id,valor_original,ativo"\),/);
  assert.match(api, /filter\(\(a\) => a\.situacao === "ativo"\)/);
  assert.match(mensalidadesApi, /acordos_mensalidades_itens"\)\.select\("mensalidade_id,acordo_id"\)\.eq\("ativo", true\)/);
});
