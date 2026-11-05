"use strict";
const { Contract } = require("fabric-contract-api");
const U = require("../util");

const TOKEN_TTL_SECONDS = 300; // vigencia de la "reserva" de firma ciega (5 min)
const MAX_BATCH = 500;
const VS = Object.freeze({
  ELIGIBLE: "ELIGIBLE",
  ISSUED: "ISSUED",
  VOTED: "VOTED",
  NOT_FOUND: "NOT_FOUND",
});

/**
 * Chaincode `voters`  |  Política: AND('Org1MSP.peer','Org2MSP.peer')
 * Padrón por elección. Solo guarda voterHash = HMAC-SHA256(secreto del backend, id del votante), nunca datos personales.
 *   ELIGIBLE --IssueToken--> ISSUED --(expira)--> ISSUED (re-emisible) --MarkVoted--> VOTED
 */
class Voters extends Contract {
  constructor() {
    super("Voters");
  }

  _key(ctx, electionId, voterHash) {
    return ctx.stub.createCompositeKey("voter", [electionId, voterHash]);
  }

  _parseHashes(json) {
    let arr;
    try {
      arr = JSON.parse(json);
    } catch (e) {
      arr = null;
    }
    if (!Array.isArray(arr) || arr.length === 0 || arr.length > MAX_BATCH) {
      U.fail(
        "INVALID_ARGUMENT",
        `voterHashesJson debe ser un arreglo JSON de 1 a ${MAX_BATCH} hashes`,
      );
    }
    arr.forEach((h) => U.assertHex64(h, "voterHash"));
    return [...new Set(arr)];
  }

  /** 8. Cargar padrón (por lotes). Solo con la elección en CREATED. Idempotente: los ya cargados se omiten. */
  async RegisterVoters(ctx, electionId, voterHashesJson) {
    U.requireMsp(ctx, U.ADMINS);
    U.assertId(electionId, "electionId");
    const hashes = this._parseHashes(voterHashesJson);
    const election = await U.getElection(ctx, electionId);
    if (election.status !== U.STATES.CREATED) {
      U.fail(
        "INVALID_STATE",
        `El padrón solo se carga con la elección en ${U.STATES.CREATED} (actual: ${election.status})`,
      );
    }
    const now = U.txTime(ctx);
    let inserted = 0;
    for (const voterHash of hashes) {
      const key = this._key(ctx, electionId, voterHash);
      if (await U.readJson(ctx, key)) continue;
      await U.putJson(ctx, key, {
        docType: "voter",
        electionId,
        voterHash,
        status: VS.ELIGIBLE,
        issuedCount: 0,
        tokenExpiresAt: null,
        registeredAt: now,
      });
      inserted += 1;
    }
    return JSON.stringify({
      electionId,
      received: hashes.length,
      inserted,
      skipped: hashes.length - inserted,
    });
  }

  /** 7. Consultar si alguien ya votó / si puede pedir firma. Lo usa el backend antes de firmar. */
  async GetVoterStatus(ctx, electionId, voterHash) {
    U.assertId(electionId, "electionId");
    U.assertHex64(voterHash, "voterHash");
    const v = await U.readJson(ctx, this._key(ctx, electionId, voterHash));
    if (!v)
      return JSON.stringify({
        electionId,
        voterHash,
        status: VS.NOT_FOUND,
        tokenActive: false,
        canIssueToken: false,
      });
    const tokenActive =
      v.status === VS.ISSUED && U.txMillis(ctx) < Date.parse(v.tokenExpiresAt);
    return JSON.stringify({
      electionId,
      voterHash,
      status: v.status,
      tokenActive,
      tokenExpiresAt: v.tokenExpiresAt,
      canIssueToken:
        v.status === VS.ELIGIBLE || (v.status === VS.ISSUED && !tokenActive),
    });
  }

