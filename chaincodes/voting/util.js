'use strict';
/**
 * Utilidades compartidas por los 4 chaincodes.
 * FUENTE ÚNICA: common/util.js  ->  se copia a chaincodes/<cc>/util.js con scripts/sync-common.sh
 * (no editar las copias a mano; el CI falla si están desincronizadas).
 */
const crypto = require('crypto');

// ---------------------------------------------------------------- Identidades
const MSP = Object.freeze({
  ORG1: 'Org1MSP', // Secretaría General (opera el backend)
  ORG2: 'Org2MSP', // Vicerrectoría Académica
  ORG3: 'Org3MSP', // Representantes de Estudiantes
  ORG4: 'Org4MSP', // Representantes de Profesores
  ORG5: 'Org5MSP', // Auditor: SOLO LECTURA, nunca aparece en ninguna lista de escritura
});
const ADMINS = Object.freeze([MSP.ORG1, MSP.ORG2]); // acciones administrativas
const BACKEND = Object.freeze([MSP.ORG1]);          // acciones que dispara el backend de la app

// Nombres de chaincode EXACTOS como en el chaincode definition de la red.
const CC = Object.freeze({
  ELECTIONS: 'elections',
  CANDIDATES: 'candidates',
  VOTERS: 'voters',
  VOTING: 'voting',
});

const STATES = Object.freeze({
  CREATED: 'CREATED',
  ACTIVE: 'ACTIVE',
  CLOSED: 'CLOSED',
  PUBLISHED: 'PUBLISHED',
  CANCELED: 'CANCELED',
});

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

// ------------------------------------------------------------------- Errores
exports.fail = (code, msg) => { throw new Error(`${code}: ${msg}`); };

// -------------------------------------------------------------------- Acceso
exports.requireMsp = (ctx, allowed) => {
  const msp = ctx.clientIdentity.getMSPID();
  if (!allowed.includes(msp)) {
    exports.fail('FORBIDDEN', `El MSP ${msp} no tiene permiso para esta operación`);
  }
  return msp;
};

// --------------------------------------------------------------- Validaciones
exports.assertId = (value, label) => {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    exports.fail('INVALID_ARGUMENT', `${label} inválido: use de 1 a 64 caracteres [A-Za-z0-9_-]`);
  }
  return value;
};

exports.assertHex64 = (value, label) => {
  if (typeof value !== 'string' || !HEX64_RE.test(value)) {
    exports.fail('INVALID_ARGUMENT', `${label} debe ser hexadecimal en minúsculas de 64 caracteres (HMAC-SHA256)`);
  }
  return value;
};

exports.assertText = (value, label, max = 200) => {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max) exports.fail('INVALID_ARGUMENT', `${label} es obligatorio (máx. ${max} caracteres)`);
  return v;
};

// ------------------------------------------------------------------- Tiempo
// Siempre el timestamp de la transacción (determinista). NUNCA Date.now() en chaincode.
exports.txMillis = (ctx) => Number(ctx.stub.getTxTimestamp().seconds.toString()) * 1000;
exports.txTime = (ctx) => new Date(exports.txMillis(ctx)).toISOString();

exports.parseDate = (value, label) => {
  const re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  const ms = typeof value === 'string' && re.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) {
    exports.fail('INVALID_ARGUMENT', `${label} debe ser ISO-8601 con zona horaria (ej. 2026-11-10T08:00:00-05:00)`);
  }
  return new Date(ms).toISOString(); // se guarda normalizada en UTC
};

exports.assertInWindow = (election, nowMs) => {
  if (nowMs < Date.parse(election.startDate)) {
    exports.fail('OUT_OF_WINDOW', `La elección ${election.electionId} inicia el ${election.startDate}`);
  }
  if (nowMs > Date.parse(election.endDate)) {
    exports.fail('OUT_OF_WINDOW', `La elección ${election.electionId} terminó el ${election.endDate}`);
  }
};

