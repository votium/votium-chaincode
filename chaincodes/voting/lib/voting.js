"use strict";
const { Contract } = require("fabric-contract-api");
const U = require("../util");

const DEFAULT_PAGE = 200;
const MAX_PAGE = 1000;

/**
 * Chaincode `voting`  |  Política: OutOf(3,'Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')
 * El voto NO contiene ni referencia al votante: solo { candidatoId, nullifier, firma ciega }.
 */
class Voting extends Contract {
  constructor() {
    super("Voting");
  }

  _key(ctx, electionId, nullifier) {
    return ctx.stub.createCompositeKey("vote", [electionId, nullifier]);
  }

  _assertResultsVisible(election) {
    if (![U.STATES.CLOSED, U.STATES.PUBLISHED].includes(election.status)) {
      U.fail(
        "RESULTS_NOT_AVAILABLE",
        `Los votos solo se consultan con la elección CLOSED o PUBLISHED (actual: ${election.status})`,
      );
    }
  }

  async _countVotes(ctx, electionId, election) {
    const candidates = await U.listCandidates(ctx, electionId);
    const counts = new Map(candidates.map((c) => [c.candidateId, 0]));
    let total = 0;
    const it = await ctx.stub.getStateByPartialCompositeKey("vote", [
      electionId,
    ]);
    for (let r = await it.next(); !r.done; r = await it.next()) {
      const v = JSON.parse(r.value.value.toString());
      counts.set(v.candidateId, (counts.get(v.candidateId) || 0) + 1);
      total += 1;
    }
    await it.close();
    return {
      electionId,
      status: election.status,
      isFinal: election.status !== U.STATES.ACTIVE, // false = el conteo aún puede cambiar
      asOf: U.txTime(ctx),
      total,
      results: candidates.map((c) => ({
        candidateId: c.candidateId,
        name: c.name,
        votes: counts.get(c.candidateId),
      })),
    };
  }

  /**
   * 6. Registrar voto.
   *  - signature: firma ciega des-cegada (base64) sobre U.tokenMessage(electionId, nullifier)
   *  - nullifier: 32 bytes en hex (64 chars), único por votante y elección
   */
  async CastVote(ctx, electionId, candidateId, nullifier, signature) {
    U.requireMsp(ctx, U.BACKEND);
    U.assertId(electionId, "electionId");
    U.assertId(candidateId, "candidateId");
    U.assertHex64(nullifier, "nullifier");

    const election = await U.getElection(ctx, electionId);
    if (election.status !== U.STATES.ACTIVE)
      U.fail("ELECTION_NOT_ACTIVE", `La elección está ${election.status}`);
    U.assertInWindow(election, U.txMillis(ctx));

    await U.getCandidate(ctx, electionId, candidateId);

    if (
      !U.verifyTokenSignature(
        election.signingPublicKey,
        U.tokenMessage(electionId, nullifier),
        signature,
      )
    ) {
      U.fail(
        "INVALID_SIGNATURE",
        "La firma ciega no es válida para esta elección",
      );
    }

    const key = this._key(ctx, electionId, nullifier);
    if (await U.readJson(ctx, key))
      U.fail("NULLIFIER_USED", "Este token ya fue utilizado para votar");

    // Sin votedAt a propósito: no se aporta más información temporal que la inevitable del ledger.
    const vote = {
      docType: "vote",
      electionId,
      candidateId,
      nullifier,
      signature,
    };
    await U.putJson(ctx, key, vote);
    return JSON.stringify({ electionId, nullifier, accepted: true });
  }

  /** 10. Todos los votos de una elección (paginado). Solo CLOSED/PUBLISHED. Lectura: cualquier MSP (incl. Org5). */
  async GetVotesByElection(ctx, electionId, pageSize, bookmark) {
    U.assertId(electionId, "electionId");
    this._assertResultsVisible(await U.getElection(ctx, electionId));
    const size = Math.min(
      Math.max(parseInt(pageSize, 10) || DEFAULT_PAGE, 1),
      MAX_PAGE,
    );
    const { iterator, metadata } =
      await ctx.stub.getStateByPartialCompositeKeyWithPagination(
        "vote",
        [electionId],
        size,
        bookmark || "",
      );
    const votes = await U.collect(iterator);
    return JSON.stringify({
      electionId,
      count: votes.length,
      hasMore: votes.length === size,
      nextBookmark: metadata.bookmark || "",
      votes,
    });
  }

  /** Conteo por candidato (incluye candidatos con 0 votos). Solo CLOSED/PUBLISHED. */
  async GetTally(ctx, electionId) {
    U.assertId(electionId, "electionId");
    const election = await U.getElection(ctx, electionId);
    this._assertResultsVisible(election);
    const candidates = await U.listCandidates(ctx, electionId);
    const counts = new Map(candidates.map((c) => [c.candidateId, 0]));
    let total = 0;
    const it = await ctx.stub.getStateByPartialCompositeKey("vote", [
      electionId,
    ]);
    for (let r = await it.next(); !r.done; r = await it.next()) {
      const v = JSON.parse(r.value.value.toString());
      counts.set(v.candidateId, (counts.get(v.candidateId) || 0) + 1);
      total += 1;
    }
    await it.close();
    return JSON.stringify({
      electionId,
      status: election.status,
      total,
      results: candidates.map((c) => ({
        candidateId: c.candidateId,
        name: c.name,
        votes: counts.get(c.candidateId),
      })),
    });
  }
}
module.exports = Voting;
