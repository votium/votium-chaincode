'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Elections = require('../lib/elections');
const { makeCtx, rejects } = require('./helpers');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = publicKey.export({ type: 'spki', format: 'pem' });
const START = '2026-11-10T08:00:00-05:00'; // 13:00Z
const END = '2026-11-10T18:00:00-05:00';   // 23:00Z

const create = (ctx, id = 'E1') => new Elections().CreateElection(ctx, id, 'Rector 2026', START, END, PEM);
const parse = (s) => JSON.parse(s);

test('CreateElection guarda la elección en CREATED', async () => {
  const ctx = makeCtx({ now: '2026-11-01T00:00:00Z' });
  const e = parse(await create(ctx));
  assert.strictEqual(e.status, 'CREATED');
  assert.strictEqual(e.startDate, '2026-11-10T13:00:00.000Z');
  assert.strictEqual(e.timeline.createdAt, '2026-11-01T00:00:00.000Z');
  assert.strictEqual(ctx.stub.events[0].name, 'ElectionStatusChanged');
});

test('CreateElection valida argumentos', async () => {
  const c = new Elections();
  const ctx = makeCtx();
  await rejects(c.CreateElection(ctx, 'bad id!', 'n', START, END, PEM), 'INVALID_ARGUMENT');
  await rejects(c.CreateElection(ctx, 'E1', '  ', START, END, PEM), 'INVALID_ARGUMENT');
  await rejects(c.CreateElection(ctx, 'E1', 'n', '2026-11-10', END, PEM), 'INVALID_ARGUMENT');
  await rejects(c.CreateElection(ctx, 'E1', 'n', END, START, PEM), 'INVALID_ARGUMENT');
  await rejects(c.CreateElection(ctx, 'E1', 'n', START, END, 'no-es-pem'), 'INVALID_ARGUMENT');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  await rejects(c.CreateElection(ctx, 'E1', 'n', START, END, priv), 'INVALID_ARGUMENT');
});

test('CreateElection rechaza duplicados', async () => {
  const ctx = makeCtx();
  await create(ctx);
  await rejects(create(ctx), 'ALREADY_EXISTS');
});

test('Solo Org1/Org2 escriben; Org3, Org4 y Org5 (auditor) no', async () => {
  const ctx = makeCtx();
  await create(ctx);
  for (const msp of ['Org3MSP', 'Org4MSP', 'Org5MSP']) {
    await rejects(create(ctx.as(msp), 'E2'), 'FORBIDDEN');
    await rejects(new Elections().CancelElection(ctx.as(msp), 'E1'), 'FORBIDDEN');
  }
  // Org5 sí puede leer
  assert.ok(parse(await new Elections().GetElection(ctx.as('Org5MSP'), 'E1')));
});

test('StartElection exige fecha dentro del rango', async () => {
  const c = new Elections();
  const ctx = makeCtx({ now: '2026-11-01T00:00:00Z' });
  await create(ctx);
  await rejects(c.StartElection(ctx, 'E1'), 'OUT_OF_WINDOW');               // antes
  await rejects(c.StartElection(ctx.at('2026-11-11T00:00:00Z'), 'E1'), 'OUT_OF_WINDOW'); // después
  const e = parse(await c.StartElection(ctx.at('2026-11-10T14:00:00Z'), 'E1'));
  assert.strictEqual(e.status, 'ACTIVE');
  await rejects(c.StartElection(ctx, 'E1'), 'INVALID_STATE');               // ya iniciada
});

test('CancelElection solo desde CREATED', async () => {
  const c = new Elections();
  const ctx = makeCtx({ now: '2026-11-01T00:00:00Z' });
  await create(ctx, 'A');
  await create(ctx, 'B');
  assert.strictEqual(parse(await c.CancelElection(ctx, 'A')).status, 'CANCELED');
  await c.StartElection(ctx.at('2026-11-10T14:00:00Z'), 'B');
  await rejects(c.CancelElection(ctx, 'B'), 'INVALID_STATE');
  await rejects(c.StartElection(ctx, 'A'), 'INVALID_STATE'); // una cancelada no inicia
});

test('CloseElection valida estado y fecha de fin', async () => {
  const c = new Elections();
  const ctx = makeCtx({ now: '2026-11-10T14:00:00Z' });
  await create(ctx);
  await rejects(c.CloseElection(ctx, 'E1'), 'INVALID_STATE'); // aún CREATED
  await c.StartElection(ctx, 'E1');
  await rejects(c.CloseElection(ctx.at('2026-11-10T20:00:00Z'), 'E1'), 'OUT_OF_WINDOW'); // antes del fin
  assert.strictEqual(parse(await c.CloseElection(ctx.at('2026-11-10T23:00:00Z'), 'E1')).status, 'CLOSED');
});

test('PublishElection solo desde CLOSED', async () => {
  const c = new Elections();
  const ctx = makeCtx({ now: '2026-11-10T14:00:00Z' });
  await create(ctx);
  await c.StartElection(ctx, 'E1');
  await rejects(c.PublishElection(ctx, 'E1'), 'INVALID_STATE');
  await c.CloseElection(ctx.at('2026-11-10T23:30:00Z'), 'E1');
  assert.strictEqual(parse(await c.PublishElection(ctx, 'E1')).status, 'PUBLISHED');
});

test('GetElection / ListElections', async () => {
  const c = new Elections();
  const ctx = makeCtx();
  await create(ctx, 'A');
  await create(ctx, 'B');
  await rejects(c.GetElection(ctx, 'ZZZ'), 'NOT_FOUND');
  assert.strictEqual(parse(await c.ListElections(ctx)).length, 2);
});
