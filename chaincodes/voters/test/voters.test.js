'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Voters = require('../lib/voters');
const { makeCtx, ok, rejects } = require('./helpers');

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const election = { electionId: 'E1', status: 'CREATED', startDate: '2026-11-10T13:00:00.000Z', endDate: '2026-11-10T23:00:00.000Z' };

function setup(status = 'CREATED', now = '2026-11-10T14:00:00Z') {
  const ctx = makeCtx({ now });
  ctx.state = { status };
  ctx.stub.chaincodes.elections = () => ok({ ...election, status: ctx.state.status });
  return ctx;
}
const j = (s) => JSON.parse(s);

test('RegisterVoters carga el padrón e ignora repetidos', async () => {
  const ctx = setup();
  const c = new Voters();
  assert.deepStrictEqual(j(await c.RegisterVoters(ctx, 'E1', JSON.stringify([H1, H2, H1]))),
    { electionId: 'E1', received: 2, inserted: 2, skipped: 0 });
  assert.strictEqual(j(await c.RegisterVoters(ctx, 'E1', JSON.stringify([H2, H3]))).inserted, 1);
  assert.strictEqual(j(await c.GetVoterStatus(ctx, 'E1', H1)).status, 'ELIGIBLE');
  assert.strictEqual(j(await c.GetVoterStatus(ctx, 'E1', 'd'.repeat(64))).status, 'NOT_FOUND');
});

test('RegisterVoters valida entrada, estado y MSP', async () => {
  const c = new Voters();
  const ctx = setup();
  await rejects(c.RegisterVoters(ctx, 'E1', 'no-json'), 'INVALID_ARGUMENT');
  await rejects(c.RegisterVoters(ctx, 'E1', '[]'), 'INVALID_ARGUMENT');
  await rejects(c.RegisterVoters(ctx, 'E1', JSON.stringify(['12345678'])), 'INVALID_ARGUMENT'); // dato personal / no es HMAC
  await rejects(c.RegisterVoters(ctx, 'E1', JSON.stringify(Array(501).fill(H1))), 'INVALID_ARGUMENT');
  await rejects(c.RegisterVoters(ctx.as('Org5MSP'), 'E1', JSON.stringify([H1])), 'FORBIDDEN');
  ctx.state.status = 'ACTIVE';
  await rejects(c.RegisterVoters(ctx, 'E1', JSON.stringify([H1])), 'INVALID_STATE');
});

async function activeWithVoter() {
  const ctx = setup();
  const c = new Voters();
  await c.RegisterVoters(ctx, 'E1', JSON.stringify([H1, H2]));
  ctx.state.status = 'ACTIVE';
  return { ctx, c };
}

test('IssueToken: una sola firma vigente; al expirar se puede emitir otra', async () => {
  const { ctx, c } = await activeWithVoter();
  const first = j(await c.IssueToken(ctx, 'E1', H1));
  assert.strictEqual(first.tokenExpiresAt, '2026-11-10T14:05:00.000Z');
  assert.strictEqual(j(await c.GetVoterStatus(ctx, 'E1', H1)).canIssueToken, false);

  await rejects(c.IssueToken(ctx.at('2026-11-10T14:04:59Z'), 'E1', H1), 'TOKEN_ACTIVE'); // nunca 2 a la vez

  const st = j(await c.GetVoterStatus(ctx.at('2026-11-10T14:05:00Z'), 'E1', H1));
  assert.strictEqual(st.canIssueToken, true); // expirada: puede pedir otra
  const second = j(await c.IssueToken(ctx, 'E1', H1));
  assert.strictEqual(second.issuedCount, 2);
});

test('IssueToken valida padrón, estado, ventana y MSP', async () => {
  const { ctx, c } = await activeWithVoter();
  await rejects(c.IssueToken(ctx, 'E1', 'd'.repeat(64)), 'NOT_IN_ROLL');
  await rejects(c.IssueToken(ctx.as('Org3MSP'), 'E1', H1), 'FORBIDDEN');
  await rejects(c.IssueToken(ctx.at('2026-11-11T00:00:00Z'), 'E1', H1), 'OUT_OF_WINDOW');
  ctx.state.status = 'CLOSED';
  await rejects(c.IssueToken(ctx.at('2026-11-10T14:00:00Z'), 'E1', H1), 'ELECTION_NOT_ACTIVE');
});

test('La firma no vence después del cierre de la elección', async () => {
  const { ctx, c } = await activeWithVoter();
  const r = j(await c.IssueToken(ctx.at('2026-11-10T22:58:00Z'), 'E1', H1));
  assert.strictEqual(r.tokenExpiresAt, '2026-11-10T23:00:00.000Z'); // recortada a endDate
});

test('MarkVoted marca VOTED, es idempotente y bloquea nuevas firmas', async () => {
  const { ctx, c } = await activeWithVoter();
  await rejects(c.MarkVoted(ctx, 'E1', H1), 'NO_TOKEN_ISSUED'); // nunca se emitió firma
  await c.IssueToken(ctx, 'E1', H1);
  assert.strictEqual(j(await c.MarkVoted(ctx, 'E1', H1)).marked, 1);
  assert.strictEqual(j(await c.MarkVoted(ctx, 'E1', H1)).alreadyVoted, 1);
  assert.strictEqual(j(await c.GetVoterStatus(ctx, 'E1', H1)).status, 'VOTED');
  await rejects(c.IssueToken(ctx.at('2026-11-10T20:00:00Z'), 'E1', H1), 'ALREADY_VOTED');
  await rejects(c.MarkVoted(ctx.as('Org2MSP'), 'E1', H1), 'FORBIDDEN');
});

test('MarkVotedBatch procesa mixtos y funciona tras el cierre', async () => {
  const { ctx, c } = await activeWithVoter();
  await c.IssueToken(ctx, 'E1', H1);
  ctx.state.status = 'CLOSED'; // el lote llega tarde
  const r = j(await c.MarkVotedBatch(ctx, 'E1', JSON.stringify([H1, H2, 'e'.repeat(64)])));
  assert.strictEqual(r.marked, 1);
  assert.deepStrictEqual(r.rejected.map((x) => x.reason).sort(), ['NOT_IN_ROLL', 'NO_TOKEN_ISSUED']);
  ctx.state.status = 'PUBLISHED';
  await rejects(c.MarkVotedBatch(ctx, 'E1', JSON.stringify([H1])), 'ELECTION_NOT_ACTIVE');
});

test('MarkVotedBatch escribe lo mismo sin importar el orden de claves leído (caché vs CouchDB)', async () => {
  const run = async (reorder) => {
    const { ctx, c } = await activeWithVoter();
    await c.IssueToken(ctx, 'E1', H1);
    const key = ctx.stub.createCompositeKey('voter', ['E1', H1]);
    if (reorder) { // CouchDB devuelve las claves en otro orden que la caché del peer
      const doc = JSON.parse(ctx.stub.state.get(key).toString());
      const rev = Object.fromEntries(Object.entries(doc).reverse());
      ctx.stub.state.set(key, Buffer.from(JSON.stringify(rev)));
    }
    await c.MarkVotedBatch(ctx, 'E1', JSON.stringify([H1]));
    return ctx.stub.state.get(key).toString();
  };
  assert.strictEqual(await run(false), await run(true));
});
