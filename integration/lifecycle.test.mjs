// Ciclo completo con los 4 chaincodes conectados por sus nombres reales y una firma ciega RFC 9474 real
// (RSABSSA-SHA384-PSS-Deterministic) generada con @cloudflare/blindrsa-ts.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

const require = createRequire(import.meta.url);
const { FakeStub, makeCtx, ok } = require('../common/test-helpers');
const U = require('../common/util');

const names = ['elections', 'candidates', 'voters', 'voting'];
const contracts = {
  elections: new (require('../chaincodes/elections/lib/elections'))(),
  candidates: new (require('../chaincodes/candidates/lib/candidates'))(),
  voters: new (require('../chaincodes/voters/lib/voters'))(),
  voting: new (require('../chaincodes/voting/lib/voting'))(),
};
const stubs = Object.fromEntries(names.map((n) => [n, new FakeStub()]));
let clock = '2026-11-01T00:00:00Z';

function ctxFor(cc, msp) {
  const ctx = makeCtx({ msp, now: clock, stub: stubs[cc] });
  for (const callee of names) {
    stubs[cc].chaincodes[callee] = async ([fn, ...args]) => {
      try { return ok(await contracts[callee][fn.split(':')[1]](ctxFor(callee, msp), ...args)); }
      catch (e) { return { status: 500, message: e.message }; }
    };
  }
  return ctx;
}
const tx = async (cc, method, args, { msp = 'Org1MSP', at } = {}) => {
  if (at) clock = at;
  return JSON.parse(await contracts[cc][method](ctxFor(cc, msp), ...args));
};
const expectFail = async (p, code) => assert.rejects(p, (e) => e.message.startsWith(`${code}:`), `se esperaba ${code}`);

const hmac = (id) => crypto.createHmac('sha256', 'secreto-del-backend').update(id).digest('hex');
const nullifierOf = (secret, electionId) => crypto.createHash('sha256').update(`${secret}|${electionId}`).digest('hex');

test('ciclo completo de una elección', async () => {
  const suite = RSABSSA.SHA384.PSS.Deterministic();
  const { publicKey, privateKey } = await suite.generateKey({ publicExponent: Uint8Array.from([1, 0, 1]), modulusLength: 2048 });
  const spki = Buffer.from(await crypto.webcrypto.subtle.exportKey('spki', publicKey)).toString('base64');
  const pem = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;

  // --- Preparación (Org1 / Org2)
  await tx('elections', 'CreateElection', ['E1', 'Rector 2026', '2026-11-10T08:00:00-05:00', '2026-11-10T18:00:00-05:00', pem]);
  await tx('candidates', 'RegisterCandidate', ['E1', 'C1', 'Ana'], { msp: 'Org2MSP' });
  await tx('candidates', 'RegisterCandidate', ['E1', 'C2', 'Luis']);
  const [v1, v2, v3] = ['u1', 'u2', 'u3'].map(hmac);
  assert.strictEqual((await tx('voters', 'RegisterVoters', ['E1', JSON.stringify([v1, v2, v3])])).inserted, 3);
  await tx('elections', 'StartElection', ['E1'], { msp: 'Org2MSP', at: '2026-11-10T14:00:00Z' });

  // --- Un voto completo (flujo de 3 pasos)
  async function obtainToken(voterHash, secret) {
    const issued = await tx('voters', 'IssueToken', ['E1', voterHash]);              // paso 1 (backend → red)
    const nullifier = nullifierOf(secret, 'E1');
    const msg = new TextEncoder().encode(U.tokenMessage('E1', nullifier));
    const { blindedMsg, inv } = await suite.blind(publicKey, msg);                    // frontend ciega
    const blindSig = await suite.blindSign(privateKey, blindedMsg);                   // backend firma a ciegas
    const sig = await suite.finalize(publicKey, msg, blindSig, inv);                  // frontend des-ciega
    return { issued, nullifier, signature: Buffer.from(sig).toString('base64') };
  }

  const t1 = await obtainToken(v1, 's1');
  clock = '2026-11-10T14:01:00Z';
  assert.strictEqual((await tx('voting', 'CastVote', ['E1', 'C1', t1.nullifier, t1.signature])).accepted, true); // paso 2

  // --- Votante 2 pierde su firma: no puede pedir otra hasta que expire, y luego sí
  const t2a = await obtainToken(v2, 's2');
  await expectFail(tx('voters', 'IssueToken', ['E1', v2], { at: '2026-11-10T14:02:00Z' }), 'TOKEN_ACTIVE');
  clock = '2026-11-10T14:08:00Z';
  const st = await tx('voters', 'GetVoterStatus', ['E1', v2]);
  assert.strictEqual(st.canIssueToken, true);
  const t2c = await obtainToken(v2, 's2');
  assert.strictEqual(t2c.issued.issuedCount, 2);
  await tx('voting', 'CastVote', ['E1', 'C2', t2c.nullifier, t2c.signature]);
  // la firma vieja (misma identidad criptográfica) no permite votar otra vez
  await expectFail(tx('voting', 'CastVote', ['E1', 'C1', t2a.nullifier, t2a.signature]), 'NULLIFIER_USED');

  // --- Paso 3 diferido y en lote (mitiga correlación por tiempos)
  const batch = await tx('voters', 'MarkVotedBatch', ['E1', JSON.stringify([v2, v1])], { at: '2026-11-10T14:30:00Z' });
  assert.strictEqual(batch.marked, 2);
  await expectFail(tx('voters', 'IssueToken', ['E1', v1]), 'ALREADY_VOTED');
  assert.strictEqual((await tx('voters', 'GetVoterStatus', ['E1', v3])).status, 'ELIGIBLE');

  // --- Reglas de acceso
  await expectFail(tx('voting', 'CastVote', ['E1', 'C1', t1.nullifier, t1.signature], { msp: 'Org5MSP' }), 'FORBIDDEN');
  await expectFail(tx('voting', 'GetTally', ['E1'], { msp: 'Org5MSP' }), 'RESULTS_NOT_AVAILABLE');

  // --- Cierre, conteo (auditor Org5 solo lee) y publicación
  await expectFail(tx('elections', 'CloseElection', ['E1'], { at: '2026-11-10T20:00:00Z' }), 'OUT_OF_WINDOW');
  await tx('elections', 'CloseElection', ['E1'], { at: '2026-11-10T23:30:00Z' });
  const tally = await tx('voting', 'GetTally', ['E1'], { msp: 'Org5MSP' });
  assert.deepStrictEqual([tally.total, ...tally.results.map((r) => r.votes)], [2, 1, 1]);
  assert.strictEqual((await tx('voting', 'GetVotesByElection', ['E1', '10', ''], { msp: 'Org5MSP' })).count, 2);
  await tx('elections', 'PublishElection', ['E1']);

  // --- Anonimato: ningún dato del votante en `voting` y ningún nullifier en `voters`
  const dump = (cc) => [...stubs[cc].state.values()].map((b) => b.toString()).join('\n');
  for (const h of [v1, v2, v3]) assert.ok(!dump('voting').includes(h), 'voting no debe contener voterHash');
  for (const n of [t1.nullifier, t2c.nullifier]) assert.ok(!dump('voters').includes(n), 'voters no debe contener nullifier');
});