  /**
   * Reserva la emisión de UNA firma ciega. Si ya hay una vigente se rechaza; al expirar se puede emitir otra.
   * Endorsement de dos orgs (Org1+Org2) por cada emisión.
   */
  async IssueToken(ctx, electionId, voterHash) {
    U.requireMsp(ctx, U.BACKEND);
    U.assertId(electionId, "electionId");
    U.assertHex64(voterHash, "voterHash");

    const election = await U.getElection(ctx, electionId);
    if (election.status !== U.STATES.ACTIVE)
      U.fail("ELECTION_NOT_ACTIVE", `La elección está ${election.status}`);
    const now = U.txMillis(ctx);
    U.assertInWindow(election, now);

    const key = this._key(ctx, electionId, voterHash);
    const v = await U.readJson(ctx, key);
    if (!v)
      U.fail("NOT_IN_ROLL", "El votante no está en el padrón de esta elección");
    if (v.status === VS.VOTED)
      U.fail("ALREADY_VOTED", "El votante ya votó en esta elección");
    if (v.status === VS.ISSUED && now < Date.parse(v.tokenExpiresAt)) {
      U.fail(
        "TOKEN_ACTIVE",
        `Ya existe una firma vigente; podrá solicitar otra desde ${v.tokenExpiresAt}`,
      );
    }

    v.status = VS.ISSUED;
    v.tokenExpiresAt = new Date(
      Math.min(now + TOKEN_TTL_SECONDS * 1000, Date.parse(election.endDate)),
    ).toISOString();
    v.issuedCount += 1;
    v.lastIssuedAt = U.txTime(ctx);
    await U.putJson(ctx, key, v);
    return JSON.stringify({
      electionId,
      tokenExpiresAt: v.tokenExpiresAt,
      issuedCount: v.issuedCount,
    });
  }

  async _markMany(ctx, electionId, hashes) {
    U.requireMsp(ctx, U.BACKEND);
    U.assertId(electionId, "electionId");
    const election = await U.getElection(ctx, electionId);
    // Se permite CLOSED: las marcas se envían diferidas/en lote y pueden llegar tras el cierre.
    if (![U.STATES.ACTIVE, U.STATES.CLOSED].includes(election.status)) {
      U.fail(
        "ELECTION_NOT_ACTIVE",
        `No se puede marcar votantes con la elección en ${election.status}`,
      );
    }
    const now = U.txTime(ctx);
    const res = { electionId, marked: 0, alreadyVoted: 0, rejected: [] };
    for (const voterHash of hashes) {
      const key = this._key(ctx, electionId, voterHash);
      const v = await U.readJson(ctx, key);
      if (!v) res.rejected.push({ voterHash, reason: "NOT_IN_ROLL" });
      else if (v.status === VS.VOTED) res.alreadyVoted += 1;
      else if (v.status !== VS.ISSUED)
        res.rejected.push({ voterHash, reason: "NO_TOKEN_ISSUED" });
      else {
        v.status = VS.VOTED;
        v.votedAt = now;
        await U.putJson(ctx, key, v);
        res.marked += 1;
      }
    }
    return res;
  }

  /** 8. Marcar que el votante ya votó (una sola persona). Idempotente si ya estaba marcado. */
  async MarkVoted(ctx, electionId, voterHash) {
    U.requireMsp(ctx, U.BACKEND);
    U.assertHex64(voterHash, "voterHash");
    const res = await this._markMany(ctx, electionId, [voterHash]);
    if (res.rejected.length)
      U.fail(
        res.rejected[0].reason,
        'No se pudo marcar al votante como "ya votó"',
      );
    return JSON.stringify(res);
  }

  /** Igual que MarkVoted pero en lote (recomendado: rompe la correlación por tiempos con CastVote). */
  async MarkVotedBatch(ctx, electionId, voterHashesJson) {
    U.requireMsp(ctx, U.BACKEND);
    return JSON.stringify(
      await this._markMany(ctx, electionId, this._parseHashes(voterHashesJson)),
    );
  }
}
module.exports = Voters;
