import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function arquivos(dir) {
  return readdirSync(dir).flatMap((nome) => {
    const caminho = join(dir, nome);
    if (statSync(caminho).isDirectory()) return arquivos(caminho);
    return /\.(ts|tsx)$/.test(nome) ? [caminho] : [];
  });
}

test("data de hoje nunca é calculada em UTC (erra o dia após as 21h)", () => {
  const ruins = [...arquivos("app"), ...arquivos("lib")].filter((f) =>
    /new Date\(\)\.toISOString\(\)\.(slice\(0, ?(10|7)\)|split\("T"\)\[0\])/.test(readFileSync(f, "utf8")));
  assert.deepEqual(ruins, []);
});

test("geração em lote tolera repetição da trava única", () => {
  const api = readFileSync("app/api/mensalidades/admin/route.ts", "utf8");
  assert.match(api, /erroInsert\.code !== "23505"/);
});
