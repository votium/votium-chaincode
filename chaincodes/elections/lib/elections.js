'use strict';
const { Contract } = require('fabric-contract-api');
const U = require('../util');
const { STATES } = U;

/**
 * Chaincode `elections`  |  Política: AND('Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')
 *
 *   CREATED --> ACTIVE --> CLOSED --> PUBLISHED
 *      └──> CANCELED   (solo desde CREATED)
 */
class Elections extends Contract {
  constructor() { super('Elections'); }

  _key(ctx, electionId) { return ctx.stub.createCompositeKey('election', [electionId]); }

  async _load(ctx, electionId) {
    const e = await U.readJson(ctx, this._key(ctx, electionId));
    if (!e) U.fail('NOT_FOUND', `La elección ${electionId} no existe`);
    return e;
  }

  async _change(ctx, electionId, { from, to, stamp, check }) {
    const msp = U.requireMsp(ctx, U.ADMINS);
    U.assertId(electionId, 'electionId');
    const e = await this._load(ctx, electionId);
    if (!from.includes(e.status)) {
      U.fail('INVALID_STATE', `No se puede pasar de ${e.status} a ${to}; se requiere estado ${from.join(' o ')}`);
    }
    if (check) check(e, U.txMillis(ctx));
    e.status = to;
    e.timeline[stamp] = U.txTime(ctx);
    e.updatedBy = msp;
    await U.putJson(ctx, this._key(ctx, electionId), e);
    U.emit(ctx, 'ElectionStatusChanged', { electionId, status: to });
    return JSON.stringify(e);
  }

  /** 1. Crear. signingPublicKey = llave pública RSA (PEM) con la que se verifican las firmas ciegas. */
  async CreateElection(ctx, electionId, name, startDate, endDate, signingPublicKey) {
    const msp = U.requireMsp(ctx, U.ADMINS);
    U.assertId(electionId, 'electionId');
    const cleanName = U.assertText(name, 'name');
    const start = U.parseDate(startDate, 'startDate');
    const end = U.parseDate(endDate, 'endDate');
    if (Date.parse(start) >= Date.parse(end)) U.fail('INVALID_ARGUMENT', 'startDate debe ser anterior a endDate');
    const pem = U.assertRsaPublicKey(signingPublicKey);

    const key = this._key(ctx, electionId);
    if (await U.readJson(ctx, key)) U.fail('ALREADY_EXISTS', `La elección ${electionId} ya existe`);

    const now = U.txTime(ctx);
    const e = {
      docType: 'election',
      electionId,
      name: cleanName,
      startDate: start,
      endDate: end,
      status: STATES.CREATED,
      signingPublicKey: pem,
      createdBy: msp,
      updatedBy: msp,
      timeline: { createdAt: now },
    };
    await U.putJson(ctx, key, e);
    U.emit(ctx, 'ElectionStatusChanged', { electionId, status: e.status });
    return JSON.stringify(e);
  }

  /** 2. Iniciar: desde CREATED y con la fecha de la tx dentro de [startDate, endDate]. */
  async StartElection(ctx, electionId) {
    return this._change(ctx, electionId, {
      from: [STATES.CREATED], to: STATES.ACTIVE, stamp: 'startedAt',
      check: (e, now) => U.assertInWindow(e, now),
    });
  }

  /** 3. Cancelar: solo desde CREATED. */
  async CancelElection(ctx, electionId) {
    return this._change(ctx, electionId, { from: [STATES.CREATED], to: STATES.CANCELED, stamp: 'canceledAt' });
  }

  /** 4. Cerrar: desde ACTIVE y con la fecha de la tx >= endDate. */
  async CloseElection(ctx, electionId) {
    return this._change(ctx, electionId, {
      from: [STATES.ACTIVE], to: STATES.CLOSED, stamp: 'closedAt',
      check: (e, now) => {
        if (now < Date.parse(e.endDate)) U.fail('OUT_OF_WINDOW', `La elección termina el ${e.endDate}; aún no se puede cerrar`);
      },
    });
  }

  /** 5. Publicar resultados: solo desde CLOSED. */
  async PublishElection(ctx, electionId) {
    return this._change(ctx, electionId, { from: [STATES.CLOSED], to: STATES.PUBLISHED, stamp: 'publishedAt' });
  }

  async GetElection(ctx, electionId) {
    U.assertId(electionId, 'electionId');
    return JSON.stringify(await this._load(ctx, electionId));
  }

  async ListElections(ctx) {
    const it = await ctx.stub.getStateByPartialCompositeKey('election', []);
    return JSON.stringify(await U.collect(it));
  }
}
module.exports = Elections;
