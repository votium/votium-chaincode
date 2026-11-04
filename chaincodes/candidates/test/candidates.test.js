'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Candidates = require('../lib/candidates');
const { makeCtx, ok, notFound, rejects } = require('./helpers');

function setup(status = 'CREATED') {
  const ctx = makeCtx();
  ctx.stub.chaincodes.elections = ([fn, id]) => {
    assert.strictEqual(fn, 'Elections:GetElection'); // nombre exacto del contrato remoto
    return id === 'E1' ? ok({ electionId: 'E1', status }) : notFound('no existe');
  };
  return ctx;
}

test('RegisterCandidate relaciona el candidato con la elección', async () => {
  const ctx = setup();
  const c = JSON.parse(await new Candidates().RegisterCandidate(ctx, 'E1', 'C1', 'Ana Pérez'));
  assert.deepStrictEqual([c.electionId, c.candidateId, c.name, c.registeredBy], ['E1', 'C1', 'Ana Pérez', 'Org1MSP']);
  assert.strictEqual(JSON.parse(await new Candidates().GetCandidate(ctx, 'E1', 'C1')).name, 'Ana Pérez');
});

test('Rechaza elección inexistente o fuera de CREATED', async () => {
  await rejects(new Candidates().RegisterCandidate(setup(), 'NOPE', 'C1', 'x'), 'NOT_FOUND');
  await rejects(new Candidates().RegisterCandidate(setup('ACTIVE'), 'E1', 'C1', 'x'), 'INVALID_STATE');
});

test('Rechaza duplicados y MSP sin permiso', async () => {
  const ctx = setup();
  const c = new Candidates();
  await c.RegisterCandidate(ctx, 'E1', 'C1', 'Ana');
  await rejects(c.RegisterCandidate(ctx, 'E1', 'C1', 'Ana'), 'ALREADY_EXISTS');
  for (const msp of ['Org3MSP', 'Org4MSP', 'Org5MSP']) {
    await rejects(c.RegisterCandidate(ctx.as(msp), 'E1', 'C2', 'x'), 'FORBIDDEN');
  }
});

test('ListCandidates separa por elección', async () => {
  const ctx = setup();
  ctx.stub.chaincodes.elections = ([, id]) => ok({ electionId: id, status: 'CREATED' });
  const c = new Candidates();
  await c.RegisterCandidate(ctx, 'E1', 'C1', 'Ana');
  await c.RegisterCandidate(ctx, 'E1', 'C2', 'Luis');
  await c.RegisterCandidate(ctx, 'E2', 'C1', 'Otra');
  assert.strictEqual(JSON.parse(await c.ListCandidates(ctx, 'E1')).length, 2);
  assert.strictEqual(JSON.parse(await c.ListCandidates(ctx, 'E2')).length, 1);
  await rejects(c.GetCandidate(ctx, 'E1', 'C9'), 'NOT_FOUND');
});
