"use strict";
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const Voting = require("../lib/voting");
const U = require("../util");
const { makeCtx, ok, notFound, rejects } = require("./helpers");

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const PEM = publicKey.export({ type: "spki", format: "pem" });
const N = (ch) => ch.repeat(64);

// Firma RSASSA-PSS/SHA-384/salt 48 == firma des-cegada de RSABSSA-SHA384-PSS (RFC 9474)
const sign = (electionId, nullifier, key = privateKey) =>
  crypto
    .sign("sha384", Buffer.from(U.tokenMessage(electionId, nullifier)), {
      key,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 48,
    })
    .toString("base64");

function setup(status = "ACTIVE", now = "2026-11-10T14:00:00Z") {
  const ctx = makeCtx({ now });
  ctx.state = { status };
  ctx.stub.chaincodes.elections = () =>
    ok({
      electionId: "E1",
      status: ctx.state.status,
      signingPublicKey: PEM,
      startDate: "2026-11-10T13:00:00.000Z",
      endDate: "2026-11-10T23:00:00.000Z",
    });
  ctx.stub.chaincodes.candidates = ([fn, , cid]) => {
    if (fn === "Candidates:GetCandidate")
      return ["C1", "C2"].includes(cid)
        ? ok({ candidateId: cid })
        : notFound("no existe");
    if (fn === "Candidates:ListCandidates")
      return ok([
        { candidateId: "C1", name: "Ana" },
        { candidateId: "C2", name: "Luis" },
        { candidateId: "C3", name: "Sin votos" },
      ]);
    return notFound("fn desconocida");
  };
  return ctx;
}
const vote = (ctx, cid, n, sig) =>
  new Voting().CastVote(
    ctx,
    "E1",
    cid,
    n,
    sig === undefined ? sign("E1", n) : sig,
  );

test("CastVote guarda el voto sin información del votante", async () => {
  const ctx = setup();
  const r = JSON.parse(await vote(ctx, "C1", N("1")));
  assert.strictEqual(r.accepted, true);
  const stored = [...ctx.stub.state.values()].map((b) =>
    JSON.parse(b.toString()),
  );
  assert.deepStrictEqual(Object.keys(stored[0]).sort(), [
    "candidateId",
    "docType",
    "electionId",
    "nullifier",
    "signature",
  ]);
});

test("CastVote rechaza firma inválida (otra llave, otro mensaje, basura)", async () => {
  const ctx = setup();
  const other = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  }).privateKey;
  await rejects(
    vote(ctx, "C1", N("1"), sign("E1", N("1"), other)),
    "INVALID_SIGNATURE",
  );
  await rejects(
    vote(ctx, "C1", N("1"), sign("E1", N("2"))),
    "INVALID_SIGNATURE",
  ); // firma de otro nullifier
  await rejects(
    vote(ctx, "C1", N("1"), sign("E2", N("1"))),
    "INVALID_SIGNATURE",
  ); // firma de otra elección
  await rejects(vote(ctx, "C1", N("1"), "!!!"), "INVALID_SIGNATURE");
});

test("CastVote rechaza nullifier repetido (doble voto)", async () => {
  const ctx = setup();
  await vote(ctx, "C1", N("1"));
  await rejects(vote(ctx, "C2", N("1")), "NULLIFIER_USED");
});

test("CastVote valida elección activa, fechas, candidato y MSP", async () => {
  const ctx = setup();
  await rejects(vote(ctx, "C9", N("1")), "NOT_FOUND");
  await rejects(vote(ctx, "C1", "xyz", "x"), "INVALID_ARGUMENT");
  await rejects(vote(ctx.as("Org5MSP"), "C1", N("1")), "FORBIDDEN");
  await rejects(
    vote(ctx.at("2026-11-10T12:00:00Z"), "C1", N("1")),
    "OUT_OF_WINDOW",
  );
  await rejects(
    vote(ctx.at("2026-11-10T23:00:01Z"), "C1", N("1")),
    "OUT_OF_WINDOW",
  );
  ctx.state.status = "CREATED";
  await rejects(
    vote(ctx.at("2026-11-10T14:00:00Z"), "C1", N("1")),
    "ELECTION_NOT_ACTIVE",
  );
});

test("Resultados ocultos mientras la elección está ACTIVE", async () => {
  const ctx = setup();
  await vote(ctx, "C1", N("1"));
  await rejects(
    new Voting().GetVotesByElection(ctx, "E1"),
    "RESULTS_NOT_AVAILABLE",
  );
  await rejects(new Voting().GetTally(ctx, "E1"), "RESULTS_NOT_AVAILABLE");
});

test("GetVotesByElection pagina y GetTally cuenta (incluye 0 votos)", async () => {
  const ctx = setup();
  const c = new Voting();
  for (const [cid, n] of [
    ["C1", "1"],
    ["C1", "2"],
    ["C2", "3"],
    ["C1", "4"],
    ["C2", "5"],
  ])
    await vote(ctx, cid, N(n));
  ctx.state.status = "CLOSED";
  ctx.at("2026-11-11T00:00:00Z");

  const p1 = JSON.parse(
    await c.GetVotesByElection(ctx.as("Org5MSP"), "E1", "2", ""),
  );
  assert.strictEqual(p1.count, 2);
  assert.strictEqual(p1.hasMore, true);
  const p2 = JSON.parse(
    await c.GetVotesByElection(ctx, "E1", "2", p1.nextBookmark),
  );
  const p3 = JSON.parse(
    await c.GetVotesByElection(ctx, "E1", "2", p2.nextBookmark),
  );
  assert.strictEqual(p3.count, 1);
  assert.strictEqual(p3.hasMore, false);
  assert.strictEqual(
    new Set([...p1.votes, ...p2.votes, ...p3.votes].map((v) => v.nullifier))
      .size,
    5,
  );

  const t = JSON.parse(await c.GetTally(ctx, "E1"));
  assert.strictEqual(t.total, 5);
  assert.deepStrictEqual(
    t.results.map((r) => r.votes),
    [3, 2, 0],
  );
});

test("GetLiveTally muestra el avance mientras la elección está ACTIVE", async () => {
  const ctx = setup();
  const c = new Voting();
  await vote(ctx, "C1", N("1"));
  await vote(ctx, "C1", N("2"));
  await vote(ctx, "C2", N("3"));

  const t = JSON.parse(await c.GetLiveTally(ctx.as("Org5MSP"), "E1")); // el auditor puede leer
  assert.strictEqual(t.isFinal, false);
  assert.strictEqual(t.total, 3);
  assert.deepStrictEqual(
    t.results.map((r) => r.votes),
    [2, 1, 0],
  );

  await rejects(c.GetTally(ctx, "E1"), "RESULTS_NOT_AVAILABLE"); // el oficial sigue oculto

  ctx.state.status = "CLOSED";
  assert.strictEqual(JSON.parse(await c.GetLiveTally(ctx, "E1")).isFinal, true);
  ctx.state.status = "CREATED";
  await rejects(c.GetLiveTally(ctx, "E1"), "INVALID_STATE");
});
