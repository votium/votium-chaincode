'use strict';
const { Contract } = require('fabric-contract-api');
const U = require('../util');

/** Chaincode `candidates`  |  Política: AND('Org1MSP.peer','Org2MSP.peer') */
class Candidates extends Contract {
  constructor() { super('Candidates'); }

  _key(ctx, electionId, candidateId) {
    return ctx.stub.createCompositeKey('candidate', [electionId, candidateId]);
  }

  /** 9. Registrar candidato en una elección (solo mientras la elección está CREATED). */
  async RegisterCandidate(ctx, electionId, candidateId, name) {
    const msp = U.requireMsp(ctx, U.ADMINS);
    U.assertId(electionId, 'electionId');
    U.assertId(candidateId, 'candidateId');
    const cleanName = U.assertText(name, 'name');

    const election = await U.getElection(ctx, electionId);
    if (election.status !== U.STATES.CREATED) {
      U.fail('INVALID_STATE', `Solo se registran candidatos con la elección en ${U.STATES.CREATED} (actual: ${election.status})`);
    }
    const key = this._key(ctx, electionId, candidateId);
    if (await U.readJson(ctx, key)) U.fail('ALREADY_EXISTS', `El candidato ${candidateId} ya está registrado`);

    const c = { docType: 'candidate', electionId, candidateId, name: cleanName, registeredBy: msp, registeredAt: U.txTime(ctx) };
    await U.putJson(ctx, key, c);
    return JSON.stringify(c);
  }

  async GetCandidate(ctx, electionId, candidateId) {
    U.assertId(electionId, 'electionId');
    U.assertId(candidateId, 'candidateId');
    const c = await U.readJson(ctx, this._key(ctx, electionId, candidateId));
    if (!c) U.fail('NOT_FOUND', `El candidato ${candidateId} no existe en la elección ${electionId}`);
    return JSON.stringify(c);
  }

  async ListCandidates(ctx, electionId) {
    U.assertId(electionId, 'electionId');
    const it = await ctx.stub.getStateByPartialCompositeKey('candidate', [electionId]);
    return JSON.stringify(await U.collect(it));
  }
}
module.exports = Candidates;