// ------------------------------------------------------------------ Estado
// JSON con claves ordenadas. Con CouchDB, getState puede devolver el mismo documento con distinto
// orden de claves según el peer (caché del peer = orden original; CouchDB = orden alfabético).
// Sin esto, cada peer serializa distinto y el endorsement falla con "ProposalResponsePayloads do not match".
const sortKeys = (v) => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v === null || typeof v !== 'object' || v instanceof Date) return v;
  const out = {};
  for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
  return out;
};
exports.stringify = (obj) => JSON.stringify(sortKeys(obj));

exports.readJson = async (ctx, key) => {
  const b = await ctx.stub.getState(key);
  return b && b.length ? JSON.parse(b.toString()) : null;
};
exports.putJson = (ctx, key, obj) => ctx.stub.putState(key, Buffer.from(exports.stringify(obj)));

exports.collect = async (iter) => {
  const out = [];
  for (let r = await iter.next(); !r.done; r = await iter.next()) {
    out.push(JSON.parse(r.value.value.toString()));
  }
  await iter.close();
  return out;
};

// ------------------------------------------------- Llamadas entre chaincodes
// Solo LECTURA (mismo canal). Las escrituras de cada chaincode quedan bajo su propia política.
async function callJson(ctx, cc, fn, args, errMsg) {
  const res = await ctx.stub.invokeChaincode(cc, [fn, ...args]);
  if (res.status !== 200) exports.fail('NOT_FOUND', `${errMsg} (${res.message || `status ${res.status}`})`);
  return JSON.parse(Buffer.from(res.payload).toString('utf8'));
}
exports.getElection = (ctx, electionId) =>
  callJson(ctx, CC.ELECTIONS, 'Elections:GetElection', [electionId], `La elección ${electionId} no existe`);
exports.getCandidate = (ctx, electionId, candidateId) =>
  callJson(ctx, CC.CANDIDATES, 'Candidates:GetCandidate', [electionId, candidateId],
    `El candidato ${candidateId} no existe en la elección ${electionId}`);
exports.listCandidates = (ctx, electionId) =>
  callJson(ctx, CC.CANDIDATES, 'Candidates:ListCandidates', [electionId], 'No se pudieron listar los candidatos');

// ------------------------------------------------------ Firma ciega (RFC 9474)
// Variante RSABSSA-SHA384-PSS-Deterministic: la firma des-cegada es un RSASSA-PSS estándar
// (SHA-384, MGF1-SHA-384, salt de 48 bytes), así que se verifica con `crypto` de Node.
exports.assertRsaPublicKey = (pem) => {
  if (typeof pem !== 'string' || /PRIVATE/.test(pem)) {
    exports.fail('INVALID_ARGUMENT', 'signingPublicKey debe ser una llave PÚBLICA en PEM (nunca una privada)');
  }
  let key;
  try { key = crypto.createPublicKey(pem); } catch (e) {
    exports.fail('INVALID_ARGUMENT', 'signingPublicKey no es un PEM válido');
  }
  const bits = key.asymmetricKeyDetails && key.asymmetricKeyDetails.modulusLength;
  if (key.asymmetricKeyType !== 'rsa' || !bits || bits < 2048) {
    exports.fail('INVALID_ARGUMENT', 'signingPublicKey debe ser RSA de al menos 2048 bits');
  }
  return key.export({ type: 'spki', format: 'pem' });
};

// Mensaje que el frontend ciega y el backend firma. Formato fijo (versionado).
exports.tokenMessage = (electionId, nullifier) => `votium|v1|${electionId}|${nullifier}`;

exports.verifyTokenSignature = (publicKeyPem, message, signatureB64) => {
  try {
    const sig = Buffer.from(String(signatureB64), 'base64');
    if (!sig.length) return false;
    return crypto.verify(
      'sha384',
      Buffer.from(message, 'utf8'),
      { key: crypto.createPublicKey(publicKeyPem), padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 },
      sig,
    );
  } catch (e) {
    return false;
  }
};

exports.emit = (ctx, name, payload) => ctx.stub.setEvent(name, Buffer.from(exports.stringify(payload)));

exports.MSP = MSP;
exports.ADMINS = ADMINS;
exports.BACKEND = BACKEND;
exports.CC = CC;
exports.STATES = STATES;
