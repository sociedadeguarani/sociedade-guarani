import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const api = readFileSync("app/api/acordos/route.ts", "utf8");
const tela = readFileSync("app/acordos/page.tsx", "utf8");

test("edição não desconta outras dívidas do saldo parcelado", () => {
  assert.match(api, /const saldoEmAberto = total - entrada - valorParcelasPagas;/);
  assert.doesNotMatch(tela, /valorParcelasPagas - totalOutrasDividas/);
});

test("edição atualiza a parcela em aberto em vez de duplicar o número", () => {
  assert.match(api, /update\(dadosParcela\(parcelas\[i\]\)\)/);
  assert.match(api, /maiorNumero \+ i \+ 1/);
});
