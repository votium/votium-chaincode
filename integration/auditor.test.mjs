// El auditor (Org5) solo lee. Recorre TODAS las funciones públicas de los 4 contratos:
//  - las de lectura deben funcionar para Org5 y no escribir nada
//  - cualquier otra (escritura) debe rechazarse con FORBIDDEN antes de tocar el estado
// Si alguien agrega una función nueva, se trata como ESCRITURA salvo que se liste en READ_ONLY.
import test from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { makeCtx } = require("../common/test-helpers");

const contracts = {
  Elections: new (require("../chaincodes/elections/lib/elections"))(),
  Candidates: new (require("../chaincodes/candidates/lib/candidates"))(),
  Voters: new (require("../chaincodes/voters/lib/voters"))(),
  Voting: new (require("../chaincodes/voting/lib/voting"))(),
};
const READ_ONLY = {
  Elections: ["GetElection", "ListElections"],
  Candidates: ["GetCandidate", "ListCandidates"],
  Voters: ["GetVoterStatus"],
  Voting: ["GetVotesByElection", "GetTally"],
};
const publicMethods = (c) =>
  Object.getOwnPropertyNames(Object.getPrototypeOf(c)).filter(
    (n) => n !== "constructor" && !n.startsWith("_"),
  );

test("READ_ONLY solo lista funciones que existen", () => {
  for (const [name, fns] of Object.entries(READ_ONLY)) {
    for (const fn of fns)
      assert.ok(
        publicMethods(contracts[name]).includes(fn),
        `${name}.${fn} no existe`,
      );
  }
});

for (const [name, contract] of Object.entries(contracts)) {
  for (const fn of publicMethods(contract)) {
    const isRead = READ_ONLY[name].includes(fn);
    test(`${name}.${fn}: Org5 ${isRead ? "puede leer" : "NO puede escribir"}`, async () => {
      const ctx = makeCtx({ msp: "Org5MSP" });
      let err = null;
      try {
        await contract[fn](ctx, "E1", "C1", "x", "x", "x");
      } catch (e) {
        err = e;
      }
      if (isRead) {
        assert.ok(
          !err || !err.message.startsWith("FORBIDDEN:"),
          `Org5 debería poder leer: ${err && err.message}`,
        );
      } else {
        assert.ok(
          err && err.message.startsWith("FORBIDDEN:"),
          `Org5 debería recibir FORBIDDEN y recibió: ${err ? err.message : "éxito"}`,
        );
      }
      assert.strictEqual(
        ctx.stub.state.size,
        0,
        "Org5 no debe modificar el estado",
      );
    });
  }
}
