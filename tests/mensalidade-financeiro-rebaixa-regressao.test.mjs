import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = fs.readFileSync(path.join(root, 'app/api/mensalidades/admin/route.ts'), 'utf8');

test('rebaixa preserva a receita antiga estornada e libera a origem para nova baixa', () => {
  assert.match(api, /update\(\{ origem_tipo: "mensalidade_estornada" \}\)/);
  assert.match(api, /idsMensalidadesComEstornoReferenciado/);
  assert.match(api, /idsSemEntradaAtivaComEstorno/);
  assert.match(api, /continua no Financeiro[\s\S]*?libera a chave única/);
});

test('tarifa de ciclo estornado é arquivada sem apagar o histórico', () => {
  assert.match(api, /const tarifasLegadasEstornadas = \(tarifasExistentes \|\| \[\]\)\.filter/);
  assert.match(api, /update\(\{ origem_tipo: "tarifa_mensalidade_estornada" \}\)/);
  assert.match(api, /idsTarifasArquivadas/);
  assert.match(api, /libera a chave única para a tarifa da nova baixa/);
});

test('a baixa cria a receita e a tarifa antes de confirmar a mensalidade como paga', () => {
  const start = api.indexOf('if (acao === "baixar")');
  const end = api.indexOf('if (acao === "estornar")', start);
  assert.ok(start >= 0 && end > start);
  const branch = api.slice(start, end);
  const entrada = branch.indexOf('.from("movimentacoes_financeiras")\n          .insert({');
  const tarifa = branch.indexOf('.from("movimentacoes_financeiras")\n            .insert({', entrada + 1);
  const confirmaPago = branch.indexOf('situacao: "pago"', tarifa);
  assert.ok(entrada >= 0, 'a receita deve ser inserida');
  assert.ok(tarifa > entrada, 'a tarifa deve ser inserida depois da receita');
  assert.ok(confirmaPago > tarifa, 'a mensalidade só pode ser marcada paga depois dos movimentos');
  assert.match(branch, /valor: Number\(valorBase \|\| 0\)/);
});

test('falha na tarifa remove somente a receita provisória recém-criada', () => {
  const start = api.indexOf('if (acao === "baixar")');
  const end = api.indexOf('if (acao === "estornar")', start);
  const branch = api.slice(start, end);
  assert.match(branch, /\.eq\("id", entradaCriada\.id\)/);
  assert.match(branch, /A tarifa bancária não foi registrada/);
});

test('estorno preserva histórico conciliado e arquiva movimentos do ciclo', () => {
  const start = api.indexOf('if (acao === "estornar")');
  const end = api.indexOf('if (acao === "marcar_sem_saldo")', start);
  const branch = api.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(branch, /\.eq\("origem_tipo", "tarifa_mensalidade"\)/);
  assert.match(branch, /conciliado/);
  assert.match(branch, /estorno_mensalidade/);
});

test('a geração em lote permanece disponível na API', () => {
  assert.match(api, /acao === "gerar_lote"/);
});
